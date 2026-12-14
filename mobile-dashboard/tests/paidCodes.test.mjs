/* Stripe-bought Pro codes on the Codes view. Pure TypeScript run by Node's
   type stripping, like offerFailures. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { paidCode, paidLine, paidSummary, cents } from '../src/lib/paidCodes.ts';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const day = 864e5;
const iso = (ms) => new Date(ms).toISOString();

test('an active code: plan, amount, uses, first and expiry', () => {
  const v = paidCode({ kind: 'paid', plan: 'm3', amountCents: 2500, email: 'a@b.c', uses: 2, maxUses: 5,
    activatedAt: '2026-12-01T12:00:00Z', expiresAt: '2027-03-01T12:00:00Z' }, NOW);
  assert.equal(v.plan, '3 months');
  assert.equal(v.amount, '$25');
  assert.equal(v.uses, '2 of 5');
  assert.equal(v.status, 'active');
  assert.equal(v.first, 'Dec 1, 2026');
  assert.equal(v.expires, 'Mar 1, 2027');
  assert.equal(paidLine(v), '3 months · $25 · 2 of 5 uses · first Dec 1, 2026 · expires Mar 1, 2027');
});

test('statuses', () => {
  assert.equal(paidCode({ plan: 'm1', uses: 0, maxUses: 5 }, NOW).status, 'unused');
  assert.equal(paidCode({ plan: 'y1', uses: 5, maxUses: 5, expiresAt: iso(NOW + day) }, NOW).status, 'used up');
  assert.equal(paidCode({ plan: 'm1', uses: 1, maxUses: 5, expiresAt: iso(NOW - day) }, NOW).status, 'expired');
});

test('not redeemed yet', () => {
  const v = paidCode({ plan: 'm1', amountCents: 1000, uses: 0, maxUses: 5, activatedAt: null, expiresAt: null }, NOW);
  assert.equal(paidLine(v), '1 month · $10 · 0 of 5 uses · Not redeemed yet');
});

test('a row from an older server, with none of the new fields, still reads', () => {
  const v = paidCode({ kind: 'paid', days: 30 }, NOW);
  assert.equal(v.plan, '30 days');
  assert.equal(v.amount, '');
  assert.equal(v.uses, '0 of 5');
  assert.equal(v.status, 'unused');
  assert.equal(paidLine(v), '30 days · 0 of 5 uses · Not redeemed yet');
});

test('summary counts only paid rows', () => {
  const s = paidSummary([
    { kind: 'paid', amountCents: 1000, uses: 1 },
    { kind: 'paid', amountCents: 6000, uses: 0 },
    { kind: 'paid', amountCents: 2500, activatedAt: '2026-12-01T00:00:00Z' },
    { kind: 'days', days: 30 },
    { kind: 'promo' },
  ]);
  assert.deepEqual(s, { sold: 3, revenue: '$95', redeemed: 2 });
  assert.equal(cents(1050), '$10.50');
});
