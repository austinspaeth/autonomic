/**
 * Day-level scoring — ported from the PWA: scoreSet (weighted Autonomic
 * Score), sleepGrade, activityGrade, sleepHours, dayCleanliness,
 * streakInfo/streakTier, blueZone, readingPeriod, scoreCat.
 * Pure: operates on a days map + score context, no store imports.
 */
import { dateFromKey, keyOf, todayKey } from '../dates';
import { hrvCaptureUsedToday } from '../gating';
import { isTrustedReading } from '../hrvQuality';
import { ACTIVITY_TYPES, MED_TYPES, TRIGGER_TYPES } from '../registry';
import type { Band, CustomTypes, DayRecord, Entry, Protocol, ProtocolChange, ScoreCat, SleepRecord, SleepStages } from '../types';
import {
  BANDS, GRADE_PTS, computeScores, numOr, restingHrBands, rmssdUBands, totalPower,
  type ScoreContext,
} from './index';
import { personalBaselineCat, usualBaseline } from './baseline';
import { fmtSalt, fmtWater } from '../units';

export type DaysMap = Record<string, DayRecord>;

/* ---------- final-score bands ---------- */
/**
 * The stable identity of a day band. EVERY comparison, Record lookup and test
 * assertion keys on this; `label` and `short` are display strings and nothing
 * may branch on them. The two used to be one thing — the pacing budget
 * suppressed its number on `scoreCat(score).short === 'Crash'`, the ceiling
 * calibration marked a day dipped the same way, and the prior table was keyed
 * on the words — so renaming a band on screen silently changed what the app
 * DID. A label is copy; copy gets rewritten.
 */
export type DayKey = 'excellent' | 'good' | 'moderate' | 'compromised' | 'bad' | 'severe';
export interface DayCat { min: number; key: DayKey; label: string; short: string; color: string }
export const SCORE_CATS: DayCat[] = [
  { min: 85, key: 'excellent', label: 'Excellent Autonomic Day', short: 'Excellent', color: '#2ee06a' },
  { min: 70, key: 'good', label: 'Good Autonomic Day', short: 'Good', color: '#16a34a' },
  { min: 55, key: 'moderate', label: 'Moderate Autonomic Day', short: 'Moderate', color: '#eab308' },
  { min: 40, key: 'compromised', label: 'Compromised Day', short: 'Compromised', color: '#f97316' },
  { min: 25, key: 'bad', label: 'Bad Day', short: 'Bad', color: '#ef4444' },
  { min: 0, key: 'severe', label: 'Severe Day', short: 'Severe', color: '#b91c1c' },
];
/** The worst band: what the budget suppresses on and the calibration calls a dip. */
export const WORST_DAY_KEY: DayKey = 'severe';
export const scoreCat = (s: number): DayCat => SCORE_CATS.find((c) => s >= c.min) || SCORE_CATS[SCORE_CATS.length - 1];

/** Guidance shown on the Autonomic Outlook card. Keep this general: it speaks to
 *  capacity and pacing, never to a specific training plan. Nothing here should
 *  tell someone to exercise — on strong days it offers headroom for their own
 *  protocol and whatever activity they already tolerate, and it always defers to
 *  their plan over the number. */
export const OUTLOOK_GUIDE: Record<DayKey, string> = {
  excellent: 'Strong autonomic baseline with reserves to spare. A good day for your full protocol, and for whatever activity you normally tolerate. Work within your plan rather than past it.',
  good: 'Solid baseline. Enough reserve for your protocol and a normal day. Keep anything demanding at a level you already know you handle well.',
  moderate: 'Reduced reserves. Keep the day easy and stay with the basics of your protocol. Lean on hydration, pacing, and rest, and hold back on anything demanding.',
  compromised: 'Significantly reduced reserves. This is a recovery day: rest, hydration, and essentials only. Avoid added load and late meals.',
  bad: 'System is stressed. Rest and gentle breathing. Look at what’s driving it: sleep, food, illness, or accumulated load.',
  severe: 'Reserves are very low. A full rest day: fluids, quiet, and the basics of your protocol. Nothing demanding, and nothing to catch up on.',
};
export const TOMORROW: Record<DayKey, string> = {
  excellent: 'Tomorrow likely Good to Excellent.',
  good: 'Tomorrow likely Good.',
  moderate: 'Tomorrow likely Moderate, so plan a lighter day.',
  compromised: 'Tomorrow likely Compromised to Moderate, so keep it light.',
  bad: 'Tomorrow likely Bad. Plan a rest day.',
  severe: 'Tomorrow likely Bad to Severe. Plan for full rest.',
};

export const SCORE_TIPS: Record<string, string> = {
  'Baseline HRV': 'Your first baseline reading is a snapshot of where your system starts the day. Rest, hydration, sleep, and not over-doing it the day before all lift it.',
  'Training HRV': 'Paced breathing practice builds vagal tone over weeks. Keep the sessions regular and the pace steady.',
  'Total power': 'Low total power means little overall autonomic engagement - favor rest, fluids, and gentle movement over intensity.',
  'pNN50': 'Parasympathetic depth builds on genuine recovery days and consistent, earlier sleep.',
  'VLF power': 'Elevated VLF reflects stress load - cut late stimulation, manage stress, and wind down earlier.',
  'LF peak': 'Aim slow-breathing sessions toward about 0.08–0.10 Hz to train the baroreflex back into range.',
  'Blood pressure': 'Support pressure with fluids and electrolytes; note salt, meds, posture, and heat as context.',
  'Resting HR': 'A lower resting HR follows from hydration, rest, and avoiding stimulants and late activity.',
  'Sleep': 'Target 7h+ - an earlier, consistent bedtime is usually the single biggest lever here.',
  'Activity': "Match activity to today's capacity; pacing now prevents a post-exertional setback later.",
};

/** Which part of the day a reading belongs to (explicit period wins over clock). */
export function readingPeriod(r: Entry): 'morning' | 'midday' | 'evening' {
  if (r.period === 'Morning') return 'morning';
  if (r.period === 'Evening') return 'evening';
  const m = /^(\d{1,2}):/.exec((r.time as string) || '');
  if (!m) return 'midday';
  const h = +m[1];
  return h < 12 ? 'morning' : h >= 18 ? 'evening' : 'midday';
}

/**
 * Hours slept the night that ended the morning of `dk`. Both endpoints live on
 * the same day record: `bed` = last night's bedtime, `wake` = this morning's
 * wake. The midnight wrap handles an evening bedtime → next-morning wake.
 * Returns null when either endpoint is missing.
 */
export function sleepHours(days: DaysMap, dk: string): number | null {
  const d = days[dk];
  const bed = d && d.sleep ? d.sleep.bed : '';
  const wake = d && d.sleep ? d.sleep.wake : '';
  if (!bed || !wake) return null;
  const [bh, bm] = bed.split(':').map(Number);
  const [wh, wm] = wake.split(':').map(Number);
  let mins = wh * 60 + wm - (bh * 60 + bm);
  if (mins < 0) mins += 1440;
  return mins / 60;
}

/** Minutes covered by a stage breakdown (asleep stages + awake-in-bed). */
const stageTotal = (s: SleepStages) => s.deep + s.rem + s.core + s.awake;

/** How far the stage breakdown may sit from the bed→wake window and still be
 *  taken as describing that night. Health sources round and drop a few minutes
 *  at the edges; a watch that came off mid-night misses hours. */
const STAGE_WINDOW_TOLERANCE_MIN = 30;

/**
 * The stage breakdown for a night, but only when it still matches the recorded
 * window. Stages come from the health store; the user can afterwards correct
 * bed/wake by hand (a watch charged mid-night records half the night, so Health
 * reports half). Once the window is edited the old stage minutes no longer
 * describe it, and treating them as the night's duration is what made the hours
 * shown disagree with the times the user just entered. Returns null in that
 * case, so duration falls back to bed→wake and the stage bar is hidden.
 */
export function stagesForWindow(sleep: SleepRecord | undefined | null): SleepStages | null {
  if (!sleep || !sleep.stages) return null;
  const days: DaysMap = { d: { sleep } as DayRecord };
  const hrs = sleepHours(days, 'd');
  if (hrs == null) return sleep.stages;
  return Math.abs(hrs * 60 - stageTotal(sleep.stages)) <= STAGE_WINDOW_TOLERANCE_MIN ? sleep.stages : null;
}

/** With a CPAP a staged night counts as interrupted only past this many
 *  minutes awake. Mask adjustments are many short Awake blocks, and they trip
 *  the import's 10-minute rule (health/sleepSummary INTERRUPTED_AWAKE_MIN) on
 *  nights that were restful. 45 still catches a genuinely broken night. */
export const CPAP_INTERRUPTED_AWAKE_MIN = 45;

export interface SleepInterruption {
  /** What the grade treats the night as. */
  interrupted: boolean;
  /** Awake minutes the call was judged on; null when it fell back to the
   *  recorded flag (no staging, or a hand-edited window). */
  awakeMin: number | null;
  /** The CPAP rule decided it (a staged night with ctx.cpap). */
  cpapRule: boolean;
  /** What the record itself says, before the CPAP rule. */
  recorded: boolean;
}

/**
 * Whether a night counts as interrupted FOR GRADING. Every scoring reader of
 * the flag goes through this, never `quality === 'interrupted'` directly, or
 * the CPAP switch would hold in one place and not the next. A night with no
 * trustworthy awake minutes (hand-logged, or a window edited away from its
 * stages) keeps the flag exactly as recorded: there is nothing to judge.
 */
export function sleepInterruption(sleep: SleepRecord | undefined | null, ctx: ScoreContext = {}): SleepInterruption {
  const recorded = !!sleep && sleep.quality === 'interrupted';
  const stages = ctx.cpap ? stagesForWindow(sleep) : null;
  if (stages) {
    return { interrupted: stages.awake > CPAP_INTERRUPTED_AWAKE_MIN, awakeMin: stages.awake, cpapRule: true, recorded };
  }
  return { interrupted: recorded, awakeMin: sleep?.stages ? sleep.stages.awake : null, cpapRule: false, recorded };
}

/** Overnight-HR thresholds that demote the sleep grade. Exported so the sleep
 *  report can quote the exact numbers it graded against instead of restating
 *  them in copy that then drifts. */
export const SLEEP_HR_LOW_1 = 65;   // sleeping low at/above this costs one step
export const SLEEP_HR_LOW_2 = 75;   // ...and two steps at/above this
export const SLEEP_HR_HIGH = 110;   // an overnight peak at/above this costs one

/** The grade order demotion walks down. */
const SLEEP_GRADE_ORDER: ScoreCat[] = ['great', 'good', 'ok', 'bad', 'crash'];

export interface SleepGradeParts {
  /** Hours between bed and wake (the window, not staged sleep). */
  hours: number;
  /** As graded: with a CPAP, only a long wake counts (`sleepInterruption`). */
  interrupted: boolean;
  /** What the night's record says, before the CPAP rule. */
  recordedInterrupted: boolean;
  /** Awake minutes the CPAP rule judged, or the staged awake minutes; null
   *  when the night carries none. */
  awakeMin: number | null;
  /** The CPAP rule decided `interrupted`. */
  cpapRule: boolean;
  /** Grade from duration + quality alone, before any HR demotion. */
  base: ScoreCat;
  hrLow: number | null;
  hrHigh: number | null;
  /** Steps the sleeping low cost, and the steps the peak cost. */
  demoteLow: number;
  demoteHigh: number;
  /** Steps actually applied (the larger of the two, not their sum). */
  demote: number;
  /** The low was read but not graded: a pacemaker sets its floor. */
  pacedLow: boolean;
  cat: ScoreCat;
}

/**
 * Every input the sleep grade used, and what each one did to it. `sleepGrade`
 * is this function's `cat` — the report explains the grade from the same
 * computation rather than a second copy of the thresholds.
 */
export function sleepGradeParts(days: DaysMap, dk: string, ctx: ScoreContext = {}): SleepGradeParts | null {
  const dur = sleepHours(days, dk);
  if (dur == null) return null;
  const d = days[dk];
  const intr = sleepInterruption(d?.sleep, ctx);
  const good = !intr.interrupted;
  let cat: ScoreCat;
  if (dur >= 8 && good) cat = 'great';
  else if (dur >= 7) cat = good ? 'good' : 'ok';
  else if (dur >= 6) cat = good ? 'ok' : 'bad';
  else if (dur >= 5) cat = 'bad';
  else cat = 'crash';
  const base = cat;
  const num = (x: unknown) => { const v = parseFloat(String(x)); return isNaN(v) ? null : v; };
  const lo = d && d.sleep ? num(d.sleep.hrLow) : null;
  const hi = d && d.sleep ? num(d.sleep.hrHigh) : null;
  // A pacemaker's lower rate is a floor the low cannot go under, so the low
  // says nothing about whether the system settled. The peak is still real.
  const pacedLow = !!ctx.pacemaker && lo != null;
  const demoteLow = lo != null && !pacedLow ? (lo >= SLEEP_HR_LOW_2 ? 2 : lo >= SLEEP_HR_LOW_1 ? 1 : 0) : 0;
  const demoteHigh = hi != null && hi >= SLEEP_HR_HIGH ? 1 : 0;
  const demote = Math.max(demoteLow, demoteHigh);
  if (demote) {
    cat = SLEEP_GRADE_ORDER[Math.min(SLEEP_GRADE_ORDER.length - 1, SLEEP_GRADE_ORDER.indexOf(cat) + demote)];
  }
  return { hours: dur, interrupted: !good, recordedInterrupted: intr.recorded, awakeMin: intr.awakeMin, cpapRule: intr.cpapRule, base, hrLow: lo, hrHigh: hi, demoteLow, demoteHigh, demote, pacedLow, cat };
}

/** Sleep recovery grade for the night before `dk`. Duration + quality set the
 *  base grade; an elevated overnight heart rate then caps it — a long night
 *  spent at a high rate is not restorative sleep. The sleeping low is the
 *  strongest signal (a low that never dropped under ~65 bpm means the system
 *  never settled); a very high overnight peak also costs a step. */
export function sleepGrade(days: DaysMap, dk: string, ctx: ScoreContext = {}): ScoreCat | null {
  const parts = sleepGradeParts(days, dk, ctx);
  return parts ? parts.cat : null;
}

/** Behaviour grade from logged activity load (lightly weighted). */
export function activityGrade(acts?: Entry[]): ScoreCat | null {
  if (!acts || !acts.length) return null;
  const heavy = acts.filter((a) => ['stressfulWork', 'strength', 'coreWorkout', 'indoorBike', 'carWash'].includes(a.type));
  if (acts.some((a) => a.type === 'strenuousWork') || heavy.length >= 3) return 'bad';
  if (heavy.length === 2) return 'ok';
  return 'good';
}

export interface CompDetailMetric { label: string; raw: number; bands: Band[] | null; unit?: string; lowerBetter?: boolean }
export interface CompDetail { value: string; metrics: CompDetailMetric[]; note?: string; maxCat?: ScoreCat }
export interface ScoreComp {
  w: number; p: number; label: string; detail: CompDetail;
  /** How many of the day's readings supplied a value for this component. 1 for
   *  everything that can only come from a single entry (sleep, activity, BP). */
  readings?: number;
}

/** The full input set and what each part is worth. Exported because the
 *  confidence copy in DaySummary needs the same weights the score uses, and a
 *  second copy of the table drifts silently the first time one moves. */
export const SCORE_WEIGHTS: { label: string; w: number }[] = [
  // The two HRV readings answer different questions, so they are two inputs.
  // BASELINE (unpaced) is the snapshot of where the system sits and is the
  // heaviest single input; TRAINING (paced) is the practice, and alone feeds
  // the four spectral components below, because paced breathing is what makes
  // them measurable and a baseline's run far lower on the same bands.
  { label: 'Baseline HRV', w: 25 },
  { label: 'Training HRV', w: 15 },
  { label: 'Total power', w: 15 },
  { label: 'pNN50', w: 10 },
  { label: 'VLF power', w: 10 },
  { label: 'LF peak', w: 10 },
  { label: 'Blood pressure', w: 8 },
  { label: 'Resting HR', w: 7 },
  { label: 'Sleep', w: 8 },
  { label: 'Activity', w: 2 },
];
/** Weight of a fully logged day — what `confidence` is a percentage OF. */
export const SCORE_TOTAL_WEIGHT = SCORE_WEIGHTS.reduce((s, c) => s + c.w, 0);

export interface ScoreSetResult {
  score: number | null;
  /** Share of the full input set available today, 0-100. A fully logged day
   *  reads 100%. NOT the divisor for the headline — see `weightSum`. */
  confidence: number;
  /** The raw weight actually available (max SCORE_TOTAL_WEIGHT). The score is
   *  sum(w * p) / weightSum, so anything expressing a component in points of
   *  the final score must divide by THIS, never by `confidence`. */
  weightSum: number;
  hasStruct: boolean;
  hasUnstruct: boolean;
  comps: ScoreComp[];
  /** Trusted training (structured) readings the day held, and the usable-pulse
   *  seconds of the most recent one that stamped it — what the confidence copy
   *  needs to tell "nothing captured" apart from "captured, but too short to
   *  resolve the frequency metrics". Null seconds = an older build's reading,
   *  which stamped no coverage: unknown, not zero. */
  structCount: number;
  lastStructCoverageSec: number | null;
  /** Set when a training reading would have lifted the day further above its
   *  baseline than `TRAINING_LIFT_MAX` allows: `uncapped` is what the inputs
   *  blended to, `anchor` what the day scores without the training-only
   *  components. `score` is then `anchor + TRAINING_LIFT_MAX`. */
  trainingHeld?: { uncapped: number; anchor: number };
}

/** The components only a TRAINING (paced) reading can supply. */
export const TRAINING_ONLY = new Set(['Training HRV', 'Total power', 'pNN50', 'VLF power', 'LF peak']);
/**
 * How far a training reading may lift the day above its baseline, in points:
 * one day band (`SCORE_CATS` are 15 apart).
 *
 * THE BASELINE IS THE STATE; TRAINING IS THE PRACTICE. Paced breathing at
 * resonance is designed to raise RMSSD and total power, the training bands sit
 * almost on the baseline ones (great from 32 ms vs 34), and a training reading
 * brings 60 of the 110 weight with it, so a poor morning baseline followed by a
 * paced session read as a Good day: a 20 ms baseline (Bad) blended up to 77.
 * Users asked, fairly, which one was their real baseline. Training may still
 * pull the day DOWN as far as it likes — a poor paced reading is real news —
 * the same only-lower shape as the personal-baseline rule below.
 */
export const TRAINING_LIFT_MAX = 15;

/**
 * Recency-weighted blend of grade POINTS, oldest to newest.
 *
 * Later readings weigh more — the evening is a better description of the day
 * than the morning — but never 100%, because the morning happened too. A
 * normalized linear ramp: two readings are 1/3 and 2/3, three are 1/6, 2/6, 3/6.
 *
 * POINTS, not raw values: `lfPeak` is a non-monotone LOCATION, so an average of
 * two frequencies is not a frequency anyone measured, and the same blend is
 * already what `hrvPts` does across the two HRV kinds at 0.7/0.3.
 */
export function recencyBlend(pts: readonly number[]): number | null {
  if (!pts.length) return null;
  const denom = (pts.length * (pts.length + 1)) / 2;
  return pts.reduce((s, v, i) => s + v * (i + 1), 0) / denom;
}

/**
 * Weighted Autonomic Score from a subset of readings + the day record.
 * Missing components drop out and the weight is redistributed (confidence).
 *
 * THE DAY IS AGGREGATED, NOT SAMPLED. Every structured component used to come
 * from `last(structured)` alone, which conflated two different questions: could
 * this record RESOLVE the metric, and was the number GOOD. A short evening
 * reading resolves no frequency domain at all, so taking the last one deleted
 * Total power, VLF and LF peak that a full morning reading had measured — a
 * user who took a second reading watched her confidence fall from 77% to 42%
 * for doing it. Completeness now decides only whether a reading can CONTRIBUTE
 * a metric; every trusted reading that resolved one contributes it.
 *
 * Selection is deliberately blind to the VALUE. A worse-but-complete evening
 * reading is real data about a worse evening and must drag the day down; there
 * is no "best reading" anywhere in here. The trade-off being made is that
 * metrics captured hours apart are combined into one number — the recency ramp
 * is what keeps that honest, since the day ends where it ended.
 */
export function scoreSet(readings: Entry[], d: DayRecord, dk: string, days: DaysMap, ctx: ScoreContext = {}): ScoreSetResult {
  const last = <T,>(a: T[]): T | undefined => a[a.length - 1];
  const pts = (cat: ScoreCat | null | undefined): number | null => (cat ? GRADE_PTS[cat] : null);
  // Chronological, because the blend below is a recency ramp and "later" has to
  // mean something. Callers pass the day's readings in log order already; this
  // only makes the assumption explicit rather than load-bearing.
  const byTime = (a: Entry, b: Entry) => ((a.time as string) || '').localeCompare((b.time as string) || '');
  // Imported HRV that carries too little real RR never scores (hrvQuality.ts).
  const structured = readings.filter((r) => r.type === 'breathHrv' && isTrustedReading(r)).sort(byTime);
  const unstructured = readings.filter((r) => r.type === 'hrv' && isTrustedReading(r)).sort(byTime);
  const gStruct = structured.map((r) => computeScores(r, ctx));
  const gUn = unstructured.map((r) => computeScores(r, ctx));

  // A metric's points across every reading of that kind that RESOLVED it.
  // computeScores only records a grade it could compute, so a present key IS
  // "this record resolved it" — a 90-second reading has no `totalPower` key and
  // therefore contributes nothing to Total power, rather than deleting it.
  const blendOf = (graded: Record<string, ScoreCat>[], key: string): { p: number | null; n: number } => {
    const vals = graded.map((g) => (g[key] ? GRADE_PTS[g[key]] : null)).filter((v): v is number => v != null);
    return { p: recencyBlend(vals), n: vals.length };
  };
  /** The most recent reading that resolved `key` — what the explain sheet
   *  quotes a raw number from, since a blended grade has no raw value. */
  const lastWith = (list: Entry[], graded: Record<string, ScoreCat>[], key: string): Entry | null => {
    for (let i = list.length - 1; i >= 0; i--) if (graded[i][key]) return list[i];
    return null;
  };

  // Training RMSSD: the practice, recency-blended like every structured metric.
  const rmS = blendOf(gStruct, 'rmssd');

  // Baseline RMSSD: the FIRST reading of the day is the snapshot the day is
  // built on and dominates; later baseline readings still count (somebody who
  // cannot do paced breathing may take several) but only as a 30% say. Each is
  // graded on the absolute bands, and once the user has a usual baseline, a
  // morning BELOW it is pulled down halfway toward its personal grade.
  //
  // The personal half may only LOWER a grade, never lift one. Blended both
  // ways it graded a sustained crash against a median that had crashed with
  // it, so weeks at 18 ms read as "good", and a whole recovery shrank to half
  // its size in "better than day one". A drop off your own normal is news; a
  // bad month that has become your normal is still a bad month.
  const usual = unstructured.length ? usualBaseline(days, dk) : null;
  const baseResolved = unstructured
    .map((r, i) => ({ r, cat: gUn[i].rmssd as ScoreCat | undefined, v: parseFloat(r.rmssd as string) }))
    .filter((x) => x.cat != null);
  const baselinePts = (x: (typeof baseResolved)[number]): number => {
    const abs = GRADE_PTS[x.cat!];
    if (!usual || !Number.isFinite(x.v) || x.v <= 0) return abs;
    return Math.min(abs, 0.5 * abs + 0.5 * GRADE_PTS[personalBaselineCat(x.v, usual.median)]);
  };
  let basePts: number | null = null;
  if (baseResolved.length) {
    const p0 = baselinePts(baseResolved[0]);
    const later = recencyBlend(baseResolved.slice(1).map(baselinePts));
    basePts = later == null ? p0 : 0.7 * p0 + 0.3 * later;
  }
  const firstBase = baseResolved.length ? baseResolved[0].r : null;

  const tp = blendOf(gStruct, 'totalPower');
  const pn = blendOf(gStruct, 'pnn50');
  const vlfB = blendOf(gStruct, 'vlf');
  const lfB = blendOf(gStruct, 'lfPeak');

  const bp = last(readings.filter((r) => r.type === 'bp'));
  const bpPts = bp ? pts(computeScores(bp, ctx).bp) : null;

  const rhrs = readings.filter((r) => r.type === 'restingHr').sort(byTime);
  const rhr = last(rhrs);
  const rhrBlend = blendOf(rhrs.map((r) => computeScores(r, ctx)), 'hr');
  let rhrPts = rhrBlend.p;
  let rhrN = rhrBlend.n;
  // No logged resting HR: the first baseline reading's average IS a resting
  // heart rate (still, breathing normally), so it outranks the paced one.
  const firstBaseIdx = unstructured.findIndex((_, i) => gUn[i].avgHr != null);
  if (rhrPts == null && firstBaseIdx >= 0) {
    rhrPts = GRADE_PTS[gUn[firstBaseIdx].avgHr]; rhrN = 1;
  }
  if (rhrPts == null) {
    const fromStruct = blendOf(gStruct, 'hr');
    if (fromStruct.p != null) { rhrPts = fromStruct.p; rhrN = fromStruct.n; }
  }
  // A pacemaker's floor makes any resting rate uninformative, whichever reading
  // it came from, so the input drops out and its weight is redistributed.
  if (ctx.pacemaker) { rhrPts = null; rhrN = 0; }

  // ---- Per-component detail (raw values + bands) for the score-explain sheet ----
  // The grade is blended across the day, so there IS no single raw value behind
  // it. Each row quotes the most recent reading that resolved the metric and
  // says how many readings the grade came from, rather than implying the last
  // number is the whole story.
  const bs = last(structured);
  const nv = (x: unknown): number | null => { const v = parseFloat(x as string); return isNaN(v) ? null : v; };
  const fromN = (n: number) => (n > 1 ? `Combined across ${n} readings today, weighted toward the most recent. ` : '');
  const rmSv = (() => { const e = lastWith(structured, gStruct, 'rmssd'); return e ? nv(e.rmssd) : null; })();
  const trainDetail: CompDetail = {
    value: rmSv != null ? `${rmSv} ms` : '',
    metrics: rmSv != null ? [{ label: 'RMSSD (training)', raw: rmSv, bands: BANDS.rmssdS, unit: 'ms' }] : [],
    note: fromN(rmS.n) || undefined,
  };
  // The baseline row quotes the FIRST reading, since that is the one the grade
  // is mostly made of.
  const rmUv = firstBase ? nv(firstBase.rmssd) : null;
  const baseNote = [
    baseResolved.length > 1 ? `Your first baseline reading of the day counts most; the ${baseResolved.length - 1 === 1 ? 'later one adds' : `${baseResolved.length - 1} later ones add`} a smaller share.` : '',
    usual ? `Graded half on the standard ranges and half against your own usual baseline of ${Math.round(usual.median)} ms (${usual.n} readings over the last six weeks).` : '',
  ].filter(Boolean).join(' ');
  const baseDetail: CompDetail = {
    value: rmUv != null ? `${rmUv} ms` : '',
    metrics: rmUv != null ? [{ label: 'RMSSD (baseline)', raw: rmUv, bands: rmssdUBands(ctx), unit: 'ms' }] : [],
    note: baseNote || undefined,
  };

  const tpE = lastWith(structured, gStruct, 'totalPower');
  const tpV = tpE ? totalPower(tpE) : null;
  const tpR = tpV != null ? Math.round(tpV) : null;
  const tpDetail: CompDetail = { value: tpR != null ? `${tpR} ms²` : '', metrics: tpR != null ? [{ label: 'Total power', raw: tpR, bands: BANDS.totalPower, unit: 'ms²' }] : [], note: fromN(tp.n) || undefined };
  const pnE = lastWith(structured, gStruct, 'pnn50');
  const pnV = pnE ? nv(pnE.pnn50) : null;
  const pnDetail: CompDetail = { value: pnV != null ? `${pnV}%` : '', metrics: pnV != null ? [{ label: 'pNN50', raw: pnV, bands: BANDS.pnn50, unit: '%' }] : [], note: fromN(pn.n) || undefined };
  const vlfE = lastWith(structured, gStruct, 'vlf');
  const vlfV = vlfE ? nv(vlfE.vlowPower) : null;
  const vlfDetail: CompDetail = { value: vlfV != null ? `${vlfV} ms²` : '', metrics: vlfV != null ? [{ label: 'VLF power', raw: vlfV, bands: BANDS.vlf, unit: 'ms²', lowerBetter: true }] : [], note: fromN(vlfB.n) || undefined };
  const lfE = lastWith(structured, gStruct, 'lfPeak');
  const lfV = lfE ? nv(lfE.lfPeak) : null;
  const lfDetail: CompDetail = { value: lfV != null ? `${lfV} Hz` : '', metrics: lfV != null ? [{ label: 'LF peak', raw: lfV, bands: BANDS.lfPeak, unit: 'Hz' }] : [], note: fromN(lfB.n) || undefined };

  const sysV = bp ? nv(bp.sys) : null, diaV = bp ? nv(bp.dia) : null;
  const bpDetail: CompDetail = {
    value: bp ? `${sysV != null ? sysV : '-'}/${diaV != null ? diaV : '-'} mmHg` : '',
    metrics: [
      sysV != null ? { label: 'Systolic', raw: sysV, bands: BANDS.sys, unit: 'mmHg' } : null,
      diaV != null ? { label: 'Diastolic', raw: diaV, bands: BANDS.dia, unit: 'mmHg' } : null,
    ].filter(Boolean) as CompDetailMetric[],
  };

  let rhrV: number | null = null, rhrBands: Band[] | null = null, rhrLabel = 'Resting HR';
  if (rhr) {
    rhrV = nv(rhr.hr); rhrBands = restingHrBands(rhr.position);
    if (rhr.position) rhrLabel = `Resting HR (${rhr.position})`;
  } else if (firstBaseIdx >= 0) { rhrV = nv(unstructured[firstBaseIdx].avgHr); rhrBands = BANDS.hrBreath; rhrLabel = 'Avg HR (from baseline HRV)'; }
  else if (bs) { rhrV = nv(bs.hr); rhrBands = BANDS.hrBreath; rhrLabel = 'HR (from training HRV)'; }
  const rhrDetail: CompDetail = { value: rhrV != null ? `${rhrV} bpm` : '', metrics: rhrV != null ? [{ label: rhrLabel, raw: rhrV, bands: rhrBands, unit: 'bpm', lowerBetter: true }] : [], note: fromN(rhrN) || undefined };

  const slH = sleepHours(days, dk);
  const slInt = sleepInterruption(d?.sleep, ctx).interrupted;
  const sleepDetail: CompDetail = {
    value: slH != null ? `${slH.toFixed(1)} h${slInt ? ', interrupted' : ''}` : 'not logged',
    metrics: [],
    note: [
      'Targets 7h or more for a good grade; 8h+ and uninterrupted scores best.',
      ctx.cpap ? `With a CPAP, only more than ${CPAP_INTERRUPTED_AWAKE_MIN} minutes awake counts as interrupted.` : '',
      ctx.pacemaker
        ? 'Your overnight low is not graded, since your pacemaker sets its floor; a very high overnight peak (110+ bpm) still lowers the grade.'
        : 'An elevated overnight heart rate (sleeping low of 65+ bpm) lowers the grade, since restorative sleep needs the rate to settle.',
      'An earlier, consistent bedtime is usually the single biggest lever.',
    ].filter(Boolean).join(' '),
  };

  const actDetail: CompDetail = {
    value: (d.activities || []).length ? String((d.activities || []).length) + ' logged' : 'none logged',
    metrics: [],
    maxCat: 'good',
    note: 'Graded on pacing, not volume: a gentle or normal day scores good (the ceiling here); two heavy sessions drop it to ok, and strenuous work or three or more heavy sessions to bad. Match activity to today’s capacity to avoid a later setback.',
  };

  // Ordered exactly like SCORE_WEIGHTS, whose weights these are.
  const byLabel: Record<string, { p: number | null; detail: CompDetail; readings: number }> = {
    'Baseline HRV': { p: basePts, detail: baseDetail, readings: baseResolved.length },
    'Training HRV': { p: rmS.p, detail: trainDetail, readings: rmS.n },
    'Total power': { p: tp.p, detail: tpDetail, readings: tp.n },
    'pNN50': { p: pn.p, detail: pnDetail, readings: pn.n },
    'VLF power': { p: vlfB.p, detail: vlfDetail, readings: vlfB.n },
    'LF peak': { p: lfB.p, detail: lfDetail, readings: lfB.n },
    'Blood pressure': { p: bpPts, detail: bpDetail, readings: bp ? 1 : 0 },
    'Resting HR': { p: rhrPts, detail: rhrDetail, readings: rhrN },
    'Sleep': { p: pts(sleepGrade(days, dk, ctx)), detail: sleepDetail, readings: 1 },
    'Activity': { p: pts(activityGrade(d.activities)), detail: actDetail, readings: 1 },
  };
  const comps = SCORE_WEIGHTS
    .map((c) => ({ w: c.w, label: c.label, ...byLabel[c.label] }))
    .filter((c) => c.p != null) as ScoreComp[];

  // The most recent training reading's usable pulse, for the confidence copy —
  // absent on a reading from before capture quality was stamped, and null there
  // means UNKNOWN, never zero.
  const lastCov = bs != null && bs.coverageSec != null ? nv(bs.coverageSec) : null;
  const base = {
    hasStruct: !!structured.length, hasUnstruct: !!unstructured.length,
    structCount: structured.length, lastStructCoverageSec: lastCov,
  };
  if (!comps.length) return { score: null, confidence: 0, weightSum: 0, comps: [], ...base };
  const weightSum = comps.reduce((s, c) => s + c.w, 0);
  const sum = comps.reduce((s, c) => s + c.p * c.w, 0);
  const uncapped = Math.round(sum / weightSum);
  // Anchor on the baseline: only when the day HAS one and training added to it.
  let trainingHeld: ScoreSetResult['trainingHeld'];
  if (basePts != null && comps.some((c) => TRAINING_ONLY.has(c.label))) {
    const own = comps.filter((c) => !TRAINING_ONLY.has(c.label));
    const anchor = Math.round(own.reduce((s, c) => s + c.p * c.w, 0) / own.reduce((s, c) => s + c.w, 0));
    if (uncapped > anchor + TRAINING_LIFT_MAX) trainingHeld = { uncapped, anchor };
  }
  return {
    score: trainingHeld ? trainingHeld.anchor + TRAINING_LIFT_MAX : uncapped,
    ...(trainingHeld ? { trainingHeld } : {}),
    // A percentage of the FULL input set, so a fully logged day reads 100%. The
    // raw weight it is a percentage of stays available as `weightSum`, which is
    // what anything converting a component into points of the final score must
    // divide by — the two were one field, and presenting a 95-point sum as a
    // percent meant confidence could never reach 100.
    confidence: Math.round((weightSum / SCORE_TOTAL_WEIGHT) * 100),
    weightSum,
    comps, ...base,
  };
}

/**
 * Blue-zone flag: high baseline readiness masking a fragile training RMSSD.
 *
 * Reads the whole day, like `scoreSet` — it asks whether ANY trusted training
 * reading came back fragile, not whether one particular one did. Picking a
 * single reading (it used to take the first) made the flag depend on which
 * reading happened to be first in the array, and a fragile evening reading
 * behind a strong morning is exactly the case the flag exists for. Still not a
 * blend: this is a "did it happen at all today" question, not a grade.
 */
export function blueZone(readings: Entry[], ctx: ScoreContext = {}): boolean {
  const u = readings.find((r) => r.type === 'hrv' && isTrustedReading(r) && numOr(r.readiness) != null);
  if (!u || numOr(u.readiness)! < 90) return false;
  const fragile: ScoreCat[] = ['ok', 'bad', 'crash'];
  return readings.some((r) => r.type === 'breathHrv' && isTrustedReading(r)
    && fragile.includes(computeScores(r, ctx).rmssd));
}

/* ---------- Clean Day Streak ---------- */
export interface Criterion {
  key: string; label: string; pass: boolean;
  hard?: boolean; broken?: boolean; pending?: boolean; need?: string;
}
export interface Cleanliness { clean: boolean; criteria: Criterion[] }

/** Baseline protocol a user gets before ever opening the editor: 7h sleep,
 *  2.5 L water, no triggers, and an HRV reading. Meds/activities start off and
 *  empty — users pick their own meds in the editor (there are no default drugs
 *  any more). HRV is on because taking the reading is the one habit the whole
 *  app is built around, and a checklist that never asks for it teaches the
 *  opposite. */
export const DEFAULT_PROTOCOL: Protocol = {
  triggers: { enabled: true, types: [] },
  hrv: { enabled: true },
  water: { enabled: true, liters: 2.5 },
  // Off by default, unlike water: it arrived after people had streaks, and a
  // requirement nobody chose must not start breaking their days. 2,300 mg is
  // the default goal; the user sets their own from the salt drawer.
  salt: { enabled: false, mg: 2300 },
  meds: { enabled: false, types: [] },
  activities: { enabled: false, types: [] },
  sleep: { enabled: true, hours: 7 },
};

/** Fill a (possibly partial/absent) stored protocol with defaults. */
export function resolveProtocol(p?: Partial<Protocol> | null): Protocol {
  if (!p) return DEFAULT_PROTOCOL;
  // A timeline reaching here through an untyped context means its current one.
  if (isProtocolTimeline(p)) return resolveProtocol(p.current);
  return {
    triggers: { ...DEFAULT_PROTOCOL.triggers, ...p.triggers },
    hrv: { ...DEFAULT_PROTOCOL.hrv, ...p.hrv },
    water: { ...DEFAULT_PROTOCOL.water, ...p.water },
    salt: { ...DEFAULT_PROTOCOL.salt, ...p.salt },
    meds: { ...DEFAULT_PROTOCOL.meds, ...p.meds },
    activities: { ...DEFAULT_PROTOCOL.activities, ...p.activities },
    sleep: { ...DEFAULT_PROTOCOL.sleep, ...p.sleep },
  };
}

/* ── Protocol history ─────────────────────────────────────────────────────
 * The protocol is edited, and a day must be judged by the rules it was lived
 * under: turning the salt requirement on today must not retroactively fail
 * every earlier day that had no salt logged. So `settings.protocolHistory`
 * records each change (`{ from, protocol }`, append-only), and a past day is
 * CLEAN when it passes ANY protocol in effect from that day onward (the one it
 * was lived under, every later one, and the current one):
 *  - tightening (a requirement switched on, a goal raised, a med added) only
 *    ever applies from the day it was made;
 *  - loosening (switched off, goal lowered) applies retroactively, because a
 *    day that passes today's rules was a clean day by today's rules too;
 *  - the current protocol is always a candidate, so a past day is never judged
 *    more strictly than it was before history existed, and no protocol edit
 *    can ever shorten a past streak. (Merging the candidates into one "loosest"
 *    protocol is NOT equivalent: swapping one requirement for another merges
 *    into a protocol with no requirements, which passes nothing.)
 * Days before the first recorded entry (every journal from before history was
 * kept) are judged by that first entry WITHOUT the salt requirement, which did
 * not exist before 2.3.0 and is the one requirement nobody can have had then.
 * `settings.protocol` stays the current protocol for every other reader.
 */

/** What dayCleanliness / streakInfo / detectDownturn accept: a plain protocol
 *  (judges every day by it, the old behaviour) or a timeline. */
export interface ProtocolTimeline { current: Protocol; history: ProtocolChange[] }
export type ProtocolSource = Protocol | ProtocolTimeline;

export const isProtocolTimeline = (p: unknown): p is ProtocolTimeline =>
  !!p && typeof p === 'object' && Array.isArray((p as ProtocolTimeline).history) && !!(p as ProtocolTimeline).current;

/** The CURRENT protocol of a source (goals, today's checklist). */
export function currentProtocolOf<T extends Partial<Protocol>>(p?: T | ProtocolTimeline | null): T | Protocol | null | undefined {
  return isProtocolTimeline(p) ? p.current : p;
}

/** Build the source the historical readers should use from settings. With no
 *  history it is just the current protocol, which is the old behaviour. */
export function protocolSource(settings?: { protocol?: Protocol; protocolHistory?: ProtocolChange[] } | null): ProtocolSource {
  const current = resolveProtocol(settings?.protocol);
  const history = settings?.protocolHistory;
  return history && history.length ? { current, history } : current;
}

const withoutSalt = (p: Protocol): Protocol =>
  p.salt.enabled ? { ...p, salt: { ...p.salt, enabled: false } } : p;

/** Index of the history entry in effect on dk (the LAST with from <= dk, so
 *  same-day edits win in order), or -1 before history began. */
function entryIndexFor(history: ProtocolChange[], dk: string): number {
  for (let i = history.length - 1; i >= 0; i--) if (history[i].from <= dk) return i;
  return -1;
}

/** The protocol a day `dk` was lived under (see the block comment above):
 *  the entry in effect then, or before history the first entry without the
 *  salt requirement, which did not exist yet. Pure: `history` must be in the
 *  order it was recorded (append-only). */
export function protocolForDay(history: ProtocolChange[] | undefined, current: Protocol, dk: string): Protocol {
  if (!history || !history.length) return current;
  const i = entryIndexFor(history, dk);
  return i < 0 ? withoutSalt(resolveProtocol(history[0].protocol)) : resolveProtocol(history[i].protocol);
}

/** Every protocol a past day may be judged clean by, the one it was lived
 *  under FIRST, then each later entry and the current protocol, de-duplicated.
 *  Memoized per history array + current, keyed by entry index (-1 = before). */
const candidateCache = new WeakMap<ProtocolChange[], { current: Protocol; byIndex: Map<number, Protocol[]> }>();
function candidatesFor(history: ProtocolChange[], current: Protocol, dk: string): Protocol[] {
  let hit = candidateCache.get(history);
  if (!hit || hit.current !== current) {
    hit = { current, byIndex: new Map() };
    candidateCache.set(history, hit);
  }
  const i = entryIndexFor(history, dk);
  const cached = hit.byIndex.get(i);
  if (cached) return cached;
  const list = [protocolForDay(history, current, dk)];
  for (let j = i + 1; j < history.length; j++) list.push(resolveProtocol(history[j].protocol));
  list.push(current);
  const seen = new Set<string>();
  const out = list.filter((p) => { const k = JSON.stringify(p); if (seen.has(k)) return false; seen.add(k); return true; });
  hit.byIndex.set(i, out);
  return out;
}

/** Resolve a source to the protocol for one day. Today (and later) is always
 *  the current protocol exactly, so the live checklist and the widget agree. */
export function protocolOn(src: ProtocolSource, dk: string, today: string = todayKey()): Protocol {
  if (!isProtocolTimeline(src)) return src;
  if (dk >= today) return src.current;
  return protocolForDay(src.history, src.current, dk);
}

/** Record a protocol save. Appends `{ from: dk, protocol: next }` when it
 *  differs from the protocol in effect; a second change on the same day
 *  replaces that day's entry, EXCEPT the first entry, which also stands for
 *  every day before history began and so is never overwritten. An empty
 *  history is seeded with the previous protocol first, for the same reason.
 *  Returns a NEW array (never mutates). */
export function recordProtocolChange(
  history: ProtocolChange[] | undefined, prev: Protocol, next: Protocol, dk: string,
): ProtocolChange[] {
  const had = !!(history && history.length);
  const list = had ? [...history!] : [{ from: dk, protocol: prev }];
  // The current protocol was changed somewhere history did not see (an older
  // build after a rollback, an imported journal). Record it before replacing
  // it, or the past days it judged clean would lose it as a candidate.
  const stray = !sameProtocol(resolveProtocol(list[list.length - 1].protocol), prev);
  if (stray) list.push({ from: dk, protocol: prev });
  const last = list[list.length - 1];
  if (sameProtocol(resolveProtocol(last.protocol), next)) return had && !stray ? history! : list;
  if (!stray && last.from === dk && list.length > 1) list[list.length - 1] = { from: dk, protocol: next };
  else list.push({ from: dk, protocol: next });
  return list;
}

/** Write a new current protocol AND record it in the history, on `settings`
 *  in place. Every protocol save goes through this (editor, goal cards). */
export function applyProtocolChange(
  settings: { protocol?: Protocol; protocolHistory?: ProtocolChange[] }, next: Protocol, dk: string = todayKey(),
): void {
  const prev = resolveProtocol(settings.protocol);
  settings.protocolHistory = recordProtocolChange(settings.protocolHistory, prev, resolveProtocol(next), dk);
  settings.protocol = next;
}

export function sameProtocol(a: Protocol, b: Protocol): boolean {
  return JSON.stringify(resolveProtocol(a)) === JSON.stringify(resolveProtocol(b));
}

/** Daily water goal (liters): the clean-day protocol amount when one is set,
 *  otherwise the 2.5 L default. The protocol holds the ONE goal number, whether
 *  or not water is an enabled requirement — `enabled` only decides whether the
 *  goal counts toward the clean-day streak, not what the goal is. */
export function waterGoalL(p?: Partial<Protocol> | ProtocolTimeline | null): number {
  const w = resolveProtocol(currentProtocolOf(p)).water;
  return w.liters > 0 ? w.liters : DEFAULT_PROTOCOL.water.liters;
}

/** Daily salt goal (milligrams of salt), the `waterGoalL` rule: the protocol
 *  holds the one number whether or not salt is an enabled requirement. */
export function saltGoalMg(p?: Partial<Protocol> | ProtocolTimeline | null): number {
  const v = resolveProtocol(currentProtocolOf(p)).salt;
  return v.mg > 0 ? v.mg : DEFAULT_PROTOCOL.salt.mg;
}

const typeLabel = (map: Record<string, { label: string }>, k: string, custom?: Record<string, { label: string }>) => custom?.[k]?.label || map[k]?.label || k;
const joinLabels = (map: Record<string, { label: string }>, keys: string[], custom?: Record<string, { label: string }>) => keys.map((k) => typeLabel(map, k, custom)).join(', ');

/** Build the clean-day checklist for a day against a protocol. An absent or
 *  empty day yields the same criteria as a blank one — every requirement simply
 *  reads as unmet. This is the DISPLAY primitive: it lets the streak widget show
 *  a new user their protocol before anything is logged. Streak/rate math still
 *  goes through dayCleanliness, which returns null for days with no record so a
 *  gap day is excluded rather than counted as a broken day. */
export function protocolCriteria(days: DaysMap, dk: string, protocol: Protocol = DEFAULT_PROTOCOL, custom?: CustomTypes): Criterion[] {
  const d = days[dk];
  const criteria: Criterion[] = [];

  // Triggers (hard — logging one can't be undone for the day). Empty selection
  // means "avoid all triggers"; a selection narrows it to those specific ones.
  if (protocol.triggers.enabled) {
    const triggers = (d && d.food && d.food.triggers) || {};
    const count = (k: string) => (triggers[k] > 0 ? triggers[k] : 0);
    const sel = protocol.triggers.types;
    const logged = (sel.length ? sel : Object.keys(triggers)).reduce((s, k) => s + count(k), 0);
    const label = sel.length ? `No ${joinLabels(TRIGGER_TYPES, sel, custom?.triggers)}` : 'No triggers';
    criteria.push({ key: 'triggers', label, pass: logged === 0, hard: true, broken: logged > 0 });
  }

  // At least one HRV reading taken that day: in-app, or a real session imported
  // from the health store (hrvCaptureUsedToday says which imports count).
  if (protocol.hrv.enabled) {
    criteria.push({ key: 'hrv', label: 'Take an HRV reading', pass: hrvCaptureUsedToday(d) > 0 });
  }

  if (protocol.water.enabled) {
    const water = (d && d.food && d.food.water) || 0;
    criteria.push({ key: 'water', label: `Water (${fmtWater(protocol.water.liters)})`, pass: water >= protocol.water.liters });
  }

  // Optional-chained: a protocol stored before salt existed reaches here
  // unresolved from a few call sites, and reads as "not required".
  if (protocol.salt?.enabled) {
    const salt = (d && d.food && d.food.salt) || 0;
    criteria.push({ key: 'salt', label: `Salt (${fmtSalt(protocol.salt.mg)})`, pass: salt >= protocol.salt.mg });
  }

  // Each required medication/activity is its own criterion (own checkmark).
  if (protocol.meds.enabled) {
    const meds = (d && d.meds) || [];
    protocol.meds.types.forEach((t) => {
      const label = typeLabel(MED_TYPES, t, custom?.meds);
      criteria.push({ key: `meds:${t}`, label, pass: meds.some((m) => m.type === t) });
    });
  }

  if (protocol.activities.enabled) {
    const acts = (d && d.activities) || [];
    protocol.activities.types.forEach((t) => {
      const label = typeLabel(ACTIVITY_TYPES, t, custom?.activities);
      criteria.push({ key: `activities:${t}`, label, pass: acts.some((a) => a.type === t) });
    });
  }

  if (protocol.sleep.enabled) {
    const hrs = sleepHours(days, dk);
    const sleepLogged = hrs != null;
    criteria.push({ key: 'sleep', label: `Sleep ${protocol.sleep.hours}h or more`, pass: sleepLogged && hrs! >= protocol.sleep.hours, hard: true, broken: sleepLogged && hrs! < protocol.sleep.hours });
  }

  return criteria;
}

/** A day's clean-day verdict. Given a timeline, the day is judged by the
 *  protocol in effect for it (`protocolOn`); given a plain protocol, by that. */
export function dayCleanliness(days: DaysMap, dk: string, protocol: ProtocolSource = DEFAULT_PROTOCOL, custom?: CustomTypes, today?: string): Cleanliness | null {
  if (!days[dk]) return null;
  const judge = (p: Protocol): Cleanliness => {
    const criteria = protocolCriteria(days, dk, p, custom);
    return { clean: criteria.length > 0 && criteria.filter((c) => !c.pending).every((c) => c.pass), criteria };
  };
  const t = today ?? todayKey();
  if (!isProtocolTimeline(protocol) || dk >= t) return judge(protocolOn(protocol, dk, t));
  // A past day on a timeline: clean under ANY protocol in effect from then on.
  // Criteria shown are the passing protocol's, else the one it was lived under.
  const candidates = candidatesFor(protocol.history, protocol.current, dk);
  const first = judge(candidates[0]);
  if (first.clean) return first;
  for (let k = 1; k < candidates.length; k++) {
    const c = judge(candidates[k]);
    if (c.clean) return c;
  }
  return first;
}

export const streakTier = (n: number) =>
  n <= 0 ? { tier: 'Start fresh', msg: 'Today is day 1. Start fresh.' }
  : n <= 3 ? { tier: 'Building', msg: 'Building momentum.' }
  : n <= 7 ? { tier: 'Established', msg: 'Strong week forming.' }
  : n <= 14 ? { tier: 'Excellent', msg: 'Exceptional consistency.' }
  : n <= 30 ? { tier: 'Outstanding', msg: 'Major recovery period.' }
  : { tier: 'Elite', msg: 'Sustained protocol mastery.' };

export interface StreakInfo {
  current: number; longest: number; rate: number | null;
  today: Cleanliness | null; isToday: boolean;
}

export function streakInfo(days: DaysMap, dk: string, protocol: ProtocolSource = DEFAULT_PROTOCOL, custom?: CustomTypes): StreakInfo {
  const today = todayKey();
  const cur = dayCleanliness(days, dk, protocol, custom, today);
  const cursor = dateFromKey(dk);
  if (dk === today && (!cur || !cur.clean)) cursor.setDate(cursor.getDate() - 1);
  let current = 0;
  for (;;) {
    const c = dayCleanliness(days, keyOf(cursor), protocol, custom, today);
    if (!c || !c.clean) break;
    current++;
    cursor.setDate(cursor.getDate() - 1);
  }
  const keys = Object.keys(days).filter((k) => k <= dk).sort();
  let longest = current, run = 0;
  if (keys.length) {
    const end = dateFromKey(dk);
    for (let cd = dateFromKey(keys[0]); cd <= end; cd.setDate(cd.getDate() + 1)) {
      const c = dayCleanliness(days, keyOf(cd), protocol, custom, today);
      if (c && c.clean) { run++; if (run > longest) longest = run; }
      else run = 0;
    }
  }
  let cleanN = 0, total = 0;
  const e = dateFromKey(dk);
  for (let i = 0; i < 30; i++) {
    const c = dayCleanliness(days, keyOf(new Date(e.getFullYear(), e.getMonth(), e.getDate() - i)), protocol, custom, today);
    if (c) { total++; if (c.clean) cleanN++; }
  }
  return { current, longest, rate: total ? Math.round((cleanN / total) * 100) : null, today: cur, isToday: dk === today };
}

/**
 * Chronological history for one metric across all days (last `limit`):
 * returns [{ v, date }] oldest -> newest.
 *
 * `upto` is a reading id: history stops at that reading (inclusive), so a
 * summary opened on an older reading charts what was known *then* rather than
 * trailing off into readings taken after it. An id that isn't in `days` (an
 * unsaved live preview) leaves the full history intact.
 *
 * It deliberately does NOT aggregate the way `scoreSet` now does: this is the
 * chart behind a metric, so every reading is a point on it. Combining them here
 * would hide the very variation the sparkline exists to show.
 *
 * `kind` picks the day array to walk. Activities carry metrics of their own
 * (HR @60s rest on a run), and the workout report charts them the same way a
 * reading's summary charts its own; the trusted-HRV filter is a readings rule
 * and does not apply there.
 */
export function metricHistory(
  days: DaysMap, type: string, extractor: (r: Entry) => number | null, limit = 15, upto?: string | null,
  kind: 'readings' | 'activities' = 'readings',
): { v: number; date: string }[] {
  const out: { v: number; date: string }[] = [];
  let cut = -1;
  Object.keys(days).sort().forEach((dk) => {
    const src = (kind === 'activities' ? days[dk].activities : days[dk].readings) || [];
    const list = src.filter((r) => r.type === type && (kind === 'activities' || isTrustedReading(r)));
    list.sort((a, b) => ((a.time as string) || '').localeCompare((b.time as string) || ''));
    list.forEach((r) => {
      const v = extractor(r);
      if (v != null && !isNaN(v)) {
        out.push({ v, date: dk });
        if (upto && String(r.id) === upto) cut = out.length;
      }
    });
  });
  return (cut >= 0 ? out.slice(0, cut) : out).slice(-limit);
}

export const numEx = (key: string) => (rr: Entry): number | null => {
  const v = parseFloat(rr[key] as string);
  return isNaN(v) ? null : v;
};
