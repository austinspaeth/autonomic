/**
 * Purchases that did not become a subscription, per DOOR and per OUTCOME.
 *
 * Read off `report.offerFailures` (POST /ping/ofl; one row per day, door,
 * outcome and error signature, `attempts` = buy taps, the platform split sums
 * to it). Mirrors `offerFailureBreakdown` in landing/master/analytics.js; move
 * both.
 *
 * The five outcomes the client reports are never pooled into one
 * "incomplete": `cancelled` is somebody closing the store sheet (not a
 * failure), `failed` is the store saying no with a code, `pending` may still
 * clear, `unstarted` never reached the store, `timeout` got no answer in two
 * minutes. An outcome from a newer client is `unknown`.
 *
 * The paywall (`P`) is a door with no offer accept behind it: it has counts,
 * never an accept rate. Its rows exist only from the server fix that started
 * storing them (the lambda refused slot P with a 204 until then).
 *
 * No imports, so `npm test` can run it under Node's type stripping.
 */

/** The offer cards, as a reader should see them. `A` sells the founder-price
 *  year now; `H` is the dated holiday card. Stored slugs are unchanged. */
export const OFFER_LABEL: Record<string, string> = {
  A: 'Annual offer (founder price)',
  F: 'Founding member',
  H: 'Holiday offer',
};

/** The OFL route's alphabet: the offer cards plus the ordinary paywall. */
export const OFFER_FAIL_LABEL: Record<string, string> = { ...OFFER_LABEL, P: 'Paywall' };

/** The offer cards as DOORS a sale came through (the `-W` token). */
export const DOOR_OFFER_LABEL: Record<string, string> = {
  A: 'Annual offer card (founder price)',
  F: 'Founder offer card',
  H: 'Holiday offer card',
};

export const OFFER_FAIL_OUTCOMES = ['cancelled', 'failed', 'pending', 'unstarted', 'timeout', 'unknown'] as const;
export type OfferFailOutcome = (typeof OFFER_FAIL_OUTCOMES)[number];

export type OfferFailureRow = {
  key: string;
  day: string;
  offer: string | null;
  offerName?: string | null;
  outcome: string;
  code: string | null;
  response: number | null;
  sub: string | null;
  msg: string;
  attempts: number;
  installs: number;
  platforms: Record<string, number>;
  versions?: Record<string, number>;
  tiers?: Record<string, number>;
};

export type OfferFailureGroup = {
  slot: string;
  name: string;
  attempts: number;
  /** Install-days; not split by platform, so null under a platform filter. */
  installs: number | null;
  outcomes: Partial<Record<OfferFailOutcome, number>>;
  /** The `failed` attempts by error, most first. */
  codes: { code: string; attempts: number }[];
};

const ORDER = ['P', 'A', 'F', 'H'];
const PLATFORM_LETTER: Record<string, string> = { ios: 'I', android: 'A' };

export function offerFailureCode(r: Pick<OfferFailureRow, 'code' | 'response' | 'sub'>): string {
  if (r.code) return r.code;
  if (r.response !== null && r.response !== undefined) return `Play response ${r.response}${r.sub ? ` (${r.sub})` : ''}`;
  if (r.sub) return r.sub;
  return 'no code';
}

export function offerFailureBreakdown(
  report: { offerFailures?: OfferFailureRow[] } | null | undefined,
  days: string[],
  platform: string = 'all',
): OfferFailureGroup[] {
  const inRange = new Set(days);
  const only = PLATFORM_LETTER[platform] || null;
  const by: Record<string, OfferFailureGroup & { _codes: Record<string, number> }> = {};
  (report?.offerFailures || []).forEach((r) => {
    if (!r || !inRange.has(r.day)) return;
    const n = only ? Number(r.platforms?.[only]) || 0 : Number(r.attempts) || 0;
    if (!n) return;
    const L = r.offer || '?';
    const g = (by[L] ||= {
      slot: L,
      name: OFFER_FAIL_LABEL[L] || `Unknown door (${L})`,
      attempts: 0,
      installs: only ? null : 0,
      outcomes: {},
      codes: [],
      _codes: {},
    });
    g.attempts += n;
    if (!only) g.installs = (g.installs || 0) + (Number(r.installs) || 0);
    const o: OfferFailOutcome = (OFFER_FAIL_OUTCOMES as readonly string[]).includes(r.outcome)
      ? (r.outcome as OfferFailOutcome)
      : 'unknown';
    g.outcomes[o] = (g.outcomes[o] || 0) + n;
    if (o === 'failed') {
      const c = offerFailureCode(r);
      g._codes[c] = (g._codes[c] || 0) + n;
    }
  });
  return Object.values(by)
    .map(({ _codes, ...g }) => ({
      ...g,
      codes: Object.entries(_codes)
        .map(([code, attempts]) => ({ code, attempts }))
        .sort((a, b) => b.attempts - a.attempts || (a.code < b.code ? -1 : 1)),
    }))
    .sort((a, b) => {
      const ia = ORDER.includes(a.slot) ? ORDER.indexOf(a.slot) : 99;
      const ib = ORDER.includes(b.slot) ? ORDER.indexOf(b.slot) : 99;
      return ia - ib || (a.slot < b.slot ? -1 : 1);
    });
}

const csv = (v: string | number) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The prompt export's lines: a sentence and a CSV table, or nothing. */
export function offerFailureLines(
  report: { offerFailures?: OfferFailureRow[] } | null | undefined,
  days: string[],
): string[] {
  const groups = offerFailureBreakdown(report, days, 'all');
  if (!groups.length) return [];
  const head = ['door', 'attempts', ...OFFER_FAIL_OUTCOMES, 'top_errors'];
  const rows = groups.map((g) =>
    [
      g.name,
      g.attempts,
      ...OFFER_FAIL_OUTCOMES.map((o) => g.outcomes[o] || 0),
      g.codes
        .slice(0, 3)
        .map((c) => `${c.code} ${c.attempts}`)
        .join('; '),
    ]
      .map(csv)
      .join(','),
  );
  return [
    'Purchase attempts that did not complete, by door and outcome (buy taps). A cancel is the person closing the store sheet, not a failure; top_errors are the store codes behind "failed". The paywall has no offer accept to divide by, and has rows only from the server fix that began storing them.',
    ['```csv', head.join(','), ...rows, '```'].join('\n'),
  ];
}
