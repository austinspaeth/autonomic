/* The fault and offer-failure reads must reach TODAY.

   Both partitions sort by day (the SK leads with it). The reads used to query
   ascending and stop at 4,000 rows, so once the table held more than that from
   `since` onwards the report kept the OLDEST rows and silently dropped the
   newest: the dashboards drew 0 crashes for Dec 1-4 and every fault tag in a
   Jun-Dec export ended around Nov 20.

   DynamoDB is faked with real paging semantics (1 MB pages become fixed-size
   pages here, `LastEvaluatedKey`, `ScanIndexForward`), so a read that stops
   early, or reads in the wrong direction, fails here exactly as it did live. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const ping = require('../lambdas/ping/main.js');

const PAGE = 700;

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** `perDay` rows a day for every day from `from` to `to` inclusive, SK-sorted. */
const partition = (pk, from, to, perDay) => {
  const items = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    for (let i = 0; i < perDay; i += 1) {
      const n = String(i).padStart(4, '0');
      items.push(pk === 'FAULT'
        ? { PK: pk, SK: `${d}#hrv.attempt#${n}`, day: d, tag: 'hrv.attempt', msg: `m${n}`, occurrences: 1, installs: 1, reports: 1, platforms: { I: 1 } }
        : { PK: pk, SK: `${d}#P#cancelled#${n}`, day: d, offer: 'P', outcome: 'cancelled', attempts: 1, installs: 1 });
    }
  }
  return items.sort((a, b) => a.SK.localeCompare(b.SK));
};

/** A DynamoDB query over sorted items: SK >= since, paged, either direction. */
const fakeDdb = (t, parts) => {
  const queries = [];
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (cmd) => {
    const v = cmd.input.ExpressionAttributeValues || {};
    const items = parts[v[':pk']];
    if (!items) return { Items: [] };
    queries.push(cmd.input);
    const forward = cmd.input.ScanIndexForward !== false;
    let list = items.filter((it) => it.SK >= v[':since']);
    if (!forward) list = list.slice().reverse();
    const start = cmd.input.ExclusiveStartKey
      ? list.findIndex((it) => it.SK === cmd.input.ExclusiveStartKey.SK) + 1
      : 0;
    const size = Math.min(PAGE, cmd.input.Limit || PAGE);
    const page = list.slice(start, start + size);
    const more = start + size < list.length;
    return {
      Items: page,
      ...(more ? { LastEvaluatedKey: { PK: v[':pk'], SK: page[page.length - 1].SK } } : {}),
    };
  });
  return queries;
};

const today = ping.easternDay(Date.now());

test('a report from the epoch holds TODAY\'s fault rows when the range holds more than 4,000', async (t) => {
  // Jun 7 to today at 30 rows a day: about 5,400 rows, well past the old cap.
  const faults = partition('FAULT', '2026-06-07', today, 30);
  assert.ok(faults.length > 4000);
  fakeDdb(t, { FAULT: faults });
  const r = await ping.report('2025-01-01');
  assert.ok(r.faults.some((f) => f.day === today), 'no fault row dated today');
  assert.equal(r.faults.length, faults.length, 'every row in range');
  assert.equal(r.faults[0].day, '2026-06-07', 'and the oldest too');
  // Still ascending, the order every consumer was written against.
  for (let i = 1; i < r.faults.length; i += 1) assert.ok(r.faults[i - 1].key <= r.faults[i].key);
  assert.deepEqual(r.faultCoverage, {
    truncated: false, rows: faults.length, oldestDay: '2026-06-07', newestDay: today,
  });
});

test('the offer-failure read reaches today the same way', async (t) => {
  const fails = partition('OFFERFAIL', '2026-06-07', today, 30);
  fakeDdb(t, { OFFERFAIL: fails });
  const r = await ping.report('2025-01-01');
  assert.ok(r.offerFailures.some((f) => f.day === today), 'no offer-failure row dated today');
  assert.equal(r.offerFailures.length, fails.length);
  assert.equal(r.offerFailureCoverage.truncated, false);
  assert.equal(r.offerFailureCoverage.newestDay, today);
});

test('past the safety ceiling the NEWEST rows are kept and the cut is said out loud', async (t) => {
  const max = ping.FAULT_READ_MAX;
  const perDay = 200;
  const days = Math.ceil((max * 1.5) / perDay);
  const faults = partition('FAULT', addDays(today, -days + 1), today, perDay);
  assert.ok(faults.length > max);
  const queries = fakeDdb(t, { FAULT: faults });
  const r = await ping.report('2025-01-01');
  assert.equal(r.faults.length, max);
  assert.equal(r.faults[r.faults.length - 1].day, today, 'newest kept');
  assert.ok(queries.every((q) => q.ScanIndexForward === false), 'read newest-first');
  assert.equal(r.faultCoverage.truncated, true);
  assert.equal(r.faultCoverage.newestDay, today);
  assert.equal(r.faultCoverage.oldestDay, r.faults[0].day);
  assert.ok(r.faultCoverage.oldestDay > faults[0].day, 'and the oldest day says where the cut fell');
});

test('an empty partition reports empty coverage rather than inventing days', async (t) => {
  fakeDdb(t, {});
  const r = await ping.report('2026-11-01');
  assert.deepEqual(r.faults, []);
  assert.deepEqual(r.faultCoverage, { truncated: false, rows: 0, oldestDay: null, newestDay: null });
});

test('a failed fault read is UNKNOWN coverage, never an empty range that reads as zero', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (cmd) => {
    if (cmd.input.ExpressionAttributeValues?.[':pk'] === 'FAULT') throw new Error('throttled');
    return { Items: [] };
  });
  const r = await ping.report('2026-11-01');
  assert.deepEqual(r.faults, []);
  assert.equal(r.faultCoverage.failed, true);
});
