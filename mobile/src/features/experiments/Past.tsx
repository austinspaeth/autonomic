/**
 * "Show past experiments": everything ended, newest first. A row with a result
 * opens it (behind the same Pro gate as anywhere else); one ended before it
 * reached a result opens its evidence, which is free.
 */
import React from 'react';
import { Text, View } from 'react-native';
import { useSheets, type SheetControls } from '../../components/Sheet';
import { Icon } from '../../components/Icon';
import { usePalette } from '../../theme';
import { fmtShort } from '../../lib/dates';
import { GROUP_LABEL } from '../../lib/experiments';
import { useStateWhen } from '../../store/store';
import { CardRow } from '../insights/Card';
import { groupOf, toneColor } from './Detail';
import { openExperiment } from './open';

export function PastExperimentsSheet({ controls: _controls }: { controls: SheetControls }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  const state = useStateWhen((s) => [s.experiments]);
  const list = Object.values(state.experiments || {})
    .filter((e) => e.status === 'ended')
    .sort((a, b) => (b.endDk || '').localeCompare(a.endDk || '') || b.id.localeCompare(a.id));
  return (
    <View>
      <Text style={{ color: p.text, fontSize: 21, fontWeight: '800', letterSpacing: -0.2, paddingRight: 60, marginBottom: 6 }}>Past experiments</Text>
      {!list.length ? (
        <Text style={{ color: p.textDim, fontSize: 14, marginTop: 8 }}>Nothing here yet.</Text>
      ) : list.map((e) => {
        const g = groupOf(e);
        const sub = `${e.result ? GROUP_LABEL[g] : 'Ended before a result'} · ${fmtShort(e.startDk)} to ${fmtShort(e.endDk || e.startDk)}`;
        return (
          <CardRow key={e.id} bg={p.surface2} onPress={() => openExperiment(openSheet, e.id, 'past')}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: toneColor(g, p.textDim) }} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={2} style={{ color: p.text, fontSize: 14.5, fontWeight: '700' }}>{e.name}</Text>
              <Text numberOfLines={1} style={{ color: p.textDim, fontSize: 12.5, marginTop: 2 }}>{sub}</Text>
            </View>
            <Icon name="chevronRight" size={16} color={p.textDim} />
          </CardRow>
        );
      })}
    </View>
  );
}
