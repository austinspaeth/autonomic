/**
 * A purchase that completes AFTER the two-minute purchase watchdog (a slow
 * Face ID or bank SCA page, a store sheet left open) used to be reported on
 * `/ping/ofl` as `timeout` AND counted as a sale. The timeout report is now
 * held in the queue until the tap window ends, and dropped if the store
 * confirms a purchase of the tapped SKU inside it.
 */
import { dropConfirmed, holdUntilFor, isHeld, nextReleaseAt, releaseDue, type HeldOfl } from '../offerHold';
import { TAP_WINDOW_MS } from '../subscriberPing';

const TAP = 1_800_000_000_000;
const WATCHDOG = TAP + 2 * 60_000;
const YEARLY = 'com.autonomic.journal.yearly';
const MONTHLY = 'com.autonomic.journal.monthly';

const timeoutItem = (sku = YEARLY, id = 'a', slot = 'A'): HeldOfl => ({
  id, url: 'https://x/ping/ofl/D', body: { outcome: 'timeout' }, sku, slot, holdUntil: holdUntilFor('timeout', TAP),
});
const FREE = new Set(['A', 'F', 'H', 'P']);

/** Which reports would be POSTed at `now`, after releasing what is due. */
const sendable = (q: HeldOfl[], now: number) => releaseDue(q, now, FREE).queue.filter((i) => !isHeld(i, now));

test('only a timeout is held, and for the rest of the tap window', () => {
  expect(holdUntilFor('timeout', TAP)).toBe(TAP + TAP_WINDOW_MS);
  for (const o of ['cancelled', 'failed', 'pending', 'unstarted'] as const) {
    expect(holdUntilFor(o, TAP)).toBeUndefined();
  }
  // No tap time known (an older caller): nothing to measure the window from,
  // so it is reported at once exactly as before.
  expect(holdUntilFor('timeout', undefined)).toBeUndefined();
});

test('timeout then a purchase of the tapped SKU inside the window sends no timeout', () => {
  let q = [timeoutItem()];
  expect(sendable(q, WATCHDOG)).toEqual([]);
  q = dropConfirmed(q, YEARLY, WATCHDOG + 5 * 60_000);
  expect(q).toEqual([]);
  expect(sendable(q, TAP + TAP_WINDOW_MS + 1)).toEqual([]);
});

test('a real timeout with no purchase still reports timeout once the window ends', () => {
  const q = [timeoutItem()];
  expect(sendable(q, TAP + TAP_WINDOW_MS - 1)).toEqual([]);
  const out = sendable(q, TAP + TAP_WINDOW_MS);
  expect(out).toHaveLength(1);
  expect(out[0].body.outcome).toBe('timeout');
});

test('a purchase of a different SKU does not cancel the timeout', () => {
  const q = dropConfirmed([timeoutItem(YEARLY)], MONTHLY, WATCHDOG + 60_000);
  expect(q).toHaveLength(1);
  expect(sendable(q, TAP + TAP_WINDOW_MS)[0].body.outcome).toBe('timeout');
});

test('a purchase after the window has ended does not withdraw the timeout', () => {
  const q = dropConfirmed([timeoutItem()], YEARLY, TAP + TAP_WINDOW_MS + 1);
  expect(q).toHaveLength(1);
});

test('a held report never blocks the reports queued behind it', () => {
  const q: HeldOfl[] = [timeoutItem(), { id: 'b', url: 'u', body: { outcome: 'failed', d: 1 } }];
  expect(sendable(q, WATCHDOG).map((i) => i.id)).toEqual(['b']);
});

test('the day headcount is claimed on RELEASE, so a dropped timeout spends nothing', () => {
  // Built without `d`: the claim waits for the verdict.
  const free = releaseDue([timeoutItem()], TAP + TAP_WINDOW_MS, FREE);
  expect(free.claimed).toEqual(['A']);
  expect(free.queue[0].body.d).toBe(1);
  expect(free.queue[0]).toEqual({ id: 'a', url: 'https://x/ping/ofl/D', body: { outcome: 'timeout', d: 1 } });

  const taken = releaseDue([timeoutItem()], TAP + TAP_WINDOW_MS, new Set());
  expect(taken.claimed).toEqual([]);
  expect(taken.queue[0].body.d).toBeUndefined();

  // Two released together: one claim per offer letter.
  const two = releaseDue(
    [timeoutItem(YEARLY, 'a', 'A'), timeoutItem(MONTHLY, 'b', 'A'), timeoutItem(YEARLY, 'c', 'P')],
    TAP + TAP_WINDOW_MS, FREE,
  );
  expect(two.queue.map((i) => i.body.d)).toEqual([1, undefined, 1]);
  expect(two.claimed).toEqual(['A', 'P']);

  // Nothing due: untouched, nothing claimed.
  const none = releaseDue([timeoutItem()], WATCHDOG, FREE);
  expect(none.claimed).toEqual([]);
  expect(none.queue[0].holdUntil).toBe(TAP + TAP_WINDOW_MS);
});

test('nextReleaseAt names the earliest pending release', () => {
  expect(nextReleaseAt([], WATCHDOG)).toBeUndefined();
  const later = { ...timeoutItem(YEARLY, 'b'), holdUntil: TAP + TAP_WINDOW_MS + 10 };
  expect(nextReleaseAt([later, timeoutItem()], WATCHDOG)).toBe(TAP + TAP_WINDOW_MS);
});
