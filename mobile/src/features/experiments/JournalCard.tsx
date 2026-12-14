/**
 * The Journal's Experiments card: one row per experiment, two lines each (the
 * name as typed, then where it stands), and a check on the right for "it
 * happened today".
 *
 * A check is just a check. Tapping it again undoes it; nothing counts streaks,
 * nothing celebrates. On a past day the filled check turns caution gold and the
 * row says which day it was added for: the date header is long gone by the time
 * somebody is ticking rows, and a back-dated write must never look like
 * logging right now (the `DaySaveButton` rule).
 *
 * Shown only while an experiment exists. Until then, today's Journal ends with
 * a quiet "Start an experiment" button (`StartExperimentLink`), which is the
 * only way to begin the first one.
 *
 * The card also SETTLES experiments: the Journal is mounted under every tab, so
 * this is the one place guaranteed to run on every journal change. It runs
 * deferred and debounced, and the settle itself never throws.
 */
import React, { useEffect, useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useSheets } from '../../components/Sheet';
import { Icon } from '../../components/Icon';
import { AddDashButton, Card, HelpDot } from '../../components/ui';
import { CAUTION_GOLD, CAUTION_INK, radius, space, type as T, usePalette } from '../../theme';
import { fmtShort, isPastDay, todayKey } from '../../lib/dates';
import { runAfterInteractions } from '../../lib/defer';
import { INSIGHTS_HELP } from '../../lib/insights';
import { activeExperiments, dayState, journalStatus, keysBetween } from '../../lib/experiments';
import type { AppState, Experiment } from '../../lib/types';
import { useStateWhen, useStore } from '../../store/store';
import { pingFeature } from '../../store/ping';
import { canCheck, settleExperiments, toggleCheck } from '../../store/experiments';
import { StartExperimentSheet } from './Start';
import { PastExperimentsSheet } from './Past';
import { openExperiment } from './open';

const CHECK = 42;
const SETTLE_DEBOUNCE_MS = 1500;

/** Progress up to today, cheap: day states only, no scoring. */
function progressOf(days: AppState['days'], e: Experiment) {
  let exposed = 0, without = 0;
  for (const k of keysBetween(e.startDk, todayKey())) {
    const s = dayState(days[k], e.id);
    if (s === 'on') exposed++; else if (s === 'off') without++;
  }
  return { exposed, without };
}

function CheckButton({ on, past, onPress, label }: { on: boolean; past: boolean; onPress: () => void; label: string }) {
  const p = usePalette();
  const fill = on ? (past ? CAUTION_GOLD : p.text) : 'transparent';
  return (
    <Pressable
      onPress={onPress}
      hitSlop={6}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: on }}
      accessibilityLabel={label}
      style={({ pressed }) => [{
        width: CHECK, height: CHECK, borderRadius: CHECK / 2, alignItems: 'center', justifyContent: 'center',
        backgroundColor: fill,
        borderWidth: on ? 0 : 1.5, borderStyle: on ? 'solid' : 'dashed', borderColor: p.textDim,
      }, pressed && { opacity: 0.6 }]}
    >
      {on ? <Icon name="check" size={20} color={past ? CAUTION_INK : p.bg} strokeWidth={2.8} /> : null}
    </Pressable>
  );
}

function ResultPill({ onPress }: { onPress: () => void }) {
  const p = usePalette();
  return (
    <Pressable onPress={onPress} hitSlop={6} accessibilityRole="button"
      style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', gap: 3, paddingLeft: 9, paddingRight: 6, paddingVertical: 3, borderRadius: 999, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.border }, pressed && { opacity: 0.6 }]}>
      <Text style={{ color: p.text, fontSize: 12, fontWeight: '700' }}>Result ready</Text>
      <Icon name="chevronRight" size={13} color={p.textDim} />
    </Pressable>
  );
}

export function ExperimentsSection({ dk }: { dk: string }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  const state = useStateWhen((s) => [s.experiments, s.days]);
  const all = state.experiments;
  const list = useMemo(() => activeExperiments(all), [all]);
  const hasPast = useMemo(() => Object.values(all || {}).some((e) => e.status === 'ended'), [all]);
  const isToday = dk === todayKey();
  const past = isPastDay(dk);

  // Settle on any journal change, from today's card only (one instance).
  useEffect(() => {
    if (!isToday || !list.some((e) => e.status === 'running')) return;
    let task: { cancel: () => void } | null = null;
    const t = setTimeout(() => { task = runAfterInteractions(settleExperiments); }, SETTLE_DEBOUNCE_MS);
    return () => { clearTimeout(t); task?.cancel(); };
  }, [isToday, list, state.days]);

  if (!list.length && !hasPast) return null;

  return (
    <Card>
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.lg, paddingVertical: space.md }}>
        <Text style={[T.section, { color: p.textDim }]}>Experiments</Text>
        <HelpDot title="Experiments" text={INSIGHTS_HELP.experiments} />
      </View>
      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
        {list.map((e, i) => {
          const concluded = e.status === 'concluded';
          const checkable = canCheck(e, dk);
          const on = !!state.days[dk]?.experiments?.[e.id];
          const prog = concluded ? { exposed: 0, without: 0 } : progressOf(state.days, e);
          const status = journalStatus({ concluded, exposed: prog.exposed, without: prog.without, backdated: past && on ? fmtShort(dk) : null });
          const open = () => openExperiment(openSheet, e.id, 'journal');
          return (
            <View key={e.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11, borderTopWidth: i ? 1 : 0, borderTopColor: p.border }}>
              <Pressable onPress={open} accessibilityRole="button" style={({ pressed }) => [{ flex: 1, minWidth: 0 }, pressed && { opacity: 0.6 }]}>
                <Text numberOfLines={2} style={{ color: p.text, fontSize: 15.5, fontWeight: '600' }}>{e.name}</Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginTop: 3 }}>
                  <Text style={{ color: past && on ? CAUTION_GOLD : p.textDim, fontSize: 13 }}>{status}</Text>
                  {concluded ? <ResultPill onPress={open} /> : null}
                </View>
              </Pressable>
              {checkable ? (
                <CheckButton
                  on={on}
                  past={past}
                  label={`${e.name}, ${past ? fmtShort(dk) : 'today'}`}
                  onPress={() => toggleCheck(e.id, dk)}
                />
              ) : null}
            </View>
          );
        })}
        {isToday ? (
          <View style={{ marginTop: list.length ? 8 : 0 }}>
            <AddDashButton label="+ Add a new experiment" onPress={() => openSheet((c) => <StartExperimentSheet controls={c} />, { fitContent: true })} />
          </View>
        ) : null}
        {hasPast ? (
          <Pressable
            onPress={() => { pingFeature('experiment-past'); openSheet((c) => <PastExperimentsSheet controls={c} />); }}
            accessibilityRole="button"
            style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, paddingTop: 12, paddingBottom: 2, borderRadius: radius.control }, pressed && { opacity: 0.6 }]}
          >
            <Text style={{ color: p.textDim, fontSize: 14, fontWeight: '600' }}>Show past experiments</Text>
            <Icon name="chevronRight" size={14} color={p.textDim} />
          </Pressable>
        ) : null}
      </View>
    </Card>
  );
}

/**
 * The way into the FIRST experiment, at the foot of today's Journal, while
 * none exist. Quiet on purpose: a dashed button, not a card asking for
 * attention every morning.
 */
export function StartExperimentLink({ dk }: { dk: string }) {
  const { openSheet } = useSheets();
  const any = useStore(({ state }) => Object.keys(state.experiments || {}).length > 0);
  if (dk !== todayKey() || any) return null;
  return (
    <View style={{ marginBottom: 12 }}>
      <AddDashButton label="+ Start an experiment" onPress={() => openSheet((c) => <StartExperimentSheet controls={c} />, { fitContent: true })} />
    </View>
  );
}
