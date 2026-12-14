/**
 * "Is this affecting me?" for ONE thing the user named and checks off on the
 * days it happens.
 *
 * The user only ever types a name and ticks days. The engine finds the rest:
 * WHICH outcome moved, in WHICH direction, and after HOW LONG. Each rule below
 * is here because the alternative is telling a chronically ill person
 * something false about their body.
 *
 * 1. WHICH DAYS COUNT. Only days inside the run (start → the look that
 *    concluded it). A checked day is an exposure day. An unchecked day is a
 *    WITHOUT day only when the user logged something else that day
 *    (`isEngagedDay`), the same rule `isTrackedDay` applies to bowel
 *    movements: an untouched day is silent about everything, never a day it
 *    did not happen. Everything else is unknown and counted as "not logged".
 *
 * 2. THE DELAY IS FOUND, NOT ASKED. Every outcome is tested at lags 0-3.
 *    At lag k, an outcome on day t is in the EXPOSURE group when day t-k was
 *    checked. It is in the WITHOUT group only when every day from t-k to t is
 *    a known without-day: so a pizza yesterday can never sit in today's
 *    "without" group at lag 1, and an unknown day anywhere in that window
 *    leaves t out of the without group rather than guessing. Days before the
 *    run started are unknown (we were not told).
 *
 * 3. ONE FAMILY PER LOOK. All 4 outcomes × 4 lags go into one Benjamini–
 *    Hochberg family, rank statistics only (Mann–Whitney, tie-corrected), so
 *    a 130 bpm artifact cannot invent a result.
 *
 * 4. REPEATED LOOKS CANNOT MANUFACTURE A RESULT. The engine only looks at
 *    fixed checkpoints: when the 6th, 10th, 15th and 20th exposure day has had
 *    `MAX_LAG` days for its outcomes to arrive, and once when the run reaches
 *    `CAP_RUN_DAYS`. That is at most `MAX_LOOKS` looks, and each one runs its
 *    BH family at `LOOK_Q` = FAMILY_Q / MAX_LOOKS (a Bonferroni split of the
 *    budget across looks: simple, and independent of how many looks a run
 *    happens to reach). The schedule is a pure function of the journal, so
 *    re-running it on every launch replays the SAME looks rather than adding
 *    new ones. MEASURED, 300 noise journals of 75 days with a random check
 *    column: 6 concluded positive or negative (2%, inside the ~1 in 30 bar),
 *    while a next-day RMSSD drop of 8 ms on a 6 ms day-to-day spread was found
 *    in 66 of 100. The two levers trade directly: a 15-day cap at
 *    LOOK_Q 0.01 was 2/300 noise but found that drop only 30 times in 100, and
 *    LOOK_Q 0.05 at a 20-day cap was 14/300 noise, past the bar. The noise
 *    suite pins the rate.
 *
 * 5. A FINDING MUST BE VISIBLE AND MUST SURVIVE ITS OWN MONTH. A gap that
 *    prints as 0 is not a finding (`hasVisibleDelta`, the correlation path's
 *    rule), and on a run of `DETREND_MIN_SPAN` days or more each survivor is
 *    re-tested on every day's departure from its own month (`detrended`), as
 *    the Insights sweep does, so a slow slide cannot be pinned on whatever was
 *    being checked during it.
 *
 * 6. THE VERDICT IS A WEIGHTED BALANCE, NOT UNANIMITY. "Sleep unchanged, HRV
 *    tanked" is a negative result. Each outcome contributes
 *    weight × signed effect × evidence strength; at least one outcome must
 *    survive; and the side holding `LEAN_SHARE` of the absolute total wins.
 *    A genuine split is "No clear impact" (mixed). A null is "No clear
 *    impact" only at the final look, so absence of evidence is never
 *    declared early.
 *
 * Weights (`WEIGHTS`): morning RMSSD 3, because it is the measurement this
 * app exists for and the most direct read of autonomic state; symptoms 2,
 * because it is what the person actually feels; day score 1 and sleep 1. The
 * day score is built from the baseline reading AND sleep already, so weighting
 * it any higher would count HRV twice.
 *
 * Pure: no store, no MMKV, no React.
 */
import { benjaminiHochberg, mannWhitney } from '../insights/stats';
import { detrended, DETREND_MIN_SPAN, DETREND_MAX_P } from '../insights/correlate';
import type {
  ExperimentDayState, ExperimentOutcome, ExperimentOutcomeId, ExperimentResult, ExperimentVerdict,
} from '../types';

/* ---------- constants ---------- */

export const MAX_LAG = 3;
export const LAGS = [0, 1, 2, 3] as const;
/** No verdict before this many exposure days AND without days. */
export const MIN_EXPOSED = 6;
export const MIN_WITHOUT = 6;
/** Looks happen at these exposure counts (once each has matured). */
export const CHECKPOINTS = [6, 10, 15, 20] as const;
/** The null cap: the last checkpoint, or this many days into the run. */
export const CAP_EXPOSED = 20;
export const CAP_RUN_DAYS = 60;
/** Upper bound on looks per run: four checkpoints plus the day cap. */
export const MAX_LOOKS = CHECKPOINTS.length + 1;
export const FAMILY_Q = 0.10;
/** The per-look BH level. */
export const LOOK_Q = FAMILY_Q / MAX_LOOKS;
/** A test needs this many values on each side, or it is not run at all. */
export const MIN_TEST_GROUP = 5;
/** Importance of each outcome in the verdict. See the module note. */
export const WEIGHTS: Record<ExperimentOutcomeId, number> = { rmssd: 3, symptoms: 2, score: 1, sleep: 1 };
/** The share of the weighted total one side must hold to be the verdict. */
export const LEAN_SHARE = 2 / 3;
/** A q this small (or smaller) is full-strength evidence. */
export const STRONG_Q = 0.001;
/** The faintest a survivor is drawn: surviving is already a real bar. */
export const SURVIVOR_FLOOR = 0.4;
/** A non-survivor counts weakly, fading to nothing at this raw p... */
export const WEAK_P_SPAN = 0.2;
/** ...and never more than this. */
export const WEAK_MAX = 0.5;
/** Running at once. The start sheet explains it; nothing is refused silently. */
export const MAX_RUNNING = 3;

/** Display order, heaviest first. */
export const OUTCOME_ORDER: ExperimentOutcomeId[] = ['rmssd', 'sleep', 'score', 'symptoms'];

/** +1: higher is better. Symptoms: fewer is better. Sleep: longer is better,
 *  which holds across the range people in this population actually sleep. */
export const DIRECTION: Record<ExperimentOutcomeId, 1 | -1> = { rmssd: 1, sleep: 1, score: 1, symptoms: -1 };

/** How each gap is printed: the precision decides what counts as visible. */
export function fmtGap(id: ExperimentOutcomeId, v: number): string {
  if (id === 'symptoms') {
    const r = Math.round(v * 10) / 10;
    return Number.isInteger(r) ? String(r) : r.toFixed(1);
  }
  return String(Math.round(v));
}

export const hasVisibleDelta = (id: ExperimentOutcomeId, gap: number): boolean => /[1-9]/.test(fmtGap(id, Math.abs(gap)));

/* ---------- inputs ---------- */

/** One run, laid out by day from its start. Every array shares the index. */
export interface RunInput {
  keys: string[];
  states: ExperimentDayState[];
  outcomes: Record<ExperimentOutcomeId, (number | null)[]>;
}

const median = (xs: number[]): number => {
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Days t (≤ end) in the WITHOUT group at lag k: t-k..t all known off. */
function withoutAt(states: ExperimentDayState[], t: number, k: number): boolean {
  if (t - k < 0) return false;
  for (let j = t - k; j <= t; j++) if (states[j] !== 'off') return false;
  return true;
}

/* ---------- the schedule ---------- */

export interface Look { index: number; final: boolean }

/**
 * The looks a run is entitled to, by day index, oldest first, up to `last`
 * (the last COMPLETE day of the run). A checkpoint look sits `MAX_LAG` days
 * after its Nth exposure, so every lag has had its outcome arrive. The day
 * cap is one more look. Anything at or after the 15th exposure's look or the
 * day cap is FINAL, which is also what lets a rare exposure that reaches its
 * 6th day only after the cap conclude on its first look.
 */
export function lookSchedule(states: ExperimentDayState[], last: number): Look[] {
  const exposures: number[] = [];
  states.forEach((s, i) => { if (s === 'on') exposures.push(i); });
  const capIndex = CAP_RUN_DAYS - 1;
  const at = new Map<number, boolean>();
  for (const n of CHECKPOINTS) {
    if (exposures.length < n) break;
    const idx = exposures[n - 1] + MAX_LAG;
    at.set(idx, (at.get(idx) || false) || n >= CAP_EXPOSED || idx >= capIndex);
  }
  at.set(capIndex, true);
  return [...at.entries()]
    .filter(([i]) => i <= last)
    .sort((a, b) => a[0] - b[0])
    .map(([index, final]) => ({ index, final }));
}

/* ---------- one look ---------- */

interface Test {
  id: ExperimentOutcomeId;
  lag: number;
  withIdx: number[];
  withoutIdx: number[];
  withVals: number[];
  withoutVals: number[];
  p: number;
  r: number;
}

/** Counts over days 0..end. Without = known off-days. */
export function counts(states: ExperimentDayState[], end = states.length - 1) {
  let exposed = 0, without = 0, unknown = 0;
  for (let i = 0; i <= end && i < states.length; i++) {
    if (states[i] === 'on') exposed++;
    else if (states[i] === 'off') without++;
    else unknown++;
  }
  return { exposed, without, unknown, days: Math.min(end + 1, states.length) };
}

function runTests(input: RunInput, end: number): Test[] {
  const out: Test[] = [];
  for (const id of OUTCOME_ORDER) {
    const col = input.outcomes[id];
    for (const lag of LAGS) {
      const withIdx: number[] = [], withoutIdx: number[] = [];
      for (let t = 0; t <= end; t++) {
        if (col[t] == null) continue;
        if (t - lag >= 0 && input.states[t - lag] === 'on') withIdx.push(t);
        else if (withoutAt(input.states, t, lag)) withoutIdx.push(t);
      }
      if (withIdx.length < MIN_TEST_GROUP || withoutIdx.length < MIN_TEST_GROUP) continue;
      const withVals = withIdx.map((t) => col[t] as number);
      const withoutVals = withoutIdx.map((t) => col[t] as number);
      const mw = mannWhitney(withVals, withoutVals);
      out.push({ id, lag, withIdx, withoutIdx, withVals, withoutVals, p: mw.p, r: mw.r });
    }
  }
  return out;
}

/** The same groups, on each day's departure from its own month. */
function holdsWithinPeriod(input: RunInput, t: Test, end: number): boolean {
  if (end + 1 < DETREND_MIN_SPAN) return true;
  const col = detrended(input.outcomes[t.id].slice(0, end + 1));
  const a = t.withIdx.map((i) => col[i]).filter((v): v is number => v != null);
  const b = t.withoutIdx.map((i) => col[i]).filter((v): v is number => v != null);
  if (a.length < MIN_TEST_GROUP || b.length < MIN_TEST_GROUP) return true; // could not check ≠ failed
  const mw = mannWhitney(a, b);
  return mw.p <= DETREND_MAX_P && Math.sign(mw.r) === Math.sign(t.r);
}

const strengthOf = (survives: boolean, q: number, p: number, visible: boolean): number => {
  if (!visible) return 0;
  if (survives) return Math.max(SURVIVOR_FLOOR, Math.min(1, Math.log(Math.max(q, 1e-12)) / Math.log(STRONG_Q)));
  return WEAK_MAX * Math.max(0, 1 - p / WEAK_P_SPAN);
};

export interface LookOutcome {
  verdict: ExperimentVerdict | null;
  mixed: boolean;
  lag: number;
  outcomes: ExperimentOutcome[];
  anySurvivor: boolean;
}

/**
 * The balance at one lag. Exported for the verdict tests, which state their
 * cases as outcomes rather than as journals.
 */
export function balance(outcomes: ExperimentOutcome[]): { verdict: ExperimentVerdict; mixed: boolean } {
  let pos = 0, neg = 0, survPos = false, survNeg = false;
  for (const o of outcomes) {
    const c = WEIGHTS[o.id] * o.effect * o.strength;
    if (c > 0) pos += c; else neg -= c;
    if (o.survives && o.effect > 0) survPos = true;
    if (o.survives && o.effect < 0) survNeg = true;
  }
  const total = pos + neg;
  if (!(survPos || survNeg) || total <= 0) return { verdict: 'none', mixed: false };
  if (survPos && pos >= LEAN_SHARE * total) return { verdict: 'positive', mixed: false };
  if (survNeg && neg >= LEAN_SHARE * total) return { verdict: 'negative', mixed: false };
  return { verdict: 'none', mixed: survPos && survNeg };
}

/** One look at days 0..end. `verdict` null: not enough days for any answer. */
export function evaluateLook(input: RunInput, end: number): LookOutcome {
  const c = counts(input.states, end);
  const empty: LookOutcome = { verdict: null, mixed: false, lag: 0, outcomes: [], anySurvivor: false };
  if (c.exposed < MIN_EXPOSED || c.without < MIN_WITHOUT) return empty;

  const tests = runTests(input, end);
  const fdr = benjaminiHochberg(tests.map((t) => t.p), LOOK_Q);
  const scored = tests.map((t, i) => {
    const gap = median(t.withVals) - median(t.withoutVals);
    const visible = hasVisibleDelta(t.id, gap);
    const survives = fdr.rejected[i] && visible && holdsWithinPeriod(input, t, end);
    const effect = t.r * DIRECTION[t.id];
    return { t, out: {
      id: t.id, gap, nWith: t.withVals.length, nWithout: t.withoutVals.length,
      p: t.p, q: fdr.q[i], survives, effect,
      strength: strengthOf(survives, fdr.q[i], t.p, visible),
    } as ExperimentOutcome };
  });

  // The reported delay: the lag carrying the most weighted surviving evidence.
  let lag = 0, best = -1;
  for (const k of LAGS) {
    const w = scored.filter((s) => s.t.lag === k && s.out.survives)
      .reduce((sum, s) => sum + WEIGHTS[s.t.id] * Math.abs(s.out.effect) * s.out.strength, 0);
    if (w > best) { best = w; lag = k; }
  }
  const anySurvivor = best > 0;
  if (!anySurvivor) {
    // Nothing survived anywhere: describe the same-day comparison.
    lag = 0;
  }
  const outcomes = OUTCOME_ORDER.map((id) => {
    const hit = scored.find((s) => s.t.id === id && s.t.lag === lag);
    return hit ? hit.out : { id, gap: null, nWith: 0, nWithout: 0, p: 1, q: 1, survives: false, effect: 0, strength: 0 };
  });
  const b = balance(outcomes);
  return { verdict: b.verdict, mixed: b.mixed, lag, outcomes, anySurvivor };
}

/* ---------- a whole run ---------- */

export interface RunProgress {
  exposed: number;
  without: number;
  unknown: number;
  days: number;
}

export interface RunConclusion {
  result: Omit<ExperimentResult, 'context'> | null;
  progress: RunProgress;
}

const stateChar = (s: ExperimentDayState) => (s === 'on' ? '1' : s === 'off' ? '0' : '.');

/**
 * Replay every look the run is entitled to, in order, up to `last` (the last
 * complete day), and stop at the first that concludes. A positive or negative
 * verdict concludes at any look; a "none" concludes only when it is MIXED (an
 * answer) or at a final look (the null cap).
 */
export function concludeRun(input: RunInput, last: number): RunConclusion {
  const progress = counts(input.states, Math.min(last, input.states.length - 1));
  for (const look of lookSchedule(input.states, last)) {
    const r = evaluateLook(input, look.index);
    if (r.verdict == null) continue;
    const done = r.verdict !== 'none' || r.mixed || look.final;
    if (!done) continue;
    const c = counts(input.states, look.index);
    return {
      progress,
      result: {
        verdict: r.verdict,
        mixed: r.mixed,
        lag: r.lag,
        at: input.keys[look.index],
        startDk: input.keys[0],
        exposed: c.exposed,
        without: c.without,
        unknown: c.unknown,
        days: c.days,
        outcomes: r.outcomes,
        rmssd: input.outcomes.rmssd.slice(0, look.index + 1),
        states: input.states.slice(0, look.index + 1).map(stateChar).join(''),
      },
    };
  }
  return { progress, result: null };
}

/** Back from the frozen string. */
export const statesOf = (s: string): ExperimentDayState[] =>
  s.split('').map((ch) => (ch === '1' ? 'on' : ch === '0' ? 'off' : null));

/**
 * The chart's shading for a frozen result: 1 where the day t-lag was checked
 * (the outcome day the result is about), 0 on a known day, null (a gap, never
 * shaded) where nothing is known.
 */
export function shiftedMarks(states: ExperimentDayState[], lag: number): (number | null)[] {
  return states.map((s, t) => {
    if (s == null) return null;
    const src = t - lag >= 0 ? states[t - lag] : null;
    if (src === 'on') return 1;
    return 0;
  });
}
