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
 * It sits directly below Triggers and is built from the same parts as that
 * section (`Card`, `SectionHeader`, `Row`, `AddDashButton`), so it reads as one
 * more thing logged on the day. Always present, like every other section: an
 * empty card is just its "+ Add experiment" button.
 *
 * The card also SETTLES experiments: the Journal is mounted under every tab, so
 * this is the one place guaranteed to run on every journal change. It runs
 * deferred and debounced, and the settle itself never throws.
 */
import React, { useEffect, useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useSheets } from '../../components/Sheet';
import { Icon } from '../../components/Icon';
import { AddDashButton, Card, HelpDot, Row, SectionHeader } from '../../components/ui';
import { CAUTION_GOLD, CAUTION_INK, usePalette } from '../../theme';
import { fmtShort, isPastDay, todayKey } from '../../lib/dates';
import { runAfterInteractions } from '../../lib/defer';
import { INSIGHTS_HELP } from '../../lib/insights';
import { activeExperiments, dayState, journalStatus, keysBetween } from '../../lib/experiments';
import type { AppState, Experiment } from '../../lib/types';
import { useStateWhen } from '../../store/store';
import { pingFeature } from '../../store/ping';
import { canCheck, settleExperiments, toggleCheck } from '../../store/experiments';
import { StartExperimentSheet } from './Start';
import { PastExperimentsSheet } from './Past';
import { openExperiment } from './open';

const CHECK = 36;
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

  return (
    <Card>
      <SectionHeader title="Experiments" action={<HelpDot title="Experiments" text={INSIGHTS_HELP.experiments} />} />
      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
        {list.map((e, i) => {
          const concluded = e.status === 'concluded';
          const checkable = canCheck(e, dk);
          const on = !!state.days[dk]?.experiments?.[e.id];
          const prog = concluded ? { exposed: 0, without: 0 } : progressOf(state.days, e);
          const status = journalStatus({ concluded, exposed: prog.exposed, without: prog.without, backdated: past && on ? fmtShort(dk) : null });
          return (
            <Row
              key={e.id}
              icon="target"
              title={e.name}
              sub={status}
              noDivider={i === 0}
              onPress={() => openExperiment(openSheet, e.id, 'journal')}
              right={concluded ? <ResultPill onPress={() => openExperiment(openSheet, e.id, 'journal')} /> : checkable ? (
                <CheckButton
                  on={on}
                  past={past}
                  label={`${e.name}, ${past ? fmtShort(dk) : 'today'}`}
                  onPress={() => toggleCheck(e.id, dk)}
                />
              ) : undefined}
            />
          );
        })}
        <View style={{ marginTop: 6 }}>
          <AddDashButton label="+ Add experiment" onPress={() => openSheet((c) => <StartExperimentSheet controls={c} />, { fitContent: true })} />
        </View>
        {hasPast ? (
          <Pressable
            onPress={() => { pingFeature('experiment-past'); openSheet((c) => <PastExperimentsSheet controls={c} />); }}
            accessibilityRole="button"
            style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, paddingTop: 12, paddingBottom: 2 }, pressed && { opacity: 0.6 }]}
          >
            <Text style={{ color: p.textDim, fontSize: 14, fontWeight: '600' }}>Show past experiments</Text>
            <Icon name="chevronRight" size={14} color={p.textDim} />
          </Pressable>
        ) : null}
      </View>
    </Card>
  );
}
