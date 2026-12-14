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
import { AddDashButton, Card, Checkbox, Row, SectionHeader } from '../../components/ui';
import { CAUTION_GOLD, CAUTION_INK, GRADE_COLORS, space, usePalette } from '../../theme';
import { router } from 'expo-router';
import { requestInsightsCard } from '../../store/nav';
import { fmtShort, isPastDay, todayKey } from '../../lib/dates';
import { runAfterInteractions } from '../../lib/defer';
import { displayName, journalExperiments, journalStatus, keysBetween } from '../../lib/experiments';
import type { AppState, Experiment } from '../../lib/types';
import { useStateWhen } from '../../store/store';
import { pingFeature } from '../../store/ping';
import { canCheck, settleExperiments, toggleCheck } from '../../store/experiments';
import { StartExperimentSheet } from './Start';
import { insightsExperiments } from './InsightsCard';
import { openExperiment } from './open';

const SETTLE_DEBOUNCE_MS = 1500;
/** The ask tag: the palette's violet, its "noticed, not graded" colour (the
 *  Insights unseen dot, the Beta pill), so it can never read as a grade. */
const TAG = GRADE_COLORS.warning;
const TAG_INK = '#1e1235';
/** The `Checkbox`'s own size (components/ui). */
const CHECK_H = 24;

/** Progress up to today, cheap: day states only, no scoring. */
/** Has this experiment EVER been checked off, in any run? Read from the
 *  journal rather than a flag, so it cannot disagree with what is logged. */
function everChecked(days: AppState['days'], e: Experiment): boolean {
  const from = e.runs?.[0]?.startDk || e.startDk;
  return keysBetween(from, todayKey()).some((k) => !!days[k]?.experiments?.[e.id]);
}

/**
 * "Did this occur today?" in a small tag whose tail points at the checkbox,
 * until the experiment's first check ever. It teaches the one gesture the
 * card has; once the box has been ticked it has done its job and never
 * returns, so a reader who skips a day is not asked twice.
 */
function AskTag({ past }: { past: boolean }) {
  return (
    // Floats LEFT of the checkbox and takes no layout space at all: it can
    // neither make the row taller nor push the name onto a second line. On a
    // long name it sits over the end of it, which is the cost of that rule.
    <View pointerEvents="none" style={{ position: 'absolute', right: CHECK_H + 6, top: 0, height: CHECK_H, flexDirection: 'row', alignItems: 'center' }}>
      <View style={{ backgroundColor: TAG, borderRadius: 7, paddingHorizontal: 8, height: 22, justifyContent: 'center' }}>
        <Text numberOfLines={1} style={{ color: TAG_INK, fontSize: 12, lineHeight: 15, fontWeight: '700', includeFontPadding: false }}>{past ? 'Occurred that day?' : 'Occurred today?'}</Text>
      </View>
      {/* The tail: a true triangle (a zero-size box whose left border is the
          only coloured side), long and pointed at the checkbox. */}
      <View style={{
        width: 0, height: 0, marginLeft: -1,
        borderTopWidth: 6, borderBottomWidth: 6, borderLeftWidth: 11,
        borderTopColor: 'transparent', borderBottomColor: 'transparent', borderLeftColor: TAG,
      }} />
    </View>
  );
}

function CheckButton({ on, past, onPress, label }: { on: boolean; past: boolean; onPress: () => void; label: string }) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={12}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: on }}
      accessibilityLabel={label}
      style={({ pressed }) => pressed && { opacity: 0.6 }}
    >
      <Checkbox on={on} tint={past ? CAUTION_GOLD : undefined} ink={past ? CAUTION_INK : undefined} />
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
  // Only from the day each was added, and a finished one only until its
  // result has been opened (lib/experiments `journalExperiments`).
  const list = useMemo(() => journalExperiments(all, dk), [all, dk]);
  const hasInsights = useMemo(() => insightsExperiments(all).length > 0, [all]);
  const isToday = dk === todayKey();
  const past = isPastDay(dk);

  // Settle on any journal change, from today's card only (one instance).
  useEffect(() => {
    if (!isToday || !list.some((e) => e.status === 'running')) return;
    let task: { cancel: () => void } | null = null;
    const t = setTimeout(() => { task = runAfterInteractions(settleExperiments); }, SETTLE_DEBOUNCE_MS);
    return () => { clearTimeout(t); task?.cancel(); };
  }, [isToday, list, state.days]);

  // The ask tag goes on the FIRST row that still needs it and no other: one
  // is enough to teach the gesture.
  const askId = list.find((x) => x.status !== 'concluded' && canCheck(x, dk) && !state.days[dk]?.experiments?.[x.id] && !everChecked(state.days, x))?.id;

  return (
    <Card>
      <SectionHeader title="Experiments" />
      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
        {/* The ask tag, on the FIRST row that still needs it and no other:
            one is enough to teach the gesture. */}
        {list.map((e, i) => {
          const concluded = e.status === 'concluded';
          const checkable = canCheck(e, dk);
          const on = !!state.days[dk]?.experiments?.[e.id];
          const status = journalStatus({ concluded, exposed: 0, without: 0, backdated: past && on ? fmtShort(dk) : null });
          const ask = askId === e.id;
          return (
            <Row
              key={e.id}
              title={displayName(e.name)}
              sub={status}
              noDivider={i === 0}
              onPress={() => openExperiment(openSheet, e.id, 'journal')}
              right={concluded ? <ResultPill onPress={() => openExperiment(openSheet, e.id, 'journal')} /> : checkable ? (
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  {ask ? <AskTag past={past} /> : null}
                  <CheckButton
                    on={on}
                    past={past}
                    label={`${displayName(e.name)}, ${past ? fmtShort(dk) : 'today'}`}
                    onPress={() => toggleCheck(e.id, dk)}
                  />
                </View>
              ) : undefined}
            />
          );
        })}
        <View style={{ marginTop: 6 }}>
          <AddDashButton label="+ Add experiment" onPress={() => openSheet((c) => <StartExperimentSheet controls={c} />, { fitContent: true })} />
        </View>
      </View>
      {/* To the Insights tab, scrolled to its Experiments card, where every
          result (current and past) is grouped by what it found. A plain row
          under the card's contents, no outline: it navigates, it adds nothing. */}
      {hasInsights ? (
        <Pressable
          onPress={() => { pingFeature('experiment-past'); requestInsightsCard('experiments'); router.navigate('/insights'); }}
          accessibilityRole="button"
          style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: space.lg, paddingTop: 4, paddingBottom: 16 }, pressed && { opacity: 0.6 }]}
        >
          <Text style={{ color: p.textDim, fontSize: 15, fontWeight: '600' }}>Show past experiments</Text>
          <Icon name="chevronRight" size={16} color={p.textDim} />
        </Pressable>
      ) : null}
    </Card>
  );
}
