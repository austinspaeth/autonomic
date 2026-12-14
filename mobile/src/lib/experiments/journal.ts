/**
 * The journal, read into the columns ./engine tests.
 *
 * Each outcome goes through the app's OWN reader, never a second extraction:
 *   · Morning RMSSD: `firstBaselineRmssd`, the first trusted baseline of the
 *     day, which is the reading the day score's Baseline HRV input is built
 *     from (not the trends registry, which averages baseline and training).
 *   · Sleep: `sleepGradeParts` hours, in minutes.
 *   · Day score: `dayScore`.
 *   · Symptoms: the day's symptom entries. A day with none is a 0 only when it
 *     is an engaged day; otherwise unknown, never 0.
 *
 * Pure: no store, no MMKV, no React.
 */
import { addDays } from '../dates';
import { isEngagedDay } from '../engaged';
import { firstBaselineRmssd } from '../scoring/baseline';
import { sleepGradeParts } from '../scoring/day';
import { dayScore } from '../trends/metrics';
import type { ScoreContext } from '../scoring';
import type { DayRecord, Experiment, ExperimentDayState, ExperimentResult } from '../types';
import type { RunInput } from './engine';

type DaysMap = Record<string, DayRecord>;

export function dayState(d: DayRecord | undefined, id: string): ExperimentDayState {
  if (d?.experiments?.[id]) return 'on';
  return isEngagedDay(d) ? 'off' : null;
}

/** Inclusive day keys from a to b (empty when b < a). */
export function keysBetween(a: string, b: string): string[] {
  const out: string[] = [];
  for (let k = a; k <= b && out.length < 2000; k = addDays(k, 1)) out.push(k);
  return out;
}

export function symptomCount(d: DayRecord | undefined): number | null {
  const n = (d?.symptoms || []).length;
  if (n) return n;
  return isEngagedDay(d) ? 0 : null;
}

export function runInput(days: DaysMap, id: string, startDk: string, endDk: string, ctx: ScoreContext): RunInput {
  const keys = keysBetween(startDk, endDk);
  const states = keys.map((k) => dayState(days[k], id));
  const rmssd = keys.map((k) => firstBaselineRmssd(days[k]));
  const sleep = keys.map((k) => {
    const h = sleepGradeParts(days, k, ctx)?.hours;
    return h == null ? null : Math.round(h * 60);
  });
  const score = keys.map((k) => (days[k] ? dayScore(days[k], k, days, ctx) : null));
  const symptoms = keys.map((k) => symptomCount(days[k]));
  return { keys, states, outcomes: { rmssd, sleep, score, symptoms } };
}

/* ---------- the context note ---------- */

/** Share of exposure days another item must sit on to be mentioned. */
export const CONTEXT_MIN_SHARE = 2 / 3;
/** ...and it must be at most this fraction as common on without-days, or it is
 *  simply something logged every day (water, a daily pill) and says nothing. */
export const CONTEXT_MAX_OFF_RATIO = 0.5;

export type LabelOf = (kind: 'meds' | 'activities' | 'symptoms', type: string) => string | null;

/**
 * Another logged item that sat on a clear majority of the exposure days and
 * far less often on the without days. Its label comes from the app's own
 * catalog (`labelOf`, typesFor at the call site), never from the experiment's
 * name. Null when nothing qualifies.
 */
export function contextNote(days: DaysMap, keys: string[], states: ExperimentDayState[], labelOf: LabelOf): ExperimentResult['context'] | undefined {
  const onKeys = keys.filter((_, i) => states[i] === 'on');
  const offKeys = keys.filter((_, i) => states[i] === 'off');
  if (onKeys.length < 3) return undefined;
  const tally = (ks: string[]) => {
    const m = new Map<string, number>();
    for (const k of ks) {
      const d = days[k];
      const seen = new Set<string>();
      for (const kind of ['meds', 'activities', 'symptoms'] as const) {
        for (const e of d?.[kind] || []) seen.add(`${kind}:${e.type}`);
      }
      seen.forEach((s) => m.set(s, (m.get(s) || 0) + 1));
    }
    return m;
  };
  const on = tally(onKeys);
  const off = tally(offKeys);
  let best: { key: string; n: number } | null = null;
  on.forEach((n, key) => {
    if (n < Math.ceil(CONTEXT_MIN_SHARE * onKeys.length)) return;
    const onShare = n / onKeys.length;
    const offShare = offKeys.length ? (off.get(key) || 0) / offKeys.length : 0;
    if (offShare > CONTEXT_MAX_OFF_RATIO * onShare) return;
    if (!best || n > best.n || (n === best.n && key < best.key)) best = { key, n };
  });
  if (!best) return undefined;
  const { key, n } = best as { key: string; n: number };
  const [kind, type] = key.split(/:(.*)/s) as ['meds' | 'activities' | 'symptoms', string];
  const label = labelOf(kind, type);
  if (!label) return undefined;
  return { label, count: n, total: onKeys.length, med: kind === 'meds' };
}

/* ---------- small readers the UI shares ---------- */

export const runningCount = (exps: Record<string, Experiment> | undefined): number =>
  Object.values(exps || {}).filter((e) => e.status === 'running').length;

/** Experiments shown on the Journal: running and concluded-not-yet-ended,
 *  oldest first so a row never jumps when another is added. */
export const activeExperiments = (exps: Record<string, Experiment> | undefined): Experiment[] =>
  Object.values(exps || {}).filter((e) => e.status !== 'ended').sort((a, b) => a.startDk.localeCompare(b.startDk) || a.id.localeCompare(b.id));

/**
 * Which experiments a Journal day lists, in order.
 *
 * Never on a day before the current run began: the row would be a box with
 * nothing to check. A finished one stays (with "Result ready") until its
 * result is opened, and stays on THAT day, but is gone from every day after:
 * its question is answered, and it lives on in Insights. Ended ones never
 * show.
 */
export function journalExperiments(exps: Record<string, Experiment> | undefined, dk: string): Experiment[] {
  return activeExperiments(exps).filter((e) => {
    if (dk < e.startDk) return false;
    if (e.status === 'concluded' && e.resultSeenDk && dk > e.resultSeenDk) return false;
    return true;
  });
}

/** Every run with a result, newest run last, for Insights and the past list. */
export function resultsOf(e: Experiment): ExperimentResult[] {
  const out = (e.runs || []).map((r) => r.result).filter((r): r is ExperimentResult => !!r);
  if (e.result) out.push(e.result);
  return out;
}
