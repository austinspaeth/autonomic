/**
 * A strap stand test's blood pressure, as three slots side by side: lying
 * down, then 5 and 10 minutes standing. One component for the live test (which
 * fills the slots as readings are entered) and the results summary, so the
 * tally reads the same during the test and after it. A slot with no reading
 * (not reached yet, skipped, or missed) is a dash.
 */
import React from 'react';
import { Text, View } from 'react-native';
import { fonts, radius, usePalette } from '../theme';

export interface BpSlot { label: string; sys?: number; dia?: number }

export function BpTally({ slots, title }: { slots: BpSlot[]; title?: string }) {
  const p = usePalette();
  return (
    <View style={{ backgroundColor: p.sunk, borderWidth: 1, borderColor: p.border, borderRadius: radius.card, borderCurve: 'continuous', paddingVertical: 12, paddingHorizontal: 8 }}>
      {title ? (
        <Text style={{ color: p.textDim, fontSize: 11, fontWeight: '700', letterSpacing: 0.5, textTransform: 'uppercase', textAlign: 'center', marginBottom: 8 }}>{title}</Text>
      ) : null}
      <View style={{ flexDirection: 'row' }}>
        {slots.map((c, k) => {
          const has = c.sys != null && c.dia != null;
          return (
            <View key={c.label} style={{ flex: 1, alignItems: 'center', borderLeftWidth: k ? 1 : 0, borderLeftColor: p.border }}>
              <Text style={{ color: has ? p.text : p.textFaint, fontSize: 20, fontFamily: fonts.numHeavy, fontVariant: ['tabular-nums'] }}>
                {has ? `${c.sys}/${c.dia}` : '—'}
              </Text>
              <Text style={{ color: p.textDim, fontSize: 11, marginTop: 2 }}>{c.label}</Text>
            </View>
          );
        })}
      </View>
    </View>
  );
}
