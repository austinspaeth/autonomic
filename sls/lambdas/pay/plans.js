/**
 * The Pro code price list and the pure halves of the checkout route: what a
 * request may ask for, where the buyer is sent back to, and the Checkout
 * Session it becomes. No Stripe, no AWS: tested on its own.
 *
 * A code is a ONE-TIME purchase. Nothing here renews, so the session is
 * `mode: 'payment'` with inline `price_data`, and there are no Stripe products
 * or prices to keep in step with this table. Changing a price is a line here.
 */

/** plan -> what it costs (US cents) and how many days of Pro it buys. */
const PLANS = Object.freeze({
  m1: Object.freeze({ plan: 'm1', label: '1 month', amountCents: 1000, days: 30 }),
  m3: Object.freeze({ plan: 'm3', label: '3 months', amountCents: 2500, days: 90 }),
  y1: Object.freeze({ plan: 'y1', label: '1 year', amountCents: 6000, days: 365 }),
});

const CURRENCY = 'usd';
/** Written on every session and checked before anything is fulfilled, so a
 *  session from anything else on the same Stripe account is never a code. */
const PRODUCT_TAG = 'autonomic-pro-code';

const planOf = (key) => (typeof key === 'string' && Object.hasOwn(PLANS, key) ? PLANS[key] : null);

const productName = (p) => `Autonomic Pro, ${p.label}`;

/** Where a buyer may come from, and so be sent back to. Anything else is sent
 *  to the live site: the return URL is never taken from a request verbatim. */
const ALLOWED_ORIGINS = Object.freeze([
  'https://autonomic.care',
  'https://www.autonomic.care',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);
const DEFAULT_ORIGIN = 'https://autonomic.care';

const headerOf = (headers, name) => {
  if (!headers || typeof headers !== 'object') return '';
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? String(headers[key] || '') : '';
};

/** The request's Origin when it is one of ours, else null. */
const allowedOrigin = (headers) => {
  const o = headerOf(headers, 'origin').trim().replace(/\/+$/, '');
  return ALLOWED_ORIGINS.includes(o) ? o : null;
};

const EMAIL_MAX = 254;
const BODY_MAX = 2048;
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

const normEmail = (raw) => {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  return s.length <= EMAIL_MAX && EMAIL_RE.test(s) ? s : null;
};

/** The raw request body as text, decoding API Gateway's base64 when set. */
const rawBody = (event) => {
  const raw = event?.body;
  if (typeof raw !== 'string') return '';
  return event.isBase64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : raw;
};

/** A discount code as typed: letters and digits, uppercased, or null. The
 *  same rule as ../ping/codes.js `normCode`, kept local so this file stays pure. */
const normDiscount = (raw) => {
  if (typeof raw !== 'string') return null;
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length >= 6 && s.length <= 24 ? s : null;
};

/**
 * Decode `POST /pay/checkout`: `{ plan, email, discount? }`. Returns
 * `{ plan, email }` (plus `discount` when one was typed), or `{ error }`
 * naming the field that is wrong (the 400 carries it).
 */
const readCheckout = (event) => {
  const raw = rawBody(event);
  if (!raw || raw.length > BODY_MAX) return { error: 'bad request' };
  let b;
  try { b = JSON.parse(raw); } catch { return { error: 'bad request' }; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'bad request' };
  const p = planOf(b.plan);
  if (!p) return { error: 'bad plan' };
  const email = normEmail(b.email);
  if (!email) return { error: 'bad email' };
  if (b.discount === undefined || b.discount === null || b.discount === '') return { plan: p.plan, email };
  const discount = normDiscount(b.discount);
  if (!discount) return { error: 'bad discount' };
  return { plan: p.plan, email, discount };
};

/** What a plan costs with `pct` off, in cents. The /pro/ page uses the same
 *  rounding to show the price, so the two cannot disagree by a cent. */
const discountedCents = (amountCents, pct) => Math.round((amountCents * (100 - pct)) / 100);

/**
 * The Checkout Session parameters for one purchase. `discount` is
 * `{ code, percentOff }` ALREADY CHECKED against the table by the caller; the
 * charged amount is computed here and never taken from the request.
 */
const checkoutParams = (planKey, email, origin, discount = null) => {
  const p = planOf(planKey);
  if (!p) throw new Error(`unknown plan ${planKey}`);
  const base = ALLOWED_ORIGINS.includes(origin) ? origin : DEFAULT_ORIGIN;
  const metadata = { plan: p.plan, product: PRODUCT_TAG };
  let amount = p.amountCents;
  let name = productName(p);
  if (discount && discount.code && discount.percentOff > 0) {
    amount = discountedCents(p.amountCents, discount.percentOff);
    name = `${name} (${discount.percentOff}% off)`;
    // Stripe metadata values are strings.
    metadata.discount = discount.code;
    metadata.percentOff = String(discount.percentOff);
  }
  return {
    mode: 'payment',
    line_items: [{
      quantity: 1,
      price_data: {
        currency: CURRENCY,
        unit_amount: amount,
        product_data: {
          name,
          description: 'A one-time code for the Autonomic app. It does not renew.',
        },
      },
    }],
    customer_email: email,
    metadata,
    payment_intent_data: { metadata },
    success_url: `${base}/pro/code/?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/pro/?canceled=1`,
  };
};

/** A Checkout Session id as Stripe writes them. */
const isSessionId = (s) => typeof s === 'string' && /^cs_(test_|live_)?[A-Za-z0-9]{8,200}$/.test(s);

module.exports = {
  PLANS, CURRENCY, PRODUCT_TAG, ALLOWED_ORIGINS, DEFAULT_ORIGIN, EMAIL_MAX,
  planOf, productName, allowedOrigin, headerOf, normEmail, normDiscount, rawBody, readCheckout, checkoutParams,
  discountedCents, isSessionId,
};
