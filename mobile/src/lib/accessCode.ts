/**
 * Access codes — the pure half. A code is something the developer hands to a
 * person; entering it (Settings, long-press Subscription) extends the
 * full-access window by the number of days the server says it is worth. The
 * stateful half is ../store/accessCode, the window itself is ./tier.
 *
 * The normalisation mirrors `normCode` in sls/lambdas/ping/codes.js: move one
 * and you must move the other, or the phone's "already used here" memory and
 * the server's row stop agreeing about what one code is.
 */

export const CODE_MIN = 6;
export const CODE_MAX = 24;
/** The length the dashboard issues as "forever". At or past it the app stops
 *  counting days out loud. */
export const FOREVER_DAYS = 999;

/** Uppercased, letters and digits only: "k7wq-m2xd" and "K7WQ M2XD" are one code. */
export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Could this be a code at all? Gates the button, so nothing obviously not a
 *  code is ever sent. */
export function isPlausibleCode(raw: string): boolean {
  const n = normalizeCode(raw).length;
  return n >= CODE_MIN && n <= CODE_MAX;
}

/** What a code just added, as the card says it. Any active code is Pro on
 *  screen, whatever it is worth, so the answer is the same for every one:
 *  a paid web code (whose `days` is what REMAINS of it), a developer code of
 *  a week, a "forever" one. */
export function grantAddedText(): string {
  return 'Code accepted. You have Pro.';
}

/**
 * ANY active code grant is shown as PRO: the Settings row, the Subscription
 * sheet, no Upgrade button, no countdown, no trial wording. (It used to take
 * more than 180 days left, and a paid one-month code then read as a "Free
 * trial" the person had just paid for.) Display only: the tier underneath is
 * still 'trial', so nothing that asks "did this install pay" (the subscriber
 * pings, the tier letter) changes.
 */

/** Past this many days left a grant is "forever" and gets no end date. */
const FOREVER_LEFT_DAYS = 900;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

/** The quiet line under "Pro" on the Subscription sheet: when the code's
 *  access ends, so it does not end as a surprise. Null for a forever code. */
export function grantUntilText(untilMs: number, nowMs: number): string | null {
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  if ((untilMs - nowMs) / 86_400_000 > FOREVER_LEFT_DAYS) return null;
  const d = new Date(untilMs);
  return `Pro until ${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}
