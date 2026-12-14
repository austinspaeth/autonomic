/* Paid (Stripe) codes on the public redeem route: up to five uses, a clock
   that starts at the first one, days LEFT rounded up, then "used". And the
   dashboard row that describes them. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  redeemCode, createPaidCode, createCode, publicRow, remainingDays, PAID_MAX_USES, DAY_MS,
} = require('../lambdas/ping/codes.js');

const missing = () => Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });

/** A fake that evaluates the conditions codes.js writes, by what they say. */
const fakeDdb = () => {
  const rows = new Map();
  const writes = [];
  return {
    rows,
    writes,
    send: async (cmd) => {
      const name = cmd.constructor.name;
      const i = cmd.input;
      if (name === 'GetCommand') return { Item: rows.get(i.Key.SK) && structuredClone(rows.get(i.Key.SK)) };
      if (name === 'PutCommand') {
        if (rows.has(i.Item.SK)) throw missing();
        rows.set(i.Item.SK, structuredClone(i.Item));
        writes.push(name);
        return {};
      }
      if (name === 'UpdateCommand') {
        const row = rows.get(i.Key.SK);
        const cond = i.ConditionExpression;
        const v = i.ExpressionAttributeValues;
        if (!row) throw missing();
        if (cond.includes('#kind = :paid')) {
          if (row.kind !== 'paid') throw missing();
          if (!(row.uses < row.maxUses)) throw missing();
          if (row.expiresAt !== undefined && !(row.expiresAt > v[':now'])) throw missing();
          row.uses += 1;
          row.redeemed = 1;
          row.redeemedAt = v[':now'];
          row.redeemedPlatform = v[':platform'];
          row.redemptions = [...(row.redemptions || []), ...v[':red']];
          if (row.activatedAt === undefined) row.activatedAt = v[':now'];
          if (row.expiresAt === undefined) row.expiresAt = v[':exp'];
        } else {
          if (row.redeemed > 0) throw missing();
          if (cond.includes('#kind <> :paid') && row.kind === 'paid') throw missing();
          if (cond.includes('#kind <> :promo') && row.kind === 'promo') throw missing();
          if (cond.includes('#kind = :promo') && row.kind !== 'promo') throw missing();
          row.redeemed = 1;
        }
        writes.push(name);
        return { Attributes: structuredClone(row) };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
};

const T0 = Date.parse('2027-01-10T12:00:00.000Z');
const install = { platform: 'I', version: '2.4.0' };
const paid = (over = {}) => ({
  code: 'PAIDCODE', days: 30, plan: 'm1', email: 'a@b.co', amountCents: 1000, currency: 'usd',
  stripeSession: 'cs_test_abc12345', ...over,
});

test('a paid code row is created with the contract fields, never overwritten', async () => {
  const ddb = fakeDdb();
  const r = await createPaidCode(ddb, 'T', paid(), T0);
  assert.equal(r.status, 'created');
  const row = ddb.rows.get('PAIDCODE');
  assert.equal(row.kind, 'paid');
  assert.equal(row.maxUses, PAID_MAX_USES);
  assert.equal(row.uses, 0);
  assert.equal(row.redeemed, 0);
  assert.deepEqual(row.redemptions, []);
  assert.equal(row.note, 'Stripe m1');
  assert.equal(row.source, 'stripe');
  assert.equal(row.stripeSession, 'cs_test_abc12345');
  // Absent rather than null, or if_not_exists could never set them.
  assert.ok(!('expiresAt' in row) && !('activatedAt' in row));
  assert.equal((await createPaidCode(ddb, 'T', paid(), T0)).status, 'exists');
  assert.equal((await createPaidCode(ddb, 'T', paid({ stripeSession: 'cs_other_1234567' }), T0)).status, 'taken');
});

test('the dashboard cannot create a paid code', async () => {
  const r = await createCode(fakeDdb(), 'T', { kind: 'paid', days: 30 });
  assert.equal(r.ok, false);
});

test('five redemptions, the clock from the first, days left rounded up, then used', async () => {
  const ddb = fakeDdb();
  await createPaidCode(ddb, 'T', paid(), T0 - 5 * DAY_MS);
  const r1 = await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: false }, install, T0);
  assert.deepEqual(r1, { status: 'ok', days: 30, usesLeft: 4 });
  const row = ddb.rows.get('PAIDCODE');
  assert.equal(row.activatedAt, new Date(T0).toISOString());
  assert.equal(row.expiresAt, new Date(T0 + 30 * DAY_MS).toISOString());
  assert.equal(row.redemptions.length, 1);

  // Ten days and an hour later: 19 days 23 hours left rounds up to 20.
  const r2 = await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: false }, install, T0 + 10 * DAY_MS + 3600e3);
  assert.deepEqual(r2, { status: 'ok', days: 20, usesLeft: 3 });
  assert.equal(ddb.rows.get('PAIDCODE').expiresAt, new Date(T0 + 30 * DAY_MS).toISOString(), 'never moved');

  for (let k = 3; k <= 5; k += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: false }, install, T0 + 11 * DAY_MS);
    assert.equal(r.status, 'ok');
    assert.equal(r.usesLeft, 5 - k);
  }
  const r6 = await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: false }, install, T0 + 11 * DAY_MS);
  assert.deepEqual(r6, { status: 'used' });
  assert.equal(ddb.rows.get('PAIDCODE').uses, 5);
  assert.equal(ddb.rows.get('PAIDCODE').redemptions.length, 5);
});

test('past its window a paid code is used, even with uses left', async () => {
  const ddb = fakeDdb();
  await createPaidCode(ddb, 'T', paid(), T0);
  await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: false }, install, T0);
  const late = await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: false }, install, T0 + 30 * DAY_MS);
  assert.deepEqual(late, { status: 'used' });
  assert.equal(ddb.rows.get('PAIDCODE').uses, 1);
});

test('a dev build peeks at a paid code without spending it', async () => {
  const ddb = fakeDdb();
  await createPaidCode(ddb, 'T', paid(), T0);
  const before = await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: true }, install, T0);
  assert.deepEqual(before, { status: 'ok', days: 30, usesLeft: 5 });
  assert.equal(ddb.writes.length, 1, 'only the create');
  assert.equal(ddb.rows.get('PAIDCODE').uses, 0);
  await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: false }, install, T0);
  const after = await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: true }, install, T0 + 2 * DAY_MS);
  assert.deepEqual(after, { status: 'ok', days: 28, usesLeft: 4 });
});

test('a paid code is never spent as a promo purchase', async () => {
  const ddb = fakeDdb();
  await createPaidCode(ddb, 'T', paid(), T0);
  const r = await redeemCode(ddb, 'T', { code: 'PAIDCODE', dev: false, purchased: true }, install, T0);
  assert.deepEqual(r, { status: 'missing' });
  assert.equal(ddb.rows.get('PAIDCODE').uses, 0);
});

test('days and promo codes still behave exactly as before beside paid ones', async () => {
  const ddb = fakeDdb();
  await createCode(ddb, 'T', { days: 14, code: 'DAYSCODE' }, T0);
  await createCode(ddb, 'T', { kind: 'promo', code: 'PROMOCODE' }, T0);
  assert.deepEqual(await redeemCode(ddb, 'T', { code: 'DAYSCODE', dev: false }, install, T0), { status: 'ok', days: 14 });
  assert.deepEqual(await redeemCode(ddb, 'T', { code: 'DAYSCODE', dev: false }, install, T0), { status: 'used' });
  assert.deepEqual(await redeemCode(ddb, 'T', { code: 'PROMOCODE', dev: false }, install, T0), { status: 'ok', offer: 'promo' });
  assert.deepEqual(await redeemCode(ddb, 'T', { code: 'NOSUCHCODE', dev: false }, install, T0), { status: 'missing' });
});

test('remaining days round up and never go below one while open', () => {
  const exp = new Date(T0 + 30 * DAY_MS).toISOString();
  assert.equal(remainingDays({ days: 30, expiresAt: exp }, T0), 30);
  assert.equal(remainingDays({ days: 30, expiresAt: exp }, T0 + 30 * DAY_MS - 60e3), 1);
  assert.equal(remainingDays({ days: 30, expiresAt: exp }, T0 + 30 * DAY_MS), null);
  assert.equal(remainingDays({ days: 30 }, T0), 30, 'not yet redeemed: all of it');
});

test('publicRow describes a paid code and leaves the others untouched', () => {
  const fresh = publicRow({
    code: 'PAIDCODE', kind: 'paid', days: 90, note: 'Stripe m3', createdAt: 'x', redeemed: 0,
    maxUses: 5, uses: 0, redemptions: [], plan: 'm3', email: 'a@b.co', amountCents: 2500, source: 'stripe',
  }, T0);
  assert.deepEqual(fresh, {
    code: 'PAIDCODE', kind: 'paid', days: 90, note: 'Stripe m3', createdAt: 'x', used: false,
    redeemedAt: null, redeemedPlatform: null, redeemedVersion: null,
    source: 'stripe', email: 'a@b.co', plan: 'm3', amountCents: 2500, uses: 0, maxUses: 5,
    activatedAt: null, expiresAt: null, redemptions: [],
  });
  const exhausted = publicRow({ code: 'X', kind: 'paid', days: 30, uses: 5, maxUses: 5 }, T0);
  assert.equal(exhausted.used, true);
  const expired = publicRow({
    code: 'X', kind: 'paid', days: 30, uses: 1, maxUses: 5, expiresAt: new Date(T0 - 1).toISOString(),
  }, T0);
  assert.equal(expired.used, true);
  const days = publicRow({ code: 'D', days: 30, redeemed: 0 }, T0);
  assert.deepEqual(Object.keys(days), [
    'code', 'kind', 'days', 'note', 'createdAt', 'used', 'redeemedAt', 'redeemedPlatform', 'redeemedVersion',
  ]);
});
