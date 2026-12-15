/* Website discount codes for /pro/: created from the dashboard, checked by
   the page, priced by checkout (never by the browser), counted once when the
   purchase is paid, and kept apart from the app's access codes. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createDiscount, readDiscount, listDiscounts, countDiscountUse, publicDiscount,
} = require('../lambdas/pay/discounts.js');
const { checkoutParams, readCheckout, discountedCents, PRODUCT_TAG } = require('../lambdas/pay/plans.js');
const { fulfil } = require('../lambdas/pay/fulfil.js');
const { createHandler } = require('../lambdas/pay/main.js');
const { createCode, redeemCode } = require('../lambdas/ping/codes.js');

const missing = () => Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });

/** PK|SK table that understands what discounts.js, fulfil.js and the
 *  access-code create/redeem paths send. */
const fakeDdb = () => {
  const rows = new Map();
  const k = (key) => `${key.PK}|${key.SK}`;
  return {
    rows,
    get: (pk, sk) => rows.get(`${pk}|${sk}`),
    send: async (cmd) => {
      const name = cmd.constructor.name;
      const i = cmd.input;
      if (name === 'GetCommand') { const r = rows.get(k(i.Key)); return { Item: r && structuredClone(r) }; }
      if (name === 'PutCommand') {
        if (rows.has(k(i.Item)) && i.ConditionExpression === 'attribute_not_exists(PK)') throw missing();
        rows.set(k(i.Item), structuredClone(i.Item));
        return {};
      }
      if (name === 'QueryCommand') {
        const pk = i.ExpressionAttributeValues[':pk'];
        return { Items: [...rows.values()].filter((r) => r.PK === pk).map((r) => structuredClone(r)) };
      }
      if (name === 'UpdateCommand') {
        const row = rows.get(k(i.Key));
        if (!row) throw missing();
        const n = i.ExpressionAttributeNames || {};
        const v = i.ExpressionAttributeValues || {};
        const cond = i.ConditionExpression || '';
        if (i.UpdateExpression.includes('if_not_exists(#uses, :zero) + :one')) {
          row.uses = (row.uses || 0) + 1;
          row.lastUsedAt = v[':now'];
          return {};
        }
        if (cond === '#code = :old' && row.code !== v[':old']) throw missing();
        if (cond === 'attribute_not_exists(#claim)' && row[n['#claim']] !== undefined) throw missing();
        if (cond.includes('#n = :zero')) {
          if (row.redeemed > 0) throw missing();
          if (cond.includes('#kind <> :promo') && (row.kind === 'promo' || row.kind === 'paid')) throw missing();
          row.redeemed = 1;
          return { Attributes: structuredClone(row) };
        }
        const m = i.UpdateExpression.match(/^SET (#\w+) = (:\w+)$/);
        if (!m) throw new Error(`fake cannot apply ${i.UpdateExpression}`);
        row[n[m[1]]] = v[m[2]];
        return { Attributes: structuredClone(row) };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
};

const T0 = Date.parse('2027-01-10T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const silent = { log() {}, error() {} };

test('create: percent 1-90, optional uses and end, never overwritten', async () => {
  const ddb = fakeDdb();
  const r = await createDiscount(ddb, 'T', { percentOff: 20, maxUses: 50, validDays: 30, code: 'spring-20x', note: 'newsletter' }, T0);
  assert.equal(r.ok, true);
  assert.deepEqual(
    { code: r.code.code, kind: r.code.kind, pct: r.code.percentOff, max: r.code.maxUses, used: r.code.used },
    { code: 'SPRING20X', kind: 'discount', pct: 20, max: 50, used: false },
  );
  assert.equal(ddb.get('DISCOUNT', 'SPRING20X').endsAt, new Date(T0 + 30 * DAY).toISOString());
  assert.equal(ddb.get('DISCOUNT', 'SPRING20X').expiresAt, undefined, 'never the TTL attribute');
  assert.equal((await createDiscount(ddb, 'T', { percentOff: 10, code: 'SPRING20X' }, T0)).ok, false);
  for (const pct of [0, 91, 100, 12.5, 'x', undefined]) {
    assert.equal((await createDiscount(ddb, 'T', { percentOff: pct }, T0)).ok, false, `percent ${pct}`);
  }
  const open = await createDiscount(ddb, 'T', { percentOff: 15 }, T0);
  assert.equal(open.ok, true);
  assert.equal(open.code.maxUses, null, 'empty uses is unlimited');
  assert.equal(open.code.endsAt, null);
});

test('one string, one meaning: discount and access codes refuse each other', async () => {
  const ddb = fakeDdb();
  assert.equal((await createCode(ddb, 'T', { days: 30, code: 'FRIEND2027' }, T0)).ok, true);
  assert.equal((await createDiscount(ddb, 'T', { percentOff: 20, code: 'friend 2027' }, T0)).ok, false);
  assert.equal((await createDiscount(ddb, 'T', { percentOff: 20, code: 'SAVE20NOW' }, T0)).ok, true);
  assert.equal((await createCode(ddb, 'T', { days: 30, code: 'SAVE20NOW' }, T0)).ok, false);
});

test('a discount code typed into the app is no such code, and nothing is spent', async () => {
  const ddb = fakeDdb();
  await createDiscount(ddb, 'T', { percentOff: 20, code: 'SAVE20NOW' }, T0);
  const r = await redeemCode(ddb, 'T', { code: 'SAVE20NOW', dev: false }, { platform: 'I' }, T0);
  assert.equal(r.status, 'missing');
  assert.equal(ddb.get('DISCOUNT', 'SAVE20NOW').uses, 0);
});

test('read: ok, used up, ended, missing', async () => {
  const ddb = fakeDdb();
  await createDiscount(ddb, 'T', { percentOff: 25, maxUses: 1, validDays: 7, code: 'ONCEONLY' }, T0);
  assert.deepEqual(await readDiscount(ddb, 'T', 'once-only', T0), { status: 'ok', code: 'ONCEONLY', percentOff: 25 });
  assert.equal((await readDiscount(ddb, 'T', 'ONCEONLY', T0 + 8 * DAY)).status, 'used', 'ended');
  await countDiscountUse(ddb, 'T', 'ONCEONLY', T0);
  assert.equal((await readDiscount(ddb, 'T', 'ONCEONLY', T0)).status, 'used', 'used up');
  assert.equal((await readDiscount(ddb, 'T', 'NOSUCHCODE', T0)).status, 'missing');
  assert.equal((await readDiscount(ddb, 'T', 'ab', T0)).status, 'missing');
  const row = publicDiscount(ddb.get('DISCOUNT', 'ONCEONLY'), T0);
  assert.equal(row.used, true);
  assert.equal(row.status, 'used up');
  assert.equal(row.uses, 1);
});

test('the price is computed on the server, in whole cents', () => {
  assert.equal(discountedCents(6000, 20), 4800);
  assert.equal(discountedCents(1000, 15), 850);
  assert.equal(discountedCents(2500, 33), 1675);
  assert.equal(discountedCents(1000, 90), 100, 'the floor is still a payment Stripe takes');
  const p = checkoutParams('y1', 'a@b.co', 'https://autonomic.care', { code: 'SAVE20NOW', percentOff: 20 });
  assert.equal(p.line_items[0].price_data.unit_amount, 4800);
  assert.match(p.line_items[0].price_data.product_data.name, /20% off/);
  assert.deepEqual(p.metadata, { plan: 'y1', product: PRODUCT_TAG, discount: 'SAVE20NOW', percentOff: '20' });
  assert.deepEqual(p.payment_intent_data.metadata, p.metadata);
  assert.equal(checkoutParams('y1', 'a@b.co', 'https://autonomic.care').line_items[0].price_data.unit_amount, 6000);
});

test('checkout body: a typed discount is carried, a malformed one refused', () => {
  const ev = (b) => ({ body: JSON.stringify(b) });
  assert.deepEqual(readCheckout(ev({ plan: 'y1', email: 'a@b.co', discount: 'save-20-now' })), { plan: 'y1', email: 'a@b.co', discount: 'SAVE20NOW' });
  assert.deepEqual(readCheckout(ev({ plan: 'y1', email: 'a@b.co', discount: '' })), { plan: 'y1', email: 'a@b.co' });
  assert.equal(readCheckout(ev({ plan: 'y1', email: 'a@b.co', discount: 'ab' })).error, 'bad discount');
  assert.equal(readCheckout(ev({ plan: 'y1', email: 'a@b.co', discount: 42 })).error, 'bad discount');
});

const handlerWith = (ddb) => {
  const created = [];
  const stripe = {
    checkout: { sessions: { create: async (p) => { created.push(p); return { id: 'cs_test_new12345', url: 'https://checkout.stripe.com/x' }; } } },
  };
  const h = createHandler({
    ddb, table: 'T', loadSecrets: async () => ({ secretKey: 'sk_test_fake' }), stripeFor: () => stripe,
    sendEmail: async () => {}, fromEmail: '', log: silent, now: () => T0,
  });
  return { h, created };
};
const req = (method, path, extra = {}) => ({ requestContext: { http: { method, path } }, headers: {}, ...extra });

test('GET /pay/discount answers 200 / 404 / 409 and spends nothing', async () => {
  const ddb = fakeDdb();
  await createDiscount(ddb, 'T', { percentOff: 20, code: 'SAVE20NOW' }, T0);
  await createDiscount(ddb, 'T', { percentOff: 20, maxUses: 1, code: 'GONEALREADY' }, T0);
  await countDiscountUse(ddb, 'T', 'GONEALREADY', T0);
  const { h } = handlerWith(ddb);
  const q = (code) => h(req('GET', '/pay/discount', { queryStringParameters: { code } }));
  const ok = await q('save20now');
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, code: 'SAVE20NOW', percentOff: 20 });
  assert.equal((await q('NOPENOPE')).statusCode, 404);
  assert.equal((await q(undefined)).statusCode, 404);
  assert.equal((await q('GONEALREADY')).statusCode, 409);
  assert.equal(ddb.get('DISCOUNT', 'SAVE20NOW').uses, 0);
});

test('POST /pay/checkout re-checks the code and prices the session', async () => {
  const ddb = fakeDdb();
  await createDiscount(ddb, 'T', { percentOff: 20, code: 'SAVE20NOW' }, T0);
  await createDiscount(ddb, 'T', { percentOff: 20, maxUses: 1, code: 'GONEALREADY' }, T0);
  await countDiscountUse(ddb, 'T', 'GONEALREADY', T0);
  const { h, created } = handlerWith(ddb);
  const post = (b) => h(req('POST', '/pay/checkout', { body: JSON.stringify(b) }));
  assert.equal((await post({ plan: 'y1', email: 'a@b.co', discount: 'SAVE20NOW' })).statusCode, 200);
  assert.equal(created[0].line_items[0].price_data.unit_amount, 4800);
  assert.equal((await post({ plan: 'y1', email: 'a@b.co', discount: 'NOPENOPE' })).statusCode, 400);
  const gone = await post({ plan: 'y1', email: 'a@b.co', discount: 'GONEALREADY' });
  assert.equal(gone.statusCode, 409);
  assert.equal(created.length, 1, 'no session for a refused code');
  assert.equal(ddb.get('DISCOUNT', 'SAVE20NOW').uses, 0, 'opening checkout spends nothing');
});

test('a paid session counts its discount once, however often it is fulfilled', async () => {
  const ddb = fakeDdb();
  await createDiscount(ddb, 'T', { percentOff: 20, code: 'SAVE20NOW' }, T0);
  const session = {
    id: 'cs_test_disc12345', payment_status: 'paid', amount_total: 4800, currency: 'usd',
    customer_details: { email: 'buyer@example.com' },
    metadata: { plan: 'y1', product: PRODUCT_TAG, discount: 'SAVE20NOW', percentOff: '20' },
  };
  let n = 0;
  const deps = { ddb, table: 'T', fromEmail: '', log: silent, sendEmail: async () => {}, genCode: () => `GENCODE${(n += 1)}` };
  const [a] = await Promise.all([fulfil(deps, session, T0), fulfil(deps, session, T0)]);
  await fulfil(deps, session, T0);
  assert.equal(ddb.get('DISCOUNT', 'SAVE20NOW').uses, 1);
  const paid = ddb.get('CODE', a.code);
  assert.equal(paid.amountCents, 4800);
  assert.equal(paid.discount, 'SAVE20NOW');
  assert.equal(paid.percentOff, 20);
  assert.equal(ddb.get('PAYSESSION', session.id).discount, 'SAVE20NOW');
});

test('the dashboard list: discount rows, newest first', async () => {
  const ddb = fakeDdb();
  await createDiscount(ddb, 'T', { percentOff: 10, code: 'FIRSTONE' }, T0);
  await createDiscount(ddb, 'T', { percentOff: 30, code: 'SECONDONE' }, T0 + DAY);
  const rows = await listDiscounts(ddb, 'T', T0 + DAY);
  assert.deepEqual(rows.map((r) => [r.code, r.kind, r.percentOff]), [['SECONDONE', 'discount', 30], ['FIRSTONE', 'discount', 10]]);
});
