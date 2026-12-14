/* Stripe Pro codes: the price list, what checkout accepts, that fulfilment
   makes exactly one code and one email however often it runs, the poll's
   answers, and that the webhook refuses anything Stripe did not sign. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const {
  PLANS, readCheckout, checkoutParams, allowedOrigin, isSessionId, PRODUCT_TAG,
} = require('../lambdas/pay/plans.js');
const { fulfil } = require('../lambdas/pay/fulfil.js');
const { createHandler } = require('../lambdas/pay/main.js');
const { makeSecretLoader, parseSecrets } = require('../lambdas/pay/secrets.js');
const { composeCodeEmail } = require('../lambdas/pay/email.js');
const Stripe = require('stripe');

const missing = () => Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });

/** A table keyed PK|SK that honours attribute_not_exists and the two
 *  conditions fulfil.js writes (`#code = :old`, `attribute_not_exists(#claim)`). */
const fakeDdb = () => {
  const rows = new Map();
  const k = (key) => `${key.PK}|${key.SK}`;
  const calls = [];
  return {
    rows,
    calls,
    get: (pk, sk) => rows.get(`${pk}|${sk}`),
    send: async (cmd) => {
      const name = cmd.constructor.name;
      const i = cmd.input;
      calls.push(name);
      if (name === 'GetCommand') {
        const r = rows.get(k(i.Key));
        return { Item: r && structuredClone(r) };
      }
      if (name === 'PutCommand') {
        if (rows.has(k(i.Item)) && i.ConditionExpression === 'attribute_not_exists(PK)') throw missing();
        rows.set(k(i.Item), structuredClone(i.Item));
        return {};
      }
      if (name === 'UpdateCommand') {
        const row = rows.get(k(i.Key));
        if (!row) throw missing();
        const n = i.ExpressionAttributeNames;
        const v = i.ExpressionAttributeValues;
        if (i.ConditionExpression === '#code = :old' && row.code !== v[':old']) throw missing();
        if (i.ConditionExpression === 'attribute_not_exists(#claim)' && row[n['#claim']] !== undefined) throw missing();
        const m = i.UpdateExpression.match(/^SET (#\w+) = (:\w+)$/);
        if (!m) throw new Error(`fake cannot apply ${i.UpdateExpression}`);
        row[n[m[1]]] = v[m[2]];
        return { Attributes: structuredClone(row) };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
};

const paidSession = (over = {}) => ({
  id: 'cs_test_a1b2c3d4e5',
  payment_status: 'paid',
  amount_total: 2500,
  currency: 'usd',
  customer_details: { email: 'buyer@example.com' },
  metadata: { plan: 'm3', product: PRODUCT_TAG },
  ...over,
});

const silent = { log() {}, error() {} };

test('the price list is the contract', () => {
  assert.deepEqual(
    Object.values(PLANS).map((p) => [p.plan, p.label, p.amountCents, p.days]),
    [['m1', '1 month', 1000, 30], ['m3', '3 months', 2500, 90], ['y1', '1 year', 6000, 365]],
  );
});

test('checkout accepts a known plan and a plausible email, nothing else', () => {
  const ev = (b) => ({ body: JSON.stringify(b) });
  assert.deepEqual(readCheckout(ev({ plan: 'y1', email: ' a@b.co ' })), { plan: 'y1', email: 'a@b.co' });
  assert.deepEqual(readCheckout({ body: Buffer.from(JSON.stringify({ plan: 'm1', email: 'a@b.co' })).toString('base64'), isBase64Encoded: true }), { plan: 'm1', email: 'a@b.co' });
  assert.equal(readCheckout(ev({ plan: 'm2', email: 'a@b.co' })).error, 'bad plan');
  assert.equal(readCheckout(ev({ plan: 'toString', email: 'a@b.co' })).error, 'bad plan');
  assert.equal(readCheckout(ev({ plan: 'm1', email: 'nope' })).error, 'bad email');
  assert.equal(readCheckout(ev({ plan: 'm1', email: `${'a'.repeat(250)}@b.co` })).error, 'bad email');
  assert.equal(readCheckout(ev({ plan: 'm1' })).error, 'bad email');
  assert.equal(readCheckout({ body: 'not json' }).error, 'bad request');
  assert.equal(readCheckout({}).error, 'bad request');
});

test('the session is a one-time USD payment that returns to an allowed origin only', () => {
  const p = checkoutParams('m3', 'a@b.co', 'http://localhost:5173');
  assert.equal(p.mode, 'payment');
  assert.equal(p.line_items[0].price_data.currency, 'usd');
  assert.equal(p.line_items[0].price_data.unit_amount, 2500);
  assert.equal(p.line_items[0].price_data.product_data.name, 'Autonomic Pro, 3 months');
  assert.equal(p.customer_email, 'a@b.co');
  assert.deepEqual(p.metadata, { plan: 'm3', product: 'autonomic-pro-code' });
  assert.equal(p.success_url, 'http://localhost:5173/pro/code/?session_id={CHECKOUT_SESSION_ID}');
  assert.equal(p.cancel_url, 'http://localhost:5173/pro/?canceled=1');
  assert.equal(checkoutParams('m1', 'a@b.co', 'https://evil.example').success_url.split('/pro/')[0], 'https://autonomic.care');
  assert.equal(allowedOrigin({ Origin: 'https://www.autonomic.care' }), 'https://www.autonomic.care');
  assert.equal(allowedOrigin({ origin: 'http://127.0.0.1:5173' }), 'http://127.0.0.1:5173');
  assert.equal(allowedOrigin({ origin: 'https://evil.example' }), null);
  assert.equal(isSessionId('cs_test_a1b2c3d4e5'), true);
  assert.equal(isSessionId('cs_live_a1b2c3d4e5'), true);
  assert.equal(isSessionId('../../etc'), false);
});

test('fulfilment is idempotent: one session, one code row, one email', async () => {
  const ddb = fakeDdb();
  const sent = [];
  let n = 0;
  const deps = {
    ddb, table: 'T', fromEmail: 'codes@autonomic.care', log: silent,
    sendEmail: async (m) => { sent.push(m); },
    genCode: () => `GENCODE${(n += 1)}`,
  };
  const s = paidSession();
  const [a, b] = await Promise.all([fulfil(deps, s), fulfil(deps, s)]);
  const c = await fulfil(deps, s);
  assert.equal(a.code, b.code);
  assert.equal(a.code, c.code);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { from: 'codes@autonomic.care', to: 'buyer@example.com', code: a.code, plan: 'm3' });
  const codeRows = [...ddb.rows.values()].filter((r) => r.PK === 'CODE');
  assert.equal(codeRows.length, 1);
  assert.equal(codeRows[0].kind, 'paid');
  assert.equal(codeRows[0].days, 90);
  assert.equal(codeRows[0].amountCents, 2500);
  assert.equal(codeRows[0].email, 'buyer@example.com');
  const sess = ddb.get('PAYSESSION', s.id);
  assert.equal(sess.ready, true);
  assert.ok(sess.emailedAt);
  assert.deepEqual(
    { code: c.code, plan: c.plan, days: c.days, email: c.email, amountCents: c.amountCents },
    { code: a.code, plan: 'm3', days: 90, email: 'buyer@example.com', amountCents: 2500 },
  );
});

test('fulfilment finishes a run that died after the claim, and steps round a taken code', async () => {
  const ddb = fakeDdb();
  // A claim with no code row behind it, whose code another row already holds.
  ddb.rows.set('PAYSESSION|cs_test_a1b2c3d4e5', {
    PK: 'PAYSESSION', SK: 'cs_test_a1b2c3d4e5', code: 'CLASHING', plan: 'm3', days: 90,
    email: 'buyer@example.com', amountCents: 2500, currency: 'usd',
  });
  ddb.rows.set('CODE|CLASHING', { PK: 'CODE', SK: 'CLASHING', code: 'CLASHING', kind: 'days', days: 7 });
  const r = await fulfil({
    ddb, table: 'T', fromEmail: '', log: silent, sendEmail: async () => { throw new Error('no'); }, genCode: () => 'FRESHONE',
  }, paidSession());
  assert.equal(r.code, 'FRESHONE');
  assert.equal(r.emailed, 'skipped');
  assert.equal(ddb.get('CODE', 'FRESHONE').stripeSession, 'cs_test_a1b2c3d4e5');
  assert.equal(ddb.get('CODE', 'CLASHING').days, 7, 'the other code untouched');
});

test('a failed email is logged and never fails the purchase', async () => {
  const ddb = fakeDdb();
  const r = await fulfil({
    ddb, table: 'T', fromEmail: 'codes@autonomic.care', log: silent,
    sendEmail: async () => { throw new Error('ses down'); }, genCode: () => 'GOODCODE',
  }, paidSession());
  assert.equal(r.code, 'GOODCODE');
  assert.equal(r.emailed, 'failed');
});

test('fulfilment refuses a session that is not a paid Pro purchase', async () => {
  const deps = { ddb: fakeDdb(), table: 'T', log: silent };
  await assert.rejects(fulfil(deps, paidSession({ payment_status: 'unpaid' })));
  await assert.rejects(fulfil(deps, paidSession({ metadata: { plan: 'm3', product: 'other' } })));
});

/* ---------------------------------------------------------------- handler */

const SECRETS = { secretKey: 'sk_test_fake', webhookSecret: 'whsec_test_fake' };
const realStripe = new Stripe('sk_test_fake');

const makeHandler = ({ secrets = SECRETS, sessions = {}, ddb = fakeDdb() } = {}) => {
  const created = [];
  const stripe = {
    checkout: {
      sessions: {
        create: async (p) => { created.push(p); return { id: 'cs_test_new12345', url: 'https://checkout.stripe.com/c/pay/x' }; },
        retrieve: async (id) => {
          if (!sessions[id]) throw Object.assign(new Error('nope'), { code: 'resource_missing', statusCode: 404 });
          return sessions[id];
        },
      },
    },
    webhooks: realStripe.webhooks,
  };
  const h = createHandler({
    ddb, table: 'T', loadSecrets: async () => secrets, stripeFor: () => stripe,
    sendEmail: async () => {}, fromEmail: '', log: silent,
  });
  return { h, created, ddb };
};

const req = (method, path, extra = {}) => ({ requestContext: { http: { method, path } }, headers: {}, ...extra });
const bodyOf = (res) => JSON.parse(res.body);

test('POST /pay/checkout: 400 on bad input, 503 unconfigured, 200 with the url', async () => {
  const { h, created } = makeHandler();
  const bad = await h(req('POST', '/pay/checkout', { body: JSON.stringify({ plan: 'zz', email: 'a@b.co' }) }));
  assert.equal(bad.statusCode, 400);
  const ok = await h(req('POST', '/pay/checkout', {
    headers: { origin: 'https://autonomic.care' }, body: JSON.stringify({ plan: 'y1', email: 'a@b.co' }),
  }));
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(bodyOf(ok), { ok: true, url: 'https://checkout.stripe.com/c/pay/x' });
  assert.equal(created[0].line_items[0].price_data.unit_amount, 6000);
  assert.equal(ok.headers['Access-Control-Allow-Origin'], 'https://autonomic.care');
  const dark = makeHandler({ secrets: null });
  const r = await dark.h(req('POST', '/pay/checkout', { body: JSON.stringify({ plan: 'y1', email: 'a@b.co' }) }));
  assert.equal(r.statusCode, 503);
  assert.deepEqual(bodyOf(r), { ok: false, error: 'not configured' });
});

test('GET /pay/code: 404 unknown, 202 unpaid, 200 paid (fulfilling itself), then from the table', async () => {
  const sessions = {
    cs_test_unpaid1234: paidSession({ id: 'cs_test_unpaid1234', payment_status: 'unpaid' }),
    cs_test_a1b2c3d4e5: paidSession(),
    cs_test_foreign123: paidSession({ id: 'cs_test_foreign123', metadata: { product: 'x' } }),
  };
  const { h, ddb } = makeHandler({ sessions });
  const q = (id) => req('GET', '/pay/code', { queryStringParameters: { session_id: id } });
  assert.equal((await h(q('cs_test_nothere123'))).statusCode, 404);
  assert.equal((await h(q('cs_test_foreign123'))).statusCode, 404);
  assert.equal((await h(q('garbage'))).statusCode, 404);
  const pending = await h(q('cs_test_unpaid1234'));
  assert.equal(pending.statusCode, 202);
  assert.deepEqual(bodyOf(pending), { ok: false, pending: true });
  const paid = await h(q('cs_test_a1b2c3d4e5'));
  assert.equal(paid.statusCode, 200);
  const body = bodyOf(paid);
  assert.deepEqual(Object.keys(body).sort(), ['amountCents', 'code', 'days', 'email', 'ok', 'plan']);
  assert.equal(body.days, 90);
  delete sessions.cs_test_a1b2c3d4e5; // the fast path must not need Stripe
  const again = await h(q('cs_test_a1b2c3d4e5'));
  assert.equal(bodyOf(again).code, body.code);
  assert.equal([...ddb.rows.values()].filter((r) => r.PK === 'CODE').length, 1);
});

test('POST /pay/webhook refuses a bad or missing signature and fulfils a signed event', async () => {
  const { h, ddb } = makeHandler();
  const payload = JSON.stringify({
    id: 'evt_1', object: 'event', type: 'checkout.session.completed', data: { object: paidSession() },
  });
  const forged = await h(req('POST', '/pay/webhook', {
    body: payload, headers: { 'stripe-signature': 't=1,v1=deadbeef' },
  }));
  assert.equal(forged.statusCode, 400);
  const none = await h(req('POST', '/pay/webhook', { body: payload }));
  assert.equal(none.statusCode, 400);
  // Signed with a different secret.
  const other = realStripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_other' });
  assert.equal((await h(req('POST', '/pay/webhook', { body: payload, headers: { 'stripe-signature': other } }))).statusCode, 400);
  // Tampered body under a valid signature.
  const sig = realStripe.webhooks.generateTestHeaderString({ payload, secret: SECRETS.webhookSecret });
  const tampered = payload.replace('m3', 'y1');
  assert.equal((await h(req('POST', '/pay/webhook', { body: tampered, headers: { 'Stripe-Signature': sig } }))).statusCode, 400);
  assert.equal(ddb.rows.size, 0, 'nothing fulfilled');
  // The real thing, base64 as API Gateway may deliver it.
  const good = await h(req('POST', '/pay/webhook', {
    body: Buffer.from(payload).toString('base64'), isBase64Encoded: true, headers: { 'stripe-signature': sig },
  }));
  assert.equal(good.statusCode, 200);
  assert.equal([...ddb.rows.values()].filter((r) => r.PK === 'CODE').length, 1);
});

test('a completed-but-unpaid event fulfils nothing', async () => {
  const { h, ddb } = makeHandler();
  const payload = JSON.stringify({
    id: 'evt_2', object: 'event', type: 'checkout.session.completed',
    data: { object: paidSession({ payment_status: 'unpaid' }) },
  });
  const sig = realStripe.webhooks.generateTestHeaderString({ payload, secret: SECRETS.webhookSecret });
  const r = await h(req('POST', '/pay/webhook', { body: payload, headers: { 'stripe-signature': sig } }));
  assert.equal(r.statusCode, 200);
  assert.equal(ddb.rows.size, 0);
});

test('secrets: parsed strictly, a miss re-checked after a minute, a hit kept', async () => {
  assert.equal(parseSecrets(''), null);
  assert.equal(parseSecrets('{"webhookSecret":"w"}'), null);
  assert.deepEqual(parseSecrets('{"secretKey":"sk","webhookSecret":"w"}'), { secretKey: 'sk', webhookSecret: 'w' });
  let t = 0;
  let calls = 0;
  let value = null;
  const load = makeSecretLoader(async () => { calls += 1; return value; }, () => t);
  assert.equal(await load(), null);
  assert.equal(await load(), null);
  assert.equal(calls, 1);
  value = '{"secretKey":"sk"}';
  t = 61_000;
  assert.equal((await load()).secretKey, 'sk');
  t = 10_000_000;
  await load();
  assert.equal(calls, 2);
});

test('the email says the code, what it unlocks and how to redeem it', () => {
  const { subject, text, html } = composeCodeEmail({ code: 'K7WQM2XD', plan: 'y1' });
  assert.match(subject, /1 year/);
  for (const s of ['K7WQ-M2XD', '1 year', 'Settings, then Subscription', 'Redeem a code', 'up to 5 times', 'first redeem']) {
    assert.ok(text.includes(s), s);
  }
  assert.ok(html.includes('K7WQ-M2XD'));
  assert.ok(!/—/.test(text + html), 'no em dashes');
});

test('serverless.yml routes every /pay path to the pay function', () => {
  const yml = readFileSync(new URL('../serverless.yml', import.meta.url), 'utf8');
  for (const p of ['path: /pay/checkout', 'path: /pay/code', 'path: /pay/webhook', 'handler: lambdas/pay/main.handler']) {
    assert.ok(yml.includes(p), p);
  }
  assert.ok(yml.includes('http://127.0.0.1:5173'));
});
