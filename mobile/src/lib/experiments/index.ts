/**
 * Experiments: one thing the user named, checked off on the days it happens,
 * and what the log shows about it. ./engine is the statistics, ./journal the
 * reading of the journal, ./copy every sentence. This file is the one step the
 * store runs: decide which running experiments have concluded.
 *
 * Pure: no store, no MMKV, no React.
 */
import { addDays } from '../dates';
import type { ScoreContext } from '../scoring';
import type { DayRecord, Experiment, ExperimentResult } from '../types';
import { concludeRun, counts, type RunProgress } from './engine';
import { contextNote, runInput, type LabelOf } from './journal';

export * from './engine';
export * from './journal';
export * from './copy';

/**
 * The run as it stands: the frozen result for a concluded run, else the
 * conclusion the looks reach by `today - 1` (today is a day in progress), and
 * the progress counts up to TODAY (a check made this morning shows at once).
 */
export function evaluateExperiment(
  days: Record<string, DayRecord>, e: Experiment, today: string, ctx: ScoreContext, labelOf: LabelOf,
): { result: ExperimentResult | null; progress: RunProgress } {
  if (e.status !== 'running') {
    const r = e.result || null;
    return { result: r, progress: r ? { exposed: r.exposed, without: r.without, unknown: r.unknown, days: r.days } : { exposed: 0, without: 0, unknown: 0, days: 0 } };
  }
  const last = addDays(today, -1);
  const input = runInput(days, e.id, e.startDk, today, ctx);
  const progress = counts(input.states);
  if (last < e.startDk) return { result: null, progress };
  const done = concludeRun(input, input.keys.indexOf(last));
  if (!done.result) return { result: null, progress };
  const at = input.keys.indexOf(done.result.at);
  const context = contextNote(days, input.keys.slice(0, at + 1), input.states.slice(0, at + 1), labelOf);
  return { result: { ...done.result, ...(context ? { context } : {}) }, progress };
}
