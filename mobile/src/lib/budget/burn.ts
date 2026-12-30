/**
 * What today has COST so far, itemised by source.
 *
 * Four things can charge a day and one can refund it. In descending order of
 * how much of it we already had:
 *
 *   1. Logged activities x duration x the per-type weight (./load).
 *   2. Minutes the heart sat above the user's OWN exertion line, priced by how
 *      far above it sat. Not %HRmax — workoutZones.ts is right for the workout
 *      report and wrong here.
 *   3. Upright time, the real limiter in POTS and the axis nobody bills for.
 *   4. A named multiplier from the user's own correlations, capped and only
 *      ever charged when it can be named.
 *   5. Restorative entries, which REFUND (see CREDIT_CAP below).
 *
 * And a floor, not a sum: steps. A day with nothing logged still shows a
 * number, because every phone counts its own steps whether or not the user
 * owns a wearable.
 *
 * Pure: no store, no native, no React. The caller resolves types and passes
 * the exertion line in, so this module never reaches for a baseline.
 */
import type { DayRecord, DayLoad, Entry, TypeDef } from '../types';
import { CREDIT_CAP, entryCost, hrBoostFor, loadOf, type EntryCost } from './load';
import { hm, steps as fmtSteps } from './format';

/** A minute above the exertion line costs a moderate minute. It is real work
 *  by definition: the line is the user's own resting rate plus a margin. */
export const HR_PER_MIN = 1.0;

/**
 * How far above the line each intensity band reaches, in bpm.
 *
 * The bands exist because `DayLoad` cannot hold the curve — the all-day series
 * never enters the journal — and a single "minutes above" total cannot tell an
 * afternoon at line+2 from an afternoon at line+45. Three buckets is enough
 * resolution for a price and few enough to state in a sentence.
 *
 * The EDGES are a storage decision; the PRICE is `hrBoostFor`, so retuning the
 * slope reprices every stored day rather than needing a re-read.
 */
export const HR_BAND_EDGES = [0, 10, 25];

/**
 * The offset each band is charged at: the midpoint of a bounded band, the
 * lower edge of the open one — which already sits past the cap, so the top
 * band is simply the cap and an outlier peak cannot inflate it.
 */
export const HR_BAND_OFFSETS = HR_BAND_EDGES.map((lo, i) => (
  i + 1 < HR_BAND_EDGES.length ? (lo + HR_BAND_EDGES[i + 1]) / 2 : lo
));

/** Which band a heart rate `delta` bpm above the line belongs to. */
export function hrBandOf(delta: number): number {
  let i = 0;
  while (i + 1 < HR_BAND_EDGES.length && delta >= HR_BAND_EDGES[i + 1]) i++;
  return i;
}

/**
 * Effort minutes for a set of band minutes: each band's minutes at its own
 * multiplier. Equal to the flat total when everything sat just over the line,
 * and up to 1.5x when it did not.
 */
export function hrBandEffort(bands: number[] | null | undefined): number | null {
  if (!bands || !bands.length) return null;
  return bands.reduce((sum, min, i) => sum + min * hrBoostFor(HR_BAND_OFFSETS[i] ?? 0), 0);
}

/** Minutes per slot of `DayLoad.hrAboveSlots`. Fine enough to tell a walk from
 *  the errand after it, coarse enough to be a few dozen numbers on a hard day. */
export const HR_SLOT_MIN = 10;

/**
 * Take `minutes` off a band set from the TOP down, and return what is left.
 *
 * Used to net out a logged workout, whose own row already charged those
 * minutes at its own heart rate. Removing them from the cheapest band first
 * would leave the expensive minutes standing and bill the hard part twice —
 * a run is the top of the day, so it comes off the top.
 */
export function hrBandsLess(bands: number[], minutes: number): number[] {
  const out = [...bands];
  let left = minutes;
  for (let i = out.length - 1; i >= 0 && left > 0; i--) {
    const take = Math.min(out[i], left);
    out[i] -= take;
    left -= take;
  }
  return out;
}

/**
 * A minute the heart spends BELOW the user's own recovery line, while awake,
 * pays back at the same rate a restorative activity does.
 *
 * This is the symmetric half of the heart-rate row: if minutes above the
 * exertion line are what the day costs, minutes genuinely settled below resting
 * are what it gives back. It is also the only credit the user does not have to
 * remember to log, which for this population matters more than it sounds —
 * lying down is the thing they are least likely to write in a journal.
 */
export const RECOVERY_PER_MIN = -0.2;

/** A minute upright costs a fifth of a moderate minute. Small per minute and
 *  large per day, which is exactly how standing works for this population:
 *  nobody is felled by four minutes in a queue and plenty are felled by four
 *  hours on their feet. */
export const UPRIGHT_PER_MIN = 0.2;

/** Effort minutes per step. 8,000 steps lands near 88, a moderate 90-minute
 *  day, which is the shape a phone-only user should see. */
export const STEP_EFFORT = 0.011;

/** The most a named correlation may multiply a day's cost by. */
export const MULTIPLIER_CAP = 1.25;

/**
 * The FLOOR under the gap tolerance, not the tolerance itself. See
 * `gapToleranceFor`, which is what every consumer actually asks.
 *
 * Gaps longer than the tolerance are UNCOVERED, not rest: a watch on the
 * charger must never read as a restful afternoon.
 */
export const HR_GAP_MIN = 5;

/** The ordinary ceiling on the tolerance: past half an hour of silence nobody
 *  can say what a heart was doing. It is NOT a hard cap — see `GAP_KEEP`,
 *  which stops it falling below the day's own cadence. */
export const HR_GAP_MAX = 30;

/**
 * The tolerance may never be tighter than this multiple of the day's OWN
 * sampling cadence, whatever `HR_GAP_MAX` says.
 *
 * Without it the ceiling is a cliff that a sparse day falls off entirely. A
 * fixed five minutes was priced for a strap and `gapToleranceFor` was written
 * to fix exactly that — but a fixed CEILING has the same shape one cadence
 * further out, and at twenty minutes it sat right on top of a background
 * wrist. Measured on one fixed day resampled at every rate: at a 20-minute
 * cadence every ordinary interval exceeded the ceiling, so 66 real minutes
 * above the line were reported as 7 and 16 hours of wear as 5½, and at a
 * 30-minute cadence the day came back as never watched at all — no row, no
 * minutes, and an envelope that called it low confidence. Meanwhile the
 * drill-in drew the user's own spikes over the line above the number, which is
 * the app telling somebody their hard day did not happen.
 *
 * So a day's ordinary spacing always counts, and a hole of more than
 * `GAP_KEEP` times it never does. A charger break is a multiple of any
 * cadence and stays unknown on every one of them. Note that the day is still
 * stamped with `hrSampleGapMin`, so `typicalResolution` keeps a sparse day out
 * of the ceiling's evidence statistic: counting it is not the same as fitting
 * to it.
 */
export const GAP_KEEP = 1.5;

/**
 * The hard ceiling, which nothing may stretch past — not `GAP_KEEP`, not a
 * cadence, not anything.
 *
 * `GAP_KEEP` reads the day's own spacing, and a day holding FOUR readings has
 * a "cadence" of several hours; without this it would buy a five-hour
 * tolerance and report itself as watched end to end, which is the invention
 * this module exists to refuse. An hour is the number the rest of the file
 * already uses for it: a charger break is an hour, and it stays unknown on
 * every cadence.
 */
export const HR_GAP_HARD = 60;

/** How many typical gaps a run of missing samples may span before the stretch
 *  is called uncovered. Three, so an ordinary cadence tolerates a couple of
 *  dropped readings and nothing like a charger break. */
export const GAP_TOLERANCE_K = 3;

/** Where in the day's own gap distribution the typical spacing is read. High
 *  rather than middling, so a day that is PART continuous strap and part
 *  background wrist is tolerant enough for the wrist half; the few enormous
 *  gaps that matter (a charger break) sit far above it either way. */
export const GAP_PCT = 0.75;

/**
 * How long a gap in THIS day's series may be and still count as covered.
 *
 * A fixed five minutes was priced for a continuous strap trace, and a wrist
 * sampling in the background sits right on top of it: Apple writes a passive
 * reading every few minutes, so whether each interval counted was decided by
 * sampling jitter rather than by anything about the day. A whole background
 * day could come back with almost no coverage, which the burn then read as a
 * day it could not see and the envelope read as low confidence, and the honest
 * answer was simply that the threshold belonged to a different sensor.
 *
 * So the tolerance is read off the day's own cadence, the same way the
 * standing band is now read off the day's own quiet level. A strap day's
 * typical gap is a second, so the FLOOR holds it at exactly what it was. A
 * background day's is a few minutes, so it stretches to cover them. A charger
 * break is a multiple of either and stays unknown.
 *
 * `HR_GAP_MAX` caps how far the ordinary rule may stretch, and `GAP_KEEP` then
 * stops that cap from ever landing BELOW the day's own spacing — a ceiling
 * tighter than the cadence marks every ordinary interval uncovered and reports
 * a fully worn day as one nobody watched. The cap binds on how far we will
 * guess across silence; it may not decide that a regularly sampled day did not
 * happen.
 *
 * Pure and deterministic, so the three consumers that ask it about one series
 * cannot disagree about what "covered" means for that day.
 */
export function gapToleranceFor(series: { t: number; bpm: number }[] | null | undefined): number {
  const typical = cadenceByTimeMin(series);
  if (typical == null) return HR_GAP_MIN;
  const capped = Math.min(HR_GAP_MAX, typical * GAP_TOLERANCE_K);
  return Math.min(HR_GAP_HARD, Math.max(HR_GAP_MIN, capped, typical * GAP_KEEP));
}

/**
 * The day's own sampling cadence, in minutes between readings. Null when the
 * series is too short to have one.
 *
 * Kept UNCLAMPED and stored on the day, because it is the only honest record
 * of which instrument watched it. Coverage used to serve that purpose and no
 * longer can: now that the tolerance meets the cadence, a chest strap and a
 * background wrist both report most of the day as covered, which is the point
 * of the change and also the end of coverage as a proxy for resolution. A
 * strap reads a fiftieth of a minute here and a wrist reads six, and the ratio
 * between them is exactly the thing ./baseline needs to know before it treats
 * two days' spend as the same measurement.
 */
export function typicalGapMin(series: { t: number; bpm: number }[] | null | undefined): number | null {
  if (!series || series.length < 3) return null;
  const pts = series
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.bpm) && p.bpm > 0)
    .sort((a, b) => a.t - b.t);
  const gaps: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    const g = (pts[i].t - pts[i - 1].t) / 60;
    if (g > 0) gaps.push(g);
  }
  if (gaps.length < 2) return null;
  gaps.sort((a, b) => a - b);
  return gaps[Math.min(gaps.length - 1, Math.floor((gaps.length - 1) * GAP_PCT))];
}

/**
 * The cadence the gap TOLERANCE is read from: the same percentile, but over
 * the day's TIME rather than over its intervals — the gap a typical minute of
 * the day sat inside.
 *
 * Counting intervals let one dense burst outvote the whole day. A wrist
 * sampling every six minutes writes ~150 intervals over a waking day; a
 * seventy-minute workout, Breathe session or strap reading at one sample every
 * five seconds writes ~840 in an hour. The 75th-percentile INTERVAL was then
 * five seconds, the tolerance fell to its five-minute floor, and every ordinary
 * background gap for the rest of the day turned uncovered at once. Measured on
 * a synthetic day of exactly that shape: 176 minutes above the line became 0,
 * 534 minutes of coverage became 70, and the recovery minutes went with them —
 * so the strip handed back an hour and a half the user had really spent, the
 * phrase under it called that a saving in green, and the Recovery row vanished
 * from the drill-in between two openings. Weighted by time the burst is the
 * seventy minutes it lasted and nothing more.
 *
 * `typicalGapMin` stays count-based on purpose: it is what is stored as
 * `hrSampleGapMin` and compared across days in ./baseline, and moving its
 * meaning would put the stored days on a different scale from new ones.
 */
export function cadenceByTimeMin(series: { t: number; bpm: number }[] | null | undefined): number | null {
  if (!series || series.length < 3) return null;
  const pts = series
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.bpm) && p.bpm > 0)
    .sort((a, b) => a.t - b.t);
  const gaps: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    const g = (pts[i].t - pts[i - 1].t) / 60;
    if (g > 0) gaps.push(g);
  }
  if (gaps.length < 2) return null;
  gaps.sort((a, b) => a - b);
  const total = gaps.reduce((a, b) => a + b, 0);
  let acc = 0;
  for (const g of gaps) {
    acc += g;
    if (acc >= total * GAP_PCT) return g;
  }
  return gaps[gaps.length - 1];
}

/** Minutes a run above the line must last before it is called a stretch. */
export const STRETCH_MIN_MIN = 2;

/** Minutes of series a day needs before it is called WELL covered: the anchor
 *  of `coverageFactor`'s ramp and of the coverage word the sheet prints. */
export const HR_MIN_COVERAGE = 120;
/** ...and before it is called full coverage rather than partial. */
export const HR_FULL_COVERAGE = 600;

/**
 * Minutes of series a day needs before the minutes it DID see are charged.
 *
 * Deliberately far below `HR_MIN_COVERAGE`, because the two ask different
 * questions and sharing one number answered the second one wrong. "Did we see
 * enough of this day to say how well we saw it" is a statement about coverage
 * and belongs on the ramp above. "Did we see enough to charge what we watched
 * happen" is not: a minute above the line that the app WATCHED is real whether
 * it saw two hours of the day or sixteen, and counting it can never overstate
 * the day — the integration only ever charges time inside a covered gap.
 *
 * At 120 it silently threw those minutes away. A watch put on for the hard
 * part of the day, worn two hours and holding 19 real minutes above the line,
 * charged exactly nothing — no row, no effort, while the drill-in drew the
 * spikes over the line. That is the understatement the whole module is meant
 * to avoid, and it landed on the days that most needed counting.
 *
 * Below half an hour of series there is not enough to be a measurement of
 * anything, and the row's own coverage sentence still says how thin it was.
 */
export const HR_COUNT_MIN_COVERAGE = 30;

/** Some step providers write one record spanning the whole day. Charging that
 *  as 24 hours of walking would be absurd, so a single span is capped. */
export const MAX_SPAN_MIN = 60;

export type SpendSource = 'hr' | 'upright' | 'activities' | 'steps' | 'multiplier' | 'credits';

export interface SpendMember {
  entryId: string;
  label: string;
  minutes: number;
  effortMin: number;
  credit: boolean;
  assumed: boolean;
}

/**
 * One line of a row's own arithmetic, in the units the row charged.
 *
 * The drill-in used to re-derive these from `DayLoad` itself, which is a
 * SECOND extraction of the same day and drifted from the first the moment the
 * two disagreed about anything: the upright row charges ONE source and the
 * sheet listed all three, so a row reading "34m upright, 7m" opened on
 * 1h 59m + 3h 58m + 34m. Same rule ../insights/detail.ts follows — the sheet
 * draws the columns the claim was computed from, never a fresh pass over the
 * data. These are built where the charge is made, and they sum to the row.
 */
export interface SpendPart {
  label: string;
  /** The effort minutes this part contributed. Signed like the row. */
  effortMin: number;
}

export interface SpendRow {
  source: SpendSource;
  label: string;
  detail: string;
  /** Positive for a cost, negative for a credit. */
  effortMin: number;
  /** 0..1 against the largest row, for the row's own share bar. */
  share: number;
  members?: SpendMember[];
  /** The row's own arithmetic, summing to `effortMin`. */
  parts?: SpendPart[];
}

export type BurnCoverage = 'full' | 'partial' | 'logged-only' | 'none';

export interface Burn {
  /** What the day has cost, after credits, floored at zero. */
  effortMin: number;
  rows: SpendRow[];
  coverage: BurnCoverage;
  /** Minutes the credits gave back, after the cap. */
  creditedMin: number;
}

export interface Span {
  startMin: number;
  endMin: number;
}

/* ------------------------------------------------------------------ *
 * Series helpers. Both are fed raw by the shell and their outputs are
 * what gets stored, so the all-day heart-rate series never reaches the
 * journal.
 * ------------------------------------------------------------------ */

export interface HrAboveResult {
  aboveMin: number;
  /** Minutes per HR_BAND_EDGES band. Sums to `aboveMin` up to rounding. */
  bands: number[];
  /** The same minutes by when they fell: `[slot, ...minutes per band]`. */
  slots: number[][];
  coverageMin: number;
  stretches: number;
  longest: Span | null;
  peak: number | null;
}

/**
 * Minutes the heart spent above `lineBpm`, integrated over the gaps between
 * samples so an irregular sampling rate does not change the answer.
 *
 * A gap longer than this day's own tolerance (`gapToleranceFor`) contributes
 * nothing to coverage OR to the count. That asymmetry is the point: we would
 * rather under-report a day than invent one, and the sheet states its coverage
 * so a thin day looks thin.
 */
export function hrMinutesAbove(
  series: { t: number; bpm: number }[] | null | undefined,
  lineBpm: number | null,
): HrAboveResult | null {
  if (!series || !series.length || lineBpm == null) return null;
  const pts = series
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.bpm) && p.bpm > 0)
    .sort((a, b) => a.t - b.t);
  if (pts.length < 2) return null;
  const gapMax = gapToleranceFor(series);

  let aboveMin = 0;
  const bands = HR_BAND_EDGES.map(() => 0);
  const slots = new Map<number, number[]>();
  const place = (fromMin: number, toMin: number, band: number) => {
    for (let s = Math.floor(fromMin / HR_SLOT_MIN); s * HR_SLOT_MIN < toMin; s++) {
      const len = Math.min(toMin, (s + 1) * HR_SLOT_MIN) - Math.max(fromMin, s * HR_SLOT_MIN);
      if (len <= 0) continue;
      const row = slots.get(s) ?? HR_BAND_EDGES.map(() => 0);
      row[band] += len;
      slots.set(s, row);
    }
  };
  let coverageMin = 0;
  let stretches = 0;
  let peak = 0;
  let runStart: number | null = null;
  let longest: Span | null = null;

  const closeRun = (endSec: number) => {
    if (runStart == null) return;
    const span = { startMin: Math.round(runStart / 60), endMin: Math.round(endSec / 60) };
    if (!longest || span.endMin - span.startMin > longest.endMin - longest.startMin) longest = span;
    // A "stretch" has to last long enough to be one. Counting every crossing
    // reported 73 of them on a day holding 47 minutes above the line, which is
    // not 73 exertions, it is a heart hovering at its own line while a watch
    // samples it every forty seconds. The word promises duration.
    if (span.endMin - span.startMin >= STRETCH_MIN_MIN) stretches++;
    runStart = null;
  };

  for (let i = 0; i < pts.length; i++) {
    peak = Math.max(peak, pts[i].bpm);
    if (i === 0) continue;
    const gapMin = (pts[i].t - pts[i - 1].t) / 60;
    if (gapMin <= 0) continue;
    if (gapMin > gapMax) {
      // Uncovered. Close any open run at the last sample we actually saw.
      closeRun(pts[i - 1].t);
      continue;
    }
    coverageMin += gapMin;
    // The SHARE of the interval above the line, by linear interpolation
    // between its two samples, and the instant it crossed.
    //
    // This used to charge the whole interval whenever the two samples AVERAGED
    // above the line, which is a step function on an estimate and biases
    // upward exactly as the samples spread out: a four-minute walk caught
    // between two readings eight minutes apart was billed for both intervals
    // it touched. Against one fixed day resampled at every rate, the step rule
    // ran 15 to 31% over the truth on wrist cadences while interpolation holds
    // inside a couple of per cent. That matters more now that the tolerance
    // widens to meet those cadences.
    const a = pts[i - 1].bpm;
    const b = pts[i].bpm;
    const frac = a > lineBpm && b > lineBpm ? 1
      : a <= lineBpm && b <= lineBpm ? 0
        : Math.abs((a > lineBpm ? a : b) - lineBpm) / Math.abs(a - b);
    if (frac > 0) {
      const charged = gapMin * frac;
      aboveMin += charged;
      // The band is read off the mean of the part that was actually above,
      // which for a crossing is the midpoint between the line and the peak
      // end, never the midpoint of an interval half of which sat below it.
      const hi = Math.max(a, b);
      const band = hrBandOf((frac === 1 ? (a + b) / 2 : (lineBpm + hi) / 2) - lineBpm);
      bands[band] += charged;
      // The above part of a rise is the interval's end, of a fall its start.
      const from = a > lineBpm ? pts[i - 1].t / 60 : pts[i].t / 60 - charged;
      place(from, from + charged, band);
      // A run opens and closes at the CROSSING, not at the samples either
      // side, so the longest stretch is not padded by the approach to it. The
      // above part of an entry sits at the interval's end and of an exit at
      // its start, which is what picks the two instants apart.
      if (runStart == null) runStart = a > lineBpm ? pts[i - 1].t : pts[i].t - charged * 60;
      if (b <= lineBpm) closeRun(pts[i - 1].t + charged * 60);
    } else {
      closeRun(pts[i - 1].t);
    }
  }
  closeRun(pts[pts.length - 1].t);

  return {
    aboveMin: Math.round(aboveMin),
    bands: bands.map((m) => Math.round(m)),
    slots: [...slots.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([s, row]) => [s, ...row.map((m) => Math.round(m * 10) / 10)])
      .filter((row) => row.slice(1).some((m) => m > 0)),
    coverageMin: Math.round(coverageMin),
    stretches,
    longest,
    peak: peak > 0 ? Math.round(peak) : null,
  };
}

/**
 * Thin an all-day heart-rate series for storage, KEEPING ITS EXTREMES.
 *
 * The sidecar curve is what the drill-in draws and what `backfillHrBands`
 * re-prices an old day from, so it has to be a faithful picture of the series
 * the minutes were counted from. A stride decimation (`thinSeries`, which the
 * night curve uses) keeps every Nth sample and drops everything between, and a
 * strap streaming all day writes ten thousand samples into a four-hundred
 * point curve: a two-minute climb to 120 bpm is five samples, and four of
 * every five are thrown away. The row said "14m well above" over a trace that
 * never left green, and the user reading it went to Apple Health, found the
 * spikes there, and concluded the app had not imported them.
 *
 * So the day is cut into buckets and each bucket keeps its LOWEST and HIGHEST
 * sample, in clock order. A peak survives at its own height whatever the
 * compression, the quiet stretches stay as flat as they were, and the result
 * still integrates to the same minutes because the pairs sit where they fell.
 */
export function thinHrCurve<T extends { t: number; bpm: number }>(rows: readonly T[], max: number): T[] {
  if (rows.length <= max) return [...rows];
  const buckets = Math.max(1, Math.floor(max / 2));
  const stride = rows.length / buckets;
  const out: T[] = [];
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor(b * stride);
    const to = Math.min(rows.length, Math.floor((b + 1) * stride));
    if (to <= from) continue;
    let lo = from;
    let hi = from;
    for (let i = from + 1; i < to; i++) {
      if (rows[i].bpm < rows[lo].bpm) lo = i;
      if (rows[i].bpm > rows[hi].bpm) hi = i;
    }
    const first = Math.min(lo, hi);
    const second = Math.max(lo, hi);
    out.push(rows[first]);
    if (second !== first) out.push(rows[second]);
  }
  return out;
}

/**
 * Minutes the heart spent settled BELOW `lineBpm`, excluding the windows the
 * caller says do not count.
 *
 * Sleep is the window that matters: eight hours of the lowest heart rate of the
 * day would otherwise pay back more than any real day could spend, and sleeping
 * is not the same claim as resting through an afternoon. Same gap rule as
 * `hrMinutesAbove` — an unsampled hour is unknown, not restful.
 */
export function hrMinutesBelow(
  series: { t: number; bpm: number }[] | null | undefined,
  lineBpm: number | null,
  exclude: Span[],
): number | null {
  const hours = belowByHour(series, lineBpm, exclude);
  return hours ? Math.round(hours.reduce((a, b) => a + b, 0)) : null;
}

/** `hrMinutesBelow`, split by the clock hour each minute fell in, so the
 *  drill-in can show WHEN the day paid something back. Same samples, same
 *  exclusions, so the bars and the total cannot disagree about what counted. */
export function hrMinutesBelowByHour(
  series: { t: number; bpm: number }[] | null | undefined,
  lineBpm: number | null,
  exclude: Span[],
): number[] | null {
  const hours = belowByHour(series, lineBpm, exclude);
  return hours ? hours.map((m) => Math.round(m)) : null;
}

function belowByHour(
  series: { t: number; bpm: number }[] | null | undefined,
  lineBpm: number | null,
  exclude: Span[],
): number[] | null {
  if (!series || !series.length || lineBpm == null) return null;
  const pts = series
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.bpm) && p.bpm > 0)
    .sort((a, b) => a.t - b.t);
  if (pts.length < 2) return null;
  const out = (m: number) => exclude.some((e) => m >= e.startMin && m < e.endMin);
  const gapMax = gapToleranceFor(series);

  const below: number[] = new Array(HOURS).fill(0);
  for (let i = 1; i < pts.length; i++) {
    const gapMin = (pts[i].t - pts[i - 1].t) / 60;
    if (gapMin <= 0 || gapMin > gapMax) continue;
    const midMin = (pts[i - 1].t + pts[i].t) / 120;
    if (out(midMin)) continue;
    // Interpolated, the same way `hrMinutesAbove` charges its side of the
    // line: the two have to agree about where the crossing was, or a wide
    // interval could be counted as a whole minute of both or of neither.
    const a = pts[i - 1].bpm;
    const b = pts[i].bpm;
    const frac = a < lineBpm && b < lineBpm ? 1
      : a >= lineBpm && b >= lineBpm ? 0
        : Math.abs((a < lineBpm ? a : b) - lineBpm) / Math.abs(a - b);
    if (frac > 0) {
      below[Math.min(HOURS - 1, Math.max(0, Math.floor(midMin / 60)))] += gapMin * frac;
    }
  }
  return below;
}

/** Clock hours in a day's by-hour arrays. */
export const HOURS = 24;

/** Spans the journal keeps in `uprightSpans`. A day holding exactly this many
 *  was cut off, so its spans cannot describe the whole day. */
export const UPRIGHT_SPANS_MAX = 60;

/** Clean, cap each span at `maxSpanMin`, sort and merge. */
function mergeSpans(spans: Span[] | null | undefined, maxSpanMin: number): Span[] {
  if (!spans || !spans.length) return [];
  const clean = spans
    .filter((s) => Number.isFinite(s.startMin) && Number.isFinite(s.endMin) && s.endMin > s.startMin)
    .map((s) => ({ startMin: s.startMin, endMin: Math.min(s.endMin, s.startMin + maxSpanMin) }))
    .sort((a, b) => a.startMin - b.startMin);
  const out: Span[] = [];
  clean.forEach((s) => {
    const last = out[out.length - 1];
    if (last && s.startMin <= last.endMin) last.endMin = Math.max(last.endMin, s.endMin);
    else out.push({ ...s });
  });
  return out;
}

/**
 * Minutes holding any steps, from the sample timestamps.
 *
 * Overlaps are MERGED, not summed. On an iPhone with a paired watch the health
 * store holds both devices' step records for the same minutes, and adding them
 * would report two hours of walking for one hour of it.
 */
export function walkingMinutes(spans: Span[] | null | undefined): number | null {
  const merged = mergeSpans(spans, MAX_SPAN_MIN);
  if (!merged.length) return null;
  return Math.round(merged.reduce((t, s) => t + s.endMin - s.startMin, 0));
}

/**
 * Merged span minutes split across the clock hours they cover, 24 long.
 *
 * `maxSpanMin` defaults to the step cap so walking by the hour sums to
 * `walkingMinutes`; inferred standing and logged entries pass `Infinity`,
 * since a long stretch there is a real long stretch.
 */
export function minutesByHour(spans: Span[] | null | undefined, maxSpanMin: number = MAX_SPAN_MIN): number[] | null {
  const merged = mergeSpans(spans, maxSpanMin);
  if (!merged.length) return null;
  const out: number[] = new Array(HOURS).fill(0);
  merged.forEach((s) => {
    const a = Math.max(0, s.startMin);
    const b = Math.min(HOURS * 60, s.endMin);
    for (let h = Math.floor(a / 60); h < HOURS && h * 60 < b; h++) {
      out[h] += Math.max(0, Math.min(b, (h + 1) * 60) - Math.max(a, h * 60));
    }
  });
  return out.map((m) => Math.round(m));
}

/**
 * Where a day's upright minutes fell, by hour, in the SAME source order
 * `uprightMinutes` charges them, so the bars always describe the number on the
 * row. Watch stand time is one series; otherwise walking plus, when there is
 * a heart-rate series, the inferred standing.
 *
 * A day read before hours were kept falls back to its stored spans, but only
 * when those were not cut off. Null when the hours cannot be told honestly.
 */
export function uprightHours(load: DayLoad | undefined | null): { walk: number[] | null; still: number[] | null; stand: number[] | null } | null {
  const up = uprightMinutes(load);
  if (!load || !up) return null;
  if (up.source === 'stand') {
    const stand = load.uprightByHour?.stand ?? null;
    return stand ? { walk: null, still: null, stand } : null;
  }
  let walk = load.uprightByHour?.walk ?? null;
  let still = load.uprightByHour?.still ?? null;
  if (!load.uprightByHour && load.uprightSpans && load.uprightSpans.length < UPRIGHT_SPANS_MAX) {
    walk = minutesByHour(load.uprightSpans.filter((s) => s.kind === 'walk'));
    still = minutesByHour(load.uprightSpans.filter((s) => s.kind === 'still'), Infinity);
  }
  if (up.source === 'walk') still = null;
  return walk || still ? { walk, still, stand: null } : null;
}

/* ------------------------------------------------------------------ *
 * The spend itself.
 * ------------------------------------------------------------------ */

/** A correlation the sweep confirmed, reduced to what the budget needs. */
export interface BudgetMultiplier {
  /** "Short sleep multiplier" */
  label: string;
  /** "Your log runs 1.2x costlier under 7h" */
  detail: string;
  factor: number;
}

export interface BurnInput {
  day: DayRecord | undefined;
  types: Record<string, TypeDef>;
  lineBpm: number | null;
  multiplier?: BudgetMultiplier | null;
  /** A finished day. Only the COPY changes: a row that says "so far" about
   *  last Tuesday is describing a day that is still running. */
  past?: boolean;
}

interface Parts {
  activities: number;
  activityMembers: SpendMember[];
  /** Minutes of logged activity that already carried HR above the line. */
  hrCoveredMin: number;
  /** Minutes of logged walking or running, which upright must not re-charge. */
  walkedMin: number;
  credits: number;
  creditMembers: SpendMember[];
}

function activityParts(day: DayRecord | undefined, types: Record<string, TypeDef>, lineBpm: number | null): Parts {
  const out: Parts = { activities: 0, activityMembers: [], hrCoveredMin: 0, walkedMin: 0, credits: 0, creditMembers: [] };
  const acts = day?.activities || [];
  acts.forEach((a: Entry) => {
    const def = types[a.type];
    const c: EntryCost = entryCost(a, def, lineBpm);
    const label = def?.label || a.type;
    const m: SpendMember = {
      entryId: String(a.id || ''),
      label,
      minutes: Math.round(c.minutes),
      effortMin: c.effortMin,
      credit: c.credit,
      assumed: c.assumed,
    };
    if (c.credit) {
      out.credits += Math.abs(c.effortMin);
      out.creditMembers.push(m);
      return;
    }
    out.activities += c.effortMin;
    out.activityMembers.push(m);
    if (c.hrBoost > 1) out.hrCoveredMin += c.minutes;
    if (a.type === 'walk' || a.type === 'run' || a.type === 'hike') out.walkedMin += c.minutes;
  });
  return out;
}

/** Minutes of the passive record that fell in one stretch of the clock and
 *  have not yet been claimed by a logged activity. */
interface Pool {
  startMin: number;
  endMin: number;
  left: number[];
}

/** Claim up to `want` minutes of one band from a pool, bounded by the time the
 *  activity and the pool actually share. */
function claim(pool: Pool, band: number, win: Span, want: number): number {
  const shared = Math.min(pool.endMin, win.endMin) - Math.max(pool.startMin, win.startMin);
  const take = Math.max(0, Math.min(pool.left[band], shared, want));
  pool.left[band] -= take;
  return take;
}

/** Where the charged upright minutes fell: exact spans when the day kept them
 *  all, else the hourly totals. */
function uprightPools(load: DayLoad): Pool[] {
  const up = uprightMinutes(load);
  if (!up) return [];
  const spans = load.uprightSpans;
  if (up.source !== 'stand' && spans && spans.length < UPRIGHT_SPANS_MAX) {
    const of = (kind: 'walk' | 'still', cap: number) => mergeSpans(spans.filter((s) => s.kind === kind), cap);
    return [...of('walk', MAX_SPAN_MIN), ...(up.source === 'walk+still' ? of('still', Infinity) : [])]
      .map((s) => ({ ...s, left: [s.endMin - s.startMin] }));
  }
  const hours = uprightHours(load);
  if (!hours) return [];
  return new Array(HOURS).fill(0).map((_, h) => ({
    startMin: h * 60,
    endMin: (h + 1) * 60,
    left: [(hours.walk?.[h] || 0) + (hours.still?.[h] || 0) + (hours.stand?.[h] || 0)],
  }));
}

/** Types whose own minutes come off the upright row whole (`Parts.walkedMin`). */
const ON_FOOT = new Set(['walk', 'run', 'hike']);

/**
 * The passive minutes that are a logged activity seen a second time.
 *
 * A walk logged after the fact is already in the day twice over: the watch
 * counted the heart rate it raised and the minutes upright, and then the entry
 * charged the same half hour again. `hrCoveredMin` caught that only for an
 * entry carrying an AVERAGE heart rate above the line, which an imported
 * workout has and a hand-logged one usually does not (errands and every
 * user-created activity ask for min and max alone), so the people logging
 * most carefully were the ones charged double.
 *
 * So each minute is charged ONCE, at the dearer of the two prices: an activity
 * absorbs passive effort from its own window up to its own cost, and whatever
 * the heart did beyond that stays on the heart-rate row. That bound matters as
 * much as the fix does. A light walk at 130 bpm is priced by its type alone
 * when no average was entered, and letting it erase the heart-rate minutes
 * outright would mean writing the walk down made a hard afternoon cheap.
 *
 * An entry whose average heart rate DID price it keeps the older rule for its
 * heart-rate minutes (all of them, in `buildBurn`); here it only marks its
 * window as spoken for, so a second entry over the same time cannot claim it.
 * Needs a time on the entry and the slots on the day; without either nothing
 * is claimed, which is what every day did before.
 */
function loggedOverlap(
  day: DayRecord | undefined, types: Record<string, TypeDef>, lineBpm: number | null,
): { bands: number[]; uprightMin: number } {
  const out = { bands: HR_BAND_EDGES.map(() => 0), uprightMin: 0 };
  const load = day?.load;
  if (!load || !day?.activities?.length) return out;
  const upright = uprightPools(load);
  const hr: Pool[] = (load.hrAboveSlots || []).map(([slot, ...mins]) => ({
    startMin: slot * HR_SLOT_MIN, endMin: (slot + 1) * HR_SLOT_MIN, left: HR_BAND_EDGES.map((_, i) => mins[i] || 0),
  }));

  day.activities
    .map((a) => ({ a, c: entryCost(a, types[a.type], lineBpm) }))
    .filter(({ c }) => !c.credit)
    // Heart-rate-priced entries first: their window is spoken for in full.
    .sort((x, y) => Number(y.c.hrBoost > 1) - Number(x.c.hrBoost > 1))
    .forEach(({ a, c }) => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(a.time ?? '').trim());
      if (!m) return;
      const startMin = Number(m[1]) * 60 + Number(m[2]);
      const win = { startMin, endMin: startMin + c.minutes };

      let up = 0;
      upright.forEach((p) => { up += claim(p, 0, win, c.minutes - up); });
      if (!ON_FOOT.has(a.type)) out.uprightMin += up;

      const priced = c.hrBoost > 1;
      let room = priced ? Infinity : Math.max(0, c.effortMin - up * UPRIGHT_PER_MIN);
      for (let b = HR_BAND_EDGES.length - 1; b >= 0; b--) {
        const price = hrBoostFor(HR_BAND_OFFSETS[b]) * HR_PER_MIN;
        hr.forEach((p) => {
          const took = claim(p, b, win, room / price);
          room -= took * price;
          if (!priced) out.bands[b] += took;
        });
      }
    });
  return out;
}

/** The upright minutes and where they came from, best source first. */
export function uprightMinutes(load: DayLoad | undefined | null): { min: number; source: 'stand' | 'walk+still' | 'walk' } | null {
  if (!load) return null;
  const stand = load.standMin;
  const walk = load.walkingMin;
  const still = load.stillUprightMin;
  const own = walk != null && still != null ? { min: walk + still, source: 'walk+still' as const }
    : walk != null ? { min: walk, source: 'walk' as const }
      : null;
  if (stand == null) return own;
  // Apple Stand Time is a FLOOR, not a verdict. The watch credits a stand hour
  // from a short burst of upright motion and writes nothing for the rest of
  // it, so a day holding 1h 59m of measured walking can carry 34m of stand
  // time — and preferring the smaller number charged that day 7m of upright
  // instead of 71m. Whichever source saw more of the day wins; a person cannot
  // have been upright for less time than they were demonstrably walking.
  if (own && own.min > stand) return own;
  return { min: stand, source: 'stand' };
}

/**
 * One day's spend, memoized.
 *
 * The ceiling walks 42 days, the accuracy strip walks 42 days and recomputes a
 * ceiling for each of them, and the correction walks 28 more. Without a shared
 * cache that is ~1,800 passes over the same handful of days on the Journal's
 * own render path. Same argument as `makeScoreLookup` in ./outcome, and the
 * two are always created together.
 */
export type SpendLookup = (dk: string) => number;
export type BurnLookup = (dk: string) => Burn | null;

/** The whole burn for a day, memoized. `makeSpendLookup` is built on this
 *  rather than beside it, because they are the same `buildBurn` call — the
 *  same reason ./outcome's score lookup is built on its set lookup. */
export function makeBurnLookup(
  days: Record<string, DayRecord | undefined>,
  types: Record<string, TypeDef>,
  lineBpm: number | null,
): BurnLookup {
  const cache = new Map<string, Burn | null>();
  return (dk: string) => {
    if (cache.has(dk)) return cache.get(dk) as Burn | null;
    const d = days[dk];
    const v = d ? buildBurn({ day: d, types, lineBpm, past: true }) : null;
    cache.set(dk, v);
    return v;
  };
}

export function makeSpendLookup(
  days: Record<string, DayRecord | undefined>,
  types: Record<string, TypeDef>,
  lineBpm: number | null,
  burnAt: BurnLookup = makeBurnLookup(days, types, lineBpm),
): SpendLookup {
  return (dk: string) => burnAt(dk)?.effortMin ?? 0;
}

/** The heart-rate row's own arithmetic: one line per intensity band, at the
 *  multiplier that band was charged at. Falls back to a single flat line for a
 *  day stored before bands existed, which was charged flat. */
function hrParts(bands: number[] | null, net: number, lineBpm: number | null): SpendPart[] {
  const lo = lineBpm != null ? Math.round(lineBpm) : null;
  if (!bands) {
    return [{ label: lo != null ? `${hm(net)} above ${lo} bpm` : `${hm(net)} above your line`, effortMin: net * HR_PER_MIN }];
  }
  const out: SpendPart[] = [];
  bands.forEach((min, i) => {
    if (min < 1) return;
    const from = lo != null ? lo + HR_BAND_EDGES[i] : null;
    const to = HR_BAND_EDGES[i + 1] != null && lo != null ? lo + HR_BAND_EDGES[i + 1] : null;
    const where = from == null ? `band ${i + 1}`
      : to != null ? `${from} to ${to} bpm` : `${from}+ bpm`;
    out.push({ label: `${hm(min)} at ${where}`, effortMin: min * hrBoostFor(HR_BAND_OFFSETS[i] ?? 0) * HR_PER_MIN });
  });
  return out;
}

/** The upright row's own arithmetic. The logged-walk subtraction is a LINE
 *  rather than a silent adjustment, or the parts cannot sum to the row on any
 *  day the user logged a walk. */
function uprightParts(
  load: DayLoad,
  up: { min: number; source: 'stand' | 'walk+still' | 'walk' },
  net: number,
): SpendPart[] {
  const out: SpendPart[] = [];
  const line = (label: string, min: number) => out.push({ label: `${hm(min)} ${label}`, effortMin: min * UPRIGHT_PER_MIN });
  if (up.source === 'stand') {
    line('standing or walking, from your watch', up.min);
  } else {
    // Measured walking and inferred standing are separate claims and are said
    // separately, so the estimate can be judged on its own size.
    if (load.walkingMin != null) line('walking', load.walkingMin);
    if (up.source === 'walk+still' && load.stillUprightMin != null) line('standing, estimated', load.stillUprightMin);
  }
  const removed = up.min - net;
  if (removed >= 1) {
    out.push({ label: `Less ${hm(removed)} already charged as a logged activity`, effortMin: -removed * UPRIGHT_PER_MIN });
  }
  return out;
}

export function buildBurn(input: BurnInput): Burn {
  const { day, types, lineBpm, multiplier, past } = input;
  const load = day?.load;
  const parts = activityParts(day, types, lineBpm);
  const overlap = loggedOverlap(day, types, lineBpm);
  const rows: SpendRow[] = [];

  /* --- heart rate above the line --- */
  let hrEffort = 0;
  // What we SAW is charged (the low bar); how well we saw the day is a
  // separate question with its own bar, answered by `coverage` below.
  const hrTrusted = load?.hrAboveMin != null && (load.hrCoverageMin || 0) >= HR_COUNT_MIN_COVERAGE;
  if (hrTrusted && load) {
    // Minutes a logged workout already paid for are not charged twice.
    const bands = load.hrBands && load.hrBands.length
      // The time-matched minutes come off their own bands BEFORE the older
      // rule takes the rest off the top.
      ? hrBandsLess(load.hrBands.map((m, i) => Math.max(0, m - (overlap.bands[i] || 0))), parts.hrCoveredMin)
      : null;
    const net = bands
      ? bands.reduce((a, b) => a + b, 0)
      : Math.max(0, (load.hrAboveMin || 0) - parts.hrCoveredMin);
    // Graded when the day carries bands, flat when it does not. A day stored
    // before bands existed reads as UNKNOWN intensity, which is charged at the
    // line's own rate rather than guessed upward.
    hrEffort = (bands ? (hrBandEffort(bands) ?? net) : net) * HR_PER_MIN;
    if (net >= 1) {
      const stretches = load.hrStretches || 0;
      // The arithmetic has to stay checkable: once minutes and effort minutes
      // can differ, the row says how much of the time was the expensive kind.
      const hardMin = bands ? bands.slice(1).reduce((a, b) => a + b, 0) : 0;
      // The TOTAL leads. A detail of "In 73 stretches, 14m well above" named
      // two sub-quantities of a number it never stated, so the row's own
      // minutes appeared nowhere on it and the drill-in looked like a
      // different measurement.
      const runs = stretches > 1 ? `, in ${stretches} stretches` : stretches === 1 ? ', in one stretch' : '';
      const hard = hardMin >= 5 ? `, ${hm(hardMin)} well above` : '';
      rows.push({
        source: 'hr',
        // The threshold IS the title. "Minutes above your line" made the
        // reader open the row to find out what the line was.
        label: load.lineBpm != null ? `Minutes HR above ${Math.round(load.lineBpm)} bpm` : 'Minutes above your line',
        detail: `${hm(net)} above${runs}${hard}`,
        effortMin: hrEffort,
        share: 0,
        // The NET bands, never the stored ones: minutes a logged workout
        // already paid for came off the top above, and a drill-in listing the
        // stored bands would add back exactly what was removed to stop the
        // hard part being billed twice.
        parts: hrParts(bands, net, load.lineBpm ?? null),
      });
    }
  }

  /* --- upright time --- */
  let uprightEffort = 0;
  const up = uprightMinutes(load);
  if (up && up.min > 0) {
    // Logged walks are already charged as activities, and so is any other
    // activity's own time on its feet.
    const net = Math.max(0, up.min - parts.walkedMin - overlap.uprightMin);
    const detail =
      up.source === 'stand' ? `${hm(net)} standing or walking`
        : up.source === 'walk+still' ? `${hm(net)} walking or standing, estimated`
          : `${hm(net)} walking`;
    uprightEffort = net * UPRIGHT_PER_MIN;
    if (uprightEffort >= 1) {
      rows.push({
        source: 'upright', label: 'Upright time', detail, effortMin: uprightEffort, share: 0,
        // Only the source that was CHARGED, already net of logged walks. The
        // sheet listing every source the day happened to hold is what made a
        // 7m row open on 79m of components.
        parts: load ? uprightParts(load, up, net) : undefined,
      });
    }
  }

  /* --- logged activities --- */
  if (parts.activities >= 1) {
    const names = parts.activityMembers.slice(0, 3).map((m) => m.label);
    const extra = parts.activityMembers.length - names.length;
    rows.push({
      source: 'activities',
      label: 'Logged activities',
      detail: names.join(', ') + (extra > 0 ? ` and ${extra} more` : ''),
      effortMin: parts.activities,
      share: 0,
      members: parts.activityMembers,
    });
  }

  /* --- the step floor. A floor, never a sum. --- */
  let gross = hrEffort + uprightEffort + parts.activities;
  if (load?.steps != null) {
    const floor = load.steps * STEP_EFFORT;
    if (floor > gross) {
      const diff = floor - gross;
      rows.push({
        source: 'steps',
        label: 'Steps',
        detail: gross < 1
          ? (past ? `${fmtSteps(load.steps)}, nothing else logged` : `${fmtSteps(load.steps)} so far, nothing else logged yet`)
          : (past
            ? `${fmtSteps(load.steps)}, more than the rest accounts for`
            : `${fmtSteps(load.steps)} so far, more than the rest accounts for`),
        effortMin: diff,
        share: 0,
      });
      gross = floor;
    }
  }

  /* --- a named multiplier from the user's own correlations --- */
  if (multiplier && gross > 0) {
    const f = Math.min(MULTIPLIER_CAP, Math.max(1, multiplier.factor));
    const delta = gross * (f - 1);
    if (delta >= 1) {
      rows.push({ source: 'multiplier', label: multiplier.label, detail: multiplier.detail, effortMin: delta, share: 0 });
      gross += delta;
    }
  }

  /* --- recovery, which REFUNDS --- */
  // Two sources, one row: what the user logged as rest, and the minutes their
  // heart spent settled below their own recovery line while awake.
  const settledMin = hrTrusted && load?.hrBelowMin != null ? load.hrBelowMin : 0;
  const settledEffort = settledMin * Math.abs(RECOVERY_PER_MIN);
  const rawCredit = parts.credits + settledEffort;
  const credited = Math.min(rawCredit, gross * CREDIT_CAP);
  if (credited >= 1) {
    const names = parts.creditMembers.map((m) => `${m.label} ${hm(m.minutes)}`);
    // "resting", not "settled": the reader is being told where minutes came
    // back, and "7m settled" reads as a state of the data rather than as
    // something their body did.
    if (settledMin >= 1) names.push(`${hm(settledMin)} resting`);
    rows.push({
      source: 'credits',
      label: 'Recovery time',
      detail: names.slice(0, 3).join(', '),
      effortMin: -credited,
      share: 0,
      members: parts.creditMembers,
    });
  }

  // Costs first, largest first; the credit row is always last so the reader
  // ends on the good news.
  const costs = rows.filter((r) => r.effortMin > 0).sort((a, b) => b.effortMin - a.effortMin);
  const creditRows = rows.filter((r) => r.effortMin < 0);
  const biggest = costs.length ? costs[0].effortMin : 1;
  const ordered = [...costs, ...creditRows].map((r) => ({ ...r, share: Math.min(1, Math.abs(r.effortMin) / biggest) }));

  // NOT `hrTrusted`: that bar is now the low one that decides whether watched
  // minutes are charged. The word here, and the confidence ramp it feeds, keep
  // the old bar — a two-hour read charges its minutes and still says plainly
  // that it only saw two hours.
  const hrWellCovered = load?.hrAboveMin != null && (load.hrCoverageMin || 0) >= HR_MIN_COVERAGE;
  const coverage: BurnCoverage =
    hrWellCovered && (load?.hrCoverageMin || 0) >= HR_FULL_COVERAGE ? 'full'
      : hrWellCovered ? 'partial'
        : (day?.activities?.length || load?.steps != null) ? 'logged-only'
          : 'none';

  return {
    effortMin: Math.max(0, gross - credited),
    rows: ordered,
    coverage,
    creditedMin: credited,
  };
}

/** Type-resolution helper shared with the drill-in: the weight one entry was
 *  charged at, for a sheet that wants to explain a single row. */
export function weightOf(entry: Entry, types: Record<string, TypeDef>) {
  return loadOf(types[entry.type], entry.type);
}
