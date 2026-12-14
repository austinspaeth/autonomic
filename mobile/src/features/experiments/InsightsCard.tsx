/**
 * The Insights tab's Experiments card, above Biggest change: every experiment
 * with something to say, grouped by what the log shows. Only non-empty groups
 * render, and the card is absent when there are none at all.
 *
 * It wears the Insights card grammar (`InsightCard` + `CardRow` bubbles) since
 * every row opens a sheet, and it reads the frozen results straight off the
 * journal rather than out of the Insights build: they are already computed,
 * and a result must read the same here as in the Journal.
 */
import React, { useMemo } from 'react';
import { Text, View, type LayoutChangeEvent } from 'react-native';
import { useSheets } from '../../components/Sheet';
import { Icon } from '../../components/Icon';
import { usePalette } from '../../theme';
import { delayLabel, displayName, GROUP_LABEL, GROUP_ORDER, type Group } from '../../lib/experiments';
import type { Experiment } from '../../lib/types';
import { useStateWhen } from '../../store/store';
import { CardRow, InsightCard } from '../insights/Card';
import { groupOf, toneColor } from './Detail';
import { EXPERIMENTS_DESC, EXPERIMENTS_TITLE } from './copy';
import { openExperiment } from './open';

/** Experiments that belong on the card: anything running, and anything ended
 *  that reached a result. One ended before a result has nothing to say here. */
export function insightsExperiments(map: Record<string, Experiment> | undefined): Experiment[] {
  return Object.values(map || {})
    .filter((e) => e.status !== 'ended' || !!e.result)
    .sort((a, b) => a.startDk.localeCompare(b.startDk) || a.id.localeCompare(b.id));
}

export function ExperimentsInsightsCard({ onLayout }: { onLayout?: (e: LayoutChangeEvent) => void }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  const state = useStateWhen((s) => [s.experiments]);
  const groups = useMemo(() => {
    const by: Record<Group, Experiment[]> = { positive: [], negative: [], none: [], collecting: [] };
    insightsExperiments(state.experiments).forEach((e) => by[groupOf(e)].push(e));
    return by;
  }, [state.experiments]);
  const any = GROUP_ORDER.some((g) => groups[g].length);
  if (!any) return null;
  let first = true;
  return (
    <InsightCard title={EXPERIMENTS_TITLE} help="experiments" desc={EXPERIMENTS_DESC} onLayout={onLayout}>
      {GROUP_ORDER.map((g) => {
        if (!groups[g].length) return null;
        const top = first ? 14 : 18;
        first = false;
        return (
          <View key={g}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: top }}>
              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: toneColor(g, p.textDim) }} />
              <Text style={{ color: p.textDim, fontSize: 12, fontWeight: '700', letterSpacing: 0.6, textTransform: 'uppercase' }}>{GROUP_LABEL[g]}</Text>
            </View>
            {groups[g].map((e) => (
              <CardRow key={e.id} onPress={() => openExperiment(openSheet, e.id, 'insights')}>
                <Text numberOfLines={1} style={{ flex: 1, color: p.text, fontSize: 14.5, fontWeight: '700' }}>{displayName(e.name)}</Text>
                <Text numberOfLines={1} style={{ color: p.textDim, fontSize: 12.5, fontWeight: '600' }}>
                  {e.result ? delayLabel(e.result.lag) : 'Collecting'}
                </Text>
                <Icon name="chevronRight" size={16} color={p.textDim} />
              </CardRow>
            ))}
          </View>
        );
      })}
    </InsightCard>
  );
}
