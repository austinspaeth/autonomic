/* The offer fall-through route's pure half: what a POST body may put in the
   table, and which row it lands on. Like the fault route, the body is free
   text from a client we may not have shipped, so the clamps are tested here
   rather than trusted from the app's own tests. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readOfferFailure, offerFailKey, ALPHABET, KINDS } = require('../lambdas/ping/main.js');

const post = (body, extra) => ({
  body: typeof body === 'string' ? body : JSON.stringify(body),
  ...extra,
});

test('reads the body the app sends', () => {
  assert.deepEqual(
    readOfferFailure(post({
      outcome: 'failed',
      code: 'network-error',
      response: 12,
      sub: 'payment-declined-due-to-insufficient-funds',
      message: 'Network unavailable',
      d: 1,
    })),
    {
      outcome: 'failed',
      code: 'network-error',
      response: 12,
      sub: 'payment-declined-due-to-insufficient-funds',
      msg: 'Network unavailable',
      installDay: true,
    },
  );
});

test('API Gateway may hand the body over base64-encoded', () => {
  const body = Buffer.from(JSON.stringify({ outcome: 'cancelled' })).toString('base64');
  assert.equal(readOfferFailure({ body, isBase64Encoded: true }).outcome, 'cancelled');
});

test('a timeout carries nothing but its outcome, and that is a whole report', () => {
  assert.deepEqual(readOfferFailure(post({ outcome: 'timeout' })), {
    outcome: 'timeout', code: null, response: null, sub: null, msg: '', installDay: false,
  });
});

test('clamps what it does not recognise rather than storing it as written', () => {
  const f = readOfferFailure(post({
    outcome: 'exploded', code: 'Not A Code!', response: '12', sub: 5, d: true,
  }));
  // An outcome from a newer client is kept as unknown, never refused.
  assert.equal(f.outcome, 'unknown');
  assert.equal(f.code, null);
  assert.equal(f.response, null);
  assert.equal(f.sub, null);
  assert.equal(f.installDay, false);
  assert.equal(readOfferFailure(post({ outcome: 'failed', response: 5000 })).response, null);
  assert.equal(readOfferFailure(post({ outcome: 'failed', response: -2 })).response, -2);
});

test('refuses what is not a report', () => {
  assert.equal(readOfferFailure({}), null);
  assert.equal(readOfferFailure(post('nope')), null);
  assert.equal(readOfferFailure(post('[1]')), null);
  assert.equal(readOfferFailure(post({ outcome: 'failed', message: 'x'.repeat(5000) })), null);
});

test('the message is redacted here whatever the client did', () => {
  assert.equal(
    readOfferFailure(post({ outcome: 'failed', message: 'receipt for ada@example.com at /var/mobile/Containers/x/y.json' })).msg,
    'receipt for <email> at …/y.json',
  );
});

test('identical fall-throughs share a row and different ones do not', () => {
  const a = readOfferFailure(post({ outcome: 'failed', code: 'network-error', message: 'timeout after 3012ms' }));
  const b = readOfferFailure(post({ outcome: 'failed', code: 'network-error', message: 'timeout after 4188ms' }));
  const c = readOfferFailure(post({ outcome: 'failed', code: 'service-error', message: 'timeout after 3012ms' }));
  const d = readOfferFailure(post({ outcome: 'pending', code: 'network-error', message: 'timeout after 3012ms' }));
  assert.equal(offerFailKey('2026-09-10', 'A', a), offerFailKey('2026-09-10', 'A', b));
  assert.notEqual(offerFailKey('2026-09-10', 'A', a), offerFailKey('2026-09-10', 'A', c));
  assert.notEqual(offerFailKey('2026-09-10', 'A', a), offerFailKey('2026-09-10', 'A', d));
  assert.notEqual(offerFailKey('2026-09-10', 'A', a), offerFailKey('2026-09-10', 'F', a));
  assert.match(offerFailKey('2026-09-10', 'F', a), /^2026-09-10#F#failed#[0-9a-f]{8}$/);
});

test('every accept letter has a failure letter, but not the reverse', () => {
  assert.equal(KINDS.ofl, 'OFL');
  // This used to assert the two alphabets were IDENTICAL, so that `ofl / oac`
  // was a rate on every letter. It is now a SUPERSET relation, and the
  // difference is the whole point: a purchase can fall through from the
  // ordinary paywall, which no offer card shows and no `oac` counts. Excluding
  // it kept the invariant tidy and left the app's main purchase door as the one
  // path reporting no failures at all.
  //
  // What survives is the half that makes the rate safe: every letter `oac` can
  // count must exist on `ofl`, or an accepted offer could fail into a letter
  // the failure route cannot spell.
  Object.keys(ALPHABET.OAC).forEach((letter) => {
    assert.ok(ALPHABET.OFL[letter], `oac letter ${letter} has no ofl counterpart`);
  });
  // And the extra letters are exactly the ones with no accept to be divided by,
  // so a consumer must take the rate PER LETTER rather than over the route.
  const extra = Object.keys(ALPHABET.OFL).filter((l) => !ALPHABET.OAC[l]);
  assert.deepEqual(extra, ['P']);
});

/* ------------------------------------------- the handler, end to end

   The client has sent slot P (the ordinary paywall) since Sep 14, and the
   handler refused it: it checked the three offer letters (A/F/H) rather than
   the failure route's own alphabet, so every main-paywall purchase failure got
   a 204 and was stored nowhere. */

const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const ping = require('../lambdas/ping/main.js');

const installCode = (slot) => {
  const d = new Date(Date.now() - 3 * 86_400_000);
  const p = (n) => String(n).padStart(2, '0');
  return `D${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${String(d.getUTCFullYear()).slice(2)}A${slot}-TT-V2.2.0`;
};
const oflEvent = (slot, body) => ({
  requestContext: { http: { method: 'POST', path: `/ping/ofl/${installCode(slot)}` } },
  pathParameters: { cohort: installCode(slot) },
  body: JSON.stringify(body),
});

test('a paywall (slot P) purchase failure is STORED, with its outcome', async (t) => {
  const sent = [];
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (cmd) => { sent.push(cmd.input); return {}; });
  await ping.handler(oflEvent('P', { outcome: 'cancelled', code: 'user-cancelled', d: 1 }));
  const row = sent.find((c) => c.Key && c.Key.PK === 'OFFERFAIL');
  assert.ok(row, 'no OFFERFAIL row written for slot P');
  assert.match(row.Key.SK, /#P#cancelled#[0-9a-f]{8}$/);
  // And the day counter moved too, on the OFL route.
  assert.ok(sent.some((c) => c.Key && c.Key.PK === 'PING#OFL'), 'no PING#OFL bump');
});

test('the offer letters still store, and a letter the route cannot spell still does not', async (t) => {
  const sent = [];
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (cmd) => { sent.push(cmd.input); return {}; });
  for (const L of ['A', 'F', 'H']) {
    // eslint-disable-next-line no-await-in-loop
    await ping.handler(oflEvent(L, { outcome: 'failed', code: 'network-error' }));
  }
  const keys = sent.filter((c) => c.Key && c.Key.PK === 'OFFERFAIL').map((c) => c.Key.SK.split('#')[1]);
  assert.deepEqual([...new Set(keys)].sort(), ['A', 'F', 'H']);
  sent.length = 0;
  await ping.handler(oflEvent('Z', { outcome: 'failed' }));
  assert.equal(sent.length, 0, 'an unknown letter belongs to nobody');
});

test('the report names the paywall row, and the offers by their current names', async (t) => {
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (cmd) => {
    if (cmd.input.ExpressionAttributeValues?.[':pk'] !== 'OFFERFAIL') return { Items: [] };
    return { Items: [
      { SK: '2026-12-02#P#cancelled#aaaaaaaa', day: '2026-12-02', offer: 'P', outcome: 'cancelled', attempts: 2, installs: 1 },
      { SK: '2026-12-02#H#failed#bbbbbbbb', day: '2026-12-02', offer: 'H', outcome: 'failed', attempts: 1, installs: 1 },
    ] };
  });
  const r = await ping.report('2026-12-01');
  const by = Object.fromEntries(r.offerFailures.map((f) => [f.offer, f.offerName]));
  assert.equal(by.P, 'paywall');
  assert.equal(by.H, 'holiday');
});
