/**
 * Pro codes bought on autonomic.care/pro through Stripe Checkout. Public
 * routes, no accounts:
 *
 *   POST /pay/checkout  { plan: 'm1'|'m3'|'y1', email, discount? }
 *     -> 200 { ok: true, url }                      the Checkout page to send the buyer to
 *     -> 400 { ok: false, error }                    bad plan / bad email / bad discount
 *     -> 409 { ok: false, error: 'discount used' }  the discount code is used up or ended
 *     -> 503 { ok: false, error: 'not configured' }  no Stripe keys in SSM yet
 *
 *   GET /pay/code?session_id=cs_...
 *     -> 200 { ok: true, code, plan, days, email, amountCents }
 *     -> 202 { ok: false, pending: true }   not paid yet (keep polling)
 *     -> 404 { ok: false }                  no such session, or not one of ours
 *     A paid session the webhook has not reached yet is FULFILLED here, so the
 *     success page never waits on Stripe's delivery.
 *
 *   GET /pay/discount?code=SPRING20
 *     -> 200 { ok: true, code, percentOff }   the page shows the reduced prices
 *     -> 404 { ok: false }                    no such discount code
 *     -> 409 { ok: false, used: true }        used up, or past its end date
 *     A check only: nothing is spent. Checkout checks again and prices the
 *     session itself, and a use is counted when it is paid (./discounts.js).
 *
 *   POST /pay/webhook   Stripe's events, signature checked over the EXACT raw
 *     body. checkout.session.completed (when paid) and
 *     checkout.session.async_payment_succeeded fulfil the session.
 *
 * Fulfilment (./fulfil.js) is idempotent: one code and at most one email per
 * session however many times, and from wherever, it runs. The code itself is
 * an ordinary `PK CODE` row of kind `paid` (../ping/codes.js), redeemed on the
 * existing /ping/cde route.
 */
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const {
  readCheckout, checkoutParams, allowedOrigin, headerOf, rawBody, isSessionId, DEFAULT_ORIGIN,
} = require('./plans');
const { fulfil, readFulfilled, sessionVerdict } = require('./fulfil');
const { makeSecretLoader, ssmFetcher } = require('./secrets');
const { sendCodeEmail } = require('./email');
const { readDiscount } = require('./discounts');

const FULFIL_EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);

const response = (statusCode, body, origin) => ({
  statusCode,
  headers: {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    // API Gateway's own CORS config (serverless.yml) is what browsers see on
    // the deployed API; these keep the function honest when called directly.
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
  },
  body: JSON.stringify(body),
});

let stripeCache = { key: null, client: null };
const defaultStripeFor = (secretKey) => {
  if (stripeCache.key !== secretKey) {
    // eslint-disable-next-line global-require
    const Stripe = require('stripe');
    stripeCache = { key: secretKey, client: new Stripe(secretKey) };
  }
  return stripeCache.client;
};

/**
 * @param deps { ddb, table, loadSecrets, stripeFor(secretKey), sendEmail, fromEmail, now(), log }
 */
const createHandler = (deps) => {
  const log = deps.log || console;
  const now = deps.now || (() => Date.now());
  const fulfilDeps = {
    ddb: deps.ddb, table: deps.table, fromEmail: deps.fromEmail, sendEmail: deps.sendEmail, log,
  };

  const checkout = async (event, origin) => {
    const req = readCheckout(event);
    if (req.error) return response(400, { ok: false, error: req.error }, origin);
    const secrets = await deps.loadSecrets();
    if (!secrets) return response(503, { ok: false, error: 'not configured' }, origin);
    let discount = null;
    if (req.discount) {
      const d = await readDiscount(deps.ddb, deps.table, req.discount, now());
      if (d.status === 'used') return response(409, { ok: false, error: 'discount used' }, origin);
      if (d.status !== 'ok') return response(400, { ok: false, error: 'bad discount' }, origin);
      discount = d;
    }
    const stripe = deps.stripeFor(secrets.secretKey);
    const session = await stripe.checkout.sessions.create(
      checkoutParams(req.plan, req.email, origin || DEFAULT_ORIGIN, discount),
    );
    return response(200, { ok: true, url: session.url }, origin);
  };

  const code = async (event, origin) => {
    const id = event?.queryStringParameters?.session_id;
    if (!isSessionId(id)) return response(404, { ok: false }, origin);
    const done = await readFulfilled(deps.ddb, deps.table, id);
    if (done) return response(200, { ok: true, ...done }, origin);
    const secrets = await deps.loadSecrets();
    if (!secrets) return response(503, { ok: false, error: 'not configured' }, origin);
    let session;
    try {
      session = await deps.stripeFor(secrets.secretKey).checkout.sessions.retrieve(id);
    } catch (err) {
      if (err?.code === 'resource_missing' || err?.statusCode === 404) return response(404, { ok: false }, origin);
      throw err;
    }
    const verdict = sessionVerdict(session);
    if (verdict === 'missing') return response(404, { ok: false }, origin);
    if (verdict === 'pending') return response(202, { ok: false, pending: true }, origin);
    const res = await fulfil(fulfilDeps, session, now());
    return response(200, {
      ok: true, code: res.code, plan: res.plan, days: res.days, email: res.email, amountCents: res.amountCents,
    }, origin);
  };

  const discountCheck = async (event, origin) => {
    const d = await readDiscount(deps.ddb, deps.table, event?.queryStringParameters?.code, now());
    if (d.status === 'ok') return response(200, { ok: true, code: d.code, percentOff: d.percentOff }, origin);
    if (d.status === 'used') return response(409, { ok: false, used: true }, origin);
    return response(404, { ok: false }, origin);
  };

  const webhook = async (event) => {
    const secrets = await deps.loadSecrets();
    if (!secrets || !secrets.webhookSecret) return response(503, { ok: false, error: 'not configured' });
    const signature = headerOf(event?.headers, 'stripe-signature');
    const body = rawBody(event);
    let evt;
    try {
      evt = deps.stripeFor(secrets.secretKey).webhooks.constructEvent(body, signature, secrets.webhookSecret);
    } catch {
      return response(400, { ok: false, error: 'bad signature' });
    }
    if (FULFIL_EVENTS.has(evt.type)) {
      const session = evt.data?.object;
      // `completed` arrives unpaid for a delayed method; its
      // `async_payment_succeeded` comes later and fulfils then.
      if (sessionVerdict(session) === 'paid') await fulfil(fulfilDeps, session, now());
    }
    return response(200, { received: true });
  };

  return async (event) => {
    const method = event?.requestContext?.http?.method || '';
    const path = event?.requestContext?.http?.path || event?.rawPath || '';
    const origin = allowedOrigin(event?.headers);
    try {
      if (method === 'OPTIONS') {
        return {
          statusCode: 204,
          headers: origin ? {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '3600',
            Vary: 'Origin',
          } : {},
          body: '',
        };
      }
      if (path === '/pay/checkout' && method === 'POST') return await checkout(event, origin);
      if (path === '/pay/code' && method === 'GET') return await code(event, origin);
      if (path === '/pay/discount' && method === 'GET') return await discountCheck(event, origin);
      if (path === '/pay/webhook' && method === 'POST') return await webhook(event);
      return response(404, { ok: false }, origin);
    } catch (err) {
      // Never the body: it holds an email address or a signed Stripe event.
      log.error?.(`pay: ${path} failed:`, err?.name || err?.type || err?.message || err);
      return response(500, { ok: false }, origin);
    }
  };
};

let live = null;
const handler = (event) => {
  if (!live) {
    live = createHandler({
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({}), {
        marshallOptions: { removeUndefinedValues: true },
      }),
      table: process.env.DYNAMO_TABLE_NAME,
      loadSecrets: makeSecretLoader(ssmFetcher(String(process.env.STRIPE_PARAM || '/autonomic/stripe').trim())),
      stripeFor: defaultStripeFor,
      sendEmail: sendCodeEmail,
      fromEmail: String(process.env.CODE_FROM_EMAIL || '').trim(),
    });
  }
  return live(event);
};

module.exports = { handler, createHandler };
