/* Purchases that did not complete, per door and outcome, for the phone
   dashboard and its prompt export. Pure TypeScript with no imports, run by
   Node's own type stripping (`npm test`), so no bundler is involved. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  offerFailureBreakdown, offerFailureLines, OFFER_LABEL, OFFER_FAIL_LABEL, DOOR_OFFER_LABEL,
} from '../src/lib/offerFailures.ts';

const row = (day, offer, outcome, attempts, extra = {}) => ({
  key: `${day}#${offer}#${outcome}#${extra.hash || 'x'}`, day, offer, outcome,
  code: extra.code ?? null, response: extra.response ?? null, sub: extra.sub ?? null, msg: '',
  attempts, installs: attempts, platforms: extra.platforms || { I: attempts }, versions: {}, tiers: {},
});

const report = {
  since: '2026-09-01',
  faults: [],
  offerFailures: [
    row('2026-11-01', 'P', 'cancelled', 9),
    row('2026-12-01', 'P', 'cancelled', 2),
    row('2026-12-02', 'P', 'failed', 2, { code: 'network-error' }),
    row('2026-12-03', 'P', 'failed', 1, { response: 6, platforms: { A: 1 } }),
    row('2026-12-03', 'P', 'timeout', 1),
    row('2026-12-03', 'P', 'exploded', 1),
    row('2026-12-02', 'H', 'failed', 18, { code: 'service-error' }),
    row('2026-12-02', 'A', 'pending', 1),
  ],
};
const days = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];

test('per door, the five outcomes stay apart, and the window is honoured', () => {
  const g = offerFailureBreakdown(report, days, 'all');
  assert.deepEqual(g.map((x) => x.slot), ['P', 'A', 'H']);
  const p = g[0];
  assert.equal(p.name, 'Paywall');
  assert.equal(p.attempts, 7);
  assert.deepEqual(p.outcomes, { cancelled: 2, failed: 3, timeout: 1, unknown: 1 });
  assert.deepEqual(p.codes, [{ code: 'network-error', attempts: 2 }, { code: 'Play response 6', attempts: 1 }]);
});

test('a platform filter narrows attempts through the split', () => {
  const p = offerFailureBreakdown(report, days, 'android')[0];
  assert.equal(p.attempts, 1);
  assert.deepEqual(p.outcomes, { failed: 1 });
});

test('the labels are current: the holiday card is named, not a bare H', () => {
  assert.equal(OFFER_LABEL.A, 'Annual offer (founder price)');
  assert.equal(OFFER_LABEL.H, 'Holiday offer');
  assert.equal(OFFER_FAIL_LABEL.P, 'Paywall');
  assert.ok(DOOR_OFFER_LABEL.H && DOOR_OFFER_LABEL.A && DOOR_OFFER_LABEL.F);
});

test('the export lines carry outcomes and codes per door, and "Holiday offer 18" rather than "H 18"', () => {
  const text = offerFailureLines(report, days).join('\n');
  assert.match(text, /^Holiday offer,18,0,18,/m);
  assert.match(text, /^Paywall,7,2,3,0,0,1,1,network-error 2; Play response 6 1$/m);
  assert.doesNotMatch(text, /\bH 18\b/);
  assert.match(text, /not a failure/);
});

test('nothing to say is said as nothing', () => {
  assert.deepEqual(offerFailureLines({ since: '2026-09-01', faults: [] }, days), []);
});
