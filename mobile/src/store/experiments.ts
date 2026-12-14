/**
 * The Experiments shell: every write the feature makes, and the one step that
 * freezes a result.
 *
 * Writes follow the store's rules: the top-level map is REPLACED on every
 * edit (a memo keyed on `s.experiments` must see the change), and day checks
 * go through `mutate`, which marks the days touched so the O(history) memos
 * keyed on `days` rebuild. Deleting an experiment removes its checks from
 * every day; ending one keeps them (the run is history and its result is
 * still readable from the past list).
 *
 * Nothing here is gated: starting, checking, ending and the past list are
 * free on every tier. Only READING a result is Pro, and that gate lives where
 * the result is opened (features/experiments).
 */
import { ensureDay, getState, mutate } from './store';
import { pingFeature, pingLogged } from './ping';
import { addCustomType } from '../lib/typeCatalog';
import { todayKey, uid } from '../lib/dates';
import { profileCtx } from '../lib/scoring';
import { typesFor } from '../lib/typeResolve';
import { displayName, evaluateExperiment, MAX_RUNNING, runningCount, type LabelOf } from '../lib/experiments';
import { logError } from '../lib/diagnostics/errorLog';
import type { AppState, Experiment } from '../lib/types';

export const NAME_MAX = 60;

function put(s: AppState, e: Experiment) {
  s.experiments = { ...(s.experiments || {}), [e.id]: e };
}

/** Starts one, or answers why not. Never refuses silently: the caller shows
 *  the reason in the sheet. */
export function startExperiment(raw: string): { ok: true; id: string } | { ok: false; reason: 'empty' | 'full' } {
  const name = raw.trim().slice(0, NAME_MAX);
  if (!name) return { ok: false, reason: 'empty' };
  if (runningCount(getState().experiments) >= MAX_RUNNING) return { ok: false, reason: 'full' };
  const id = `x${uid()}`;
  mutate((s) => put(s, { id, name, startDk: todayKey(), status: 'running' }));
  pingFeature('experiment-start');
  return { ok: true, id };
}

/** Can this experiment be checked on `dk`? Only while it is collecting, and
 *  only inside its run (never before it started, never in the future). */
/** Stamp the day a finished result was first opened (see `resultSeenDk`).
 *  Once only: a later look must not bring the row back for another day. */
export function markResultSeen(id: string) {
  const e = getState().experiments?.[id];
  if (!e || e.status !== 'concluded' || !e.result || e.resultSeenDk) return;
  mutate((s) => put(s, { ...e, resultSeenDk: todayKey() }));
}

export function canCheck(e: Experiment, dk: string): boolean {
  return e.status === 'running' && dk >= e.startDk && dk <= todayKey();
}

export function toggleCheck(id: string, dk: string) {
  const e = getState().experiments?.[id];
  if (!e || !canCheck(e, dk)) return;
  let added = false;
  mutate(() => {
    const day = ensureDay(dk);
    const cur = { ...(day.experiments || {}) };
    if (cur[id]) delete cur[id];
    else { cur[id] = true; added = true; }
    if (Object.keys(cur).length) day.experiments = cur;
    else delete day.experiments;
  });
  if (added) pingLogged('experiment');
}

export function renameExperiment(id: string, raw: string): boolean {
  const name = raw.trim().slice(0, NAME_MAX);
  const e = getState().experiments?.[id];
  if (!e || !name) return false;
  mutate((s) => put(s, { ...e, name }));
  return true;
}

/** Remove it and every check it left on the journal. */
export function deleteExperiment(id: string) {
  mutate((s) => {
    const next = { ...(s.experiments || {}) };
    delete next[id];
    if (Object.keys(next).length) s.experiments = next; else delete s.experiments;
    for (const dk of Object.keys(s.days)) {
      const ex = s.days[dk].experiments;
      if (!ex || !ex[id]) continue;
      const rest = { ...ex };
      delete rest[id];
      if (Object.keys(rest).length) s.days[dk].experiments = rest; else delete s.days[dk].experiments;
    }
  });
}

/** Archive it under "Show past experiments". A running one stops collecting
 *  today; a concluded one keeps the day its result froze. */
export function endExperiment(id: string) {
  const e = getState().experiments?.[id];
  if (!e || e.status === 'ended') return;
  mutate((s) => put(s, { ...e, status: 'ended', endDk: e.endDk || todayKey() }));
  pingFeature('experiment-end');
}

/** A fresh run from today; the finished one is kept in `runs`. */
export function keepTesting(id: string): boolean {
  const e = getState().experiments?.[id];
  if (!e || e.status === 'running') return false;
  if (runningCount(getState().experiments) >= MAX_RUNNING) return false;
  const runs = [...(e.runs || []), { startDk: e.startDk, endDk: e.endDk || todayKey(), ...(e.result ? { result: e.result } : {}) }];
  mutate((s) => put(s, { id: e.id, name: e.name, startDk: todayKey(), status: 'running', runs }));
  pingFeature('experiment-keep');
  return true;
}

/** The app's own name for a logged item, for the context note. */
export function labelOfFor(state: AppState): LabelOf {
  return (kind, type) => typesFor(state, kind)[type]?.label || null;
}

/**
 * Freeze any running experiment whose looks have reached an answer. Pure
 * replay over the journal (lib/experiments), so running it on every journal
 * change asks the SAME looks again rather than adding new ones. Callers run it
 * deferred; it must not throw.
 */
export function settleExperiments(): void {
  try {
    const s = getState();
    const running = Object.values(s.experiments || {}).filter((e) => e.status === 'running');
    if (!running.length) return;
    const today = todayKey();
    const ctx = profileCtx(s.profile);
    const labelOf = labelOfFor(s);
    const done: Experiment[] = [];
    for (const e of running) {
      const { result } = evaluateExperiment(s.days, e, today, ctx, labelOf);
      if (result) done.push({ ...e, status: 'concluded', endDk: result.at, result });
    }
    if (!done.length) return;
    mutate((st) => { for (const e of done) if (st.experiments?.[e.id]?.status === 'running') put(st, e); });
  } catch (e) {
    logError('experiments.settle', e);
  }
}

/* ---------- a negative result, kept as a trigger ---------- */

/** Is there already a trigger with this experiment's name? Answered from the
 *  catalog itself (case-insensitive, the rule `addCustomType` refuses on), so
 *  a trigger the user created by hand earlier counts too and there is no flag
 *  to disagree with it. */
export function isTriggerNamed(state: AppState, name: string): boolean {
  const label = name.trim().toLowerCase();
  return !!label && Object.values(typesFor(state, 'triggers')).some((t) => t.label.toLowerCase() === label);
}

/**
 * Add a finished experiment's name to the user's triggers, so it is offered
 * in the trigger picker from then on. Offered only on a NEGATIVE result. A
 * custom trigger like any other: the user can delete it in the type manager.
 */
export function addExperimentAsTrigger(id: string): boolean {
  const e = getState().experiments?.[id];
  if (!e || e.result?.verdict !== 'negative') return false;
  if (isTriggerNamed(getState(), e.name)) return true;
  // Capitalised like every other trigger in the picker.
  const key = addCustomType('triggers', displayName(e.name));
  if (key) pingFeature('experiment-trigger');
  return !!key;
}
