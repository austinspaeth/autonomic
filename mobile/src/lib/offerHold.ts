/**
 * Holding a `timeout` report on `/ping/ofl` until it is known to be one.
 *
 * The purchase watchdog in store/iap.ts gives the store sheet two minutes. A
 * slow Face ID, a bank's 3-D Secure page or a sheet simply left open can
 * outlast that and still end in a purchase, and the attempt is settled ONCE,
 * so the late purchase used to arrive with nothing to correct: the same person
 * was reported as an offer that fell through AND as a sale.
 *
 * So a `timeout` is queued HELD until the buy tap's window ends
 * (`TAP_WINDOW_MS`, the same hour that makes a sale VERIFIED), and withdrawn if
 * the store confirms a purchase of the tapped SKU inside it. Every other
 * outcome is reported exactly as before; no new outcome string exists, so the
 * lambda needs nothing.
 *
 * The hold lives in the persisted queue rather than in a timer's closure, so a
 * relaunch neither loses a real timeout nor forgets which SKU would withdraw
 * it. The day headcount (`d`) is claimed on RELEASE, so a withdrawn timeout
 * spends nothing. Pure: store/ping.ts is the shell.
 */
import type { OfferFailureBody, PurchaseOutcome } from './ping';
import { TAP_WINDOW_MS } from './subscriberPing';

export type HeldOfl = {
  id: string;
  url: string;
  body: OfferFailureBody;
  /** The SKU whose purchase withdraws this report. Held reports only. */
  sku?: string;
  /** The offer letter whose day headcount this report may claim on release.
   *  Held reports only. */
  slot?: string;
  /** Not sent before this instant (ms). Absent once released, or never held. */
  holdUntil?: number;
};

/** When a report of `outcome` may go out, or undefined for "now". Only a
 *  timeout waits, and only when the tap it measures from is known. */
export function holdUntilFor(outcome: PurchaseOutcome, tappedAt: number | undefined): number | undefined {
  if (outcome !== 'timeout') return undefined;
  if (typeof tappedAt !== 'number' || !Number.isFinite(tappedAt)) return undefined;
  return tappedAt + TAP_WINDOW_MS;
}

export const isHeld = (item: HeldOfl, now: number): boolean =>
  typeof item.holdUntil === 'number' && now < item.holdUntil;

/** A purchase of `sku` was confirmed at `now`: withdraw the held reports it
 *  answers. A purchase of another SKU, or one after the window, withdraws
 *  nothing. */
export function dropConfirmed(queue: HeldOfl[], sku: string, now: number): HeldOfl[] {
  return queue.filter((q) => !(isHeld(q, now) && q.sku === sku));
}

/**
 * Release every report whose hold has ended. `freeSlots` holds the offer
 * letters whose headcount for today is still unclaimed; at most one released
 * report per letter takes it, and `claimed` lists the letters the shell must
 * now record as claimed.
 */
export function releaseDue(
  queue: HeldOfl[], now: number, freeSlots: ReadonlySet<string>,
): { queue: HeldOfl[]; claimed: string[] } {
  const claimed: string[] = [];
  const out = queue.map((q) => {
    if (typeof q.holdUntil !== 'number' || isHeld(q, now)) return q;
    const { holdUntil: _h, sku: _s, slot, ...rest } = q;
    if (slot && freeSlots.has(slot) && !claimed.includes(slot)) {
      claimed.push(slot);
      return { ...rest, body: { ...rest.body, d: 1 as const } };
    }
    return rest;
  });
  return { queue: out, claimed };
}

/** The earliest instant a held report becomes due, if any. */
export function nextReleaseAt(queue: HeldOfl[], now: number): number | undefined {
  let next: number | undefined;
  for (const q of queue) {
    if (!isHeld(q, now)) continue;
    if (next === undefined || (q.holdUntil as number) < next) next = q.holdUntil;
  }
  return next;
}
