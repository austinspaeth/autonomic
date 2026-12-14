/**
 * The one way an experiment is opened, so the Pro gate and the header pill are
 * decided in one place for the Journal, the Insights card and the past list.
 *
 * Capture is free on every tier; READING A RESULT is Pro. A free install that
 * taps a finished experiment gets the lock card (the PotsLock pattern: a
 * `fitContent` card that rises from the bottom, never a blurred verdict),
 * because the shape behind a blur would be one sentence the user cannot read.
 * A run still collecting has no result to lock and opens for everyone. The
 * verdict is computed either way, so an upgrade shows it at once.
 */
import React, { useEffect } from 'react';
import { Text, View } from 'react-native';
import type { SheetControls, SheetOptions } from '../../components/Sheet';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { usePalette } from '../../theme';
import { getTier, useTier } from '../../store/tier';
import { getState } from '../../store/store';
import { displayName } from '../../lib/experiments';
import { monthlySku, yearlySku, useConfirmedPrices } from '../../store/iap';
import { usePaywall } from '../Paywall';
import { DeleteExperimentSheet, ExperimentSheet, RenameSheet, type OpenedFrom } from './Detail';

type OpenSheet = (builder: (c: SheetControls) => React.ReactNode, opts?: SheetOptions) => void;

export function isExperimentLocked(id: string): boolean {
  const e = getState().experiments?.[id];
  return !!e?.result && getTier() === 'free';
}

export function openExperiment(openSheet: OpenSheet, id: string, from: OpenedFrom): void {
  if (isExperimentLocked(id)) {
    openSheet((c) => <ExperimentLockedCard id={id} controls={c} from={from} openSheet={openSheet} />, { fitContent: true });
    return;
  }
  openSheet((c) => <ExperimentSheet id={id} from={from} controls={c} />, {
    action: { icon: 'edit', onPress: () => openSheet((c2) => <RenameSheet id={id} controls={c2} />, { fitContent: true }) },
    destructive: { onPress: () => openSheet((c2) => <DeleteExperimentSheet id={id} controls={c2} />, { fitContent: true }) },
  });
}

function ExperimentLockedCard({ id, controls, from, openSheet }: { id: string; controls: SheetControls; from: OpenedFrom; openSheet: OpenSheet }) {
  const p = usePalette();
  // Only prices the store has CONFIRMED, and none at all with no store to sell
  // through (the button still raises the paywall, which then routes to the web
  // upgrade). A fallback price could be one nobody can buy at.
  const prices = useConfirmedPrices([monthlySku(), yearlySku()]);
  const tier = useTier();
  const openPaywall = usePaywall('experiments');
  const name = displayName(getState().experiments?.[id]?.name || '');
  // Bought it from here: swap this card for the result it was standing in for.
  const ref = React.useRef({ controls, openSheet, id, from });
  useEffect(() => {
    if (tier === 'free') return;
    const r = ref.current;
    r.controls.close();
    openExperiment(r.openSheet, r.id, r.from);
  }, [tier]);
  const [mPrice, yPrice] = prices ?? ['', ''];
  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <Icon name="lock" size={13} color={p.textDim} strokeWidth={2.4} />
        <Text style={{ color: p.textDim, fontSize: 11, fontWeight: '700', letterSpacing: 1.3, textTransform: 'uppercase' }}>Autonomic Pro</Text>
      </View>
      <Text style={{ color: p.text, fontSize: 21, fontWeight: '800', letterSpacing: -0.2, paddingRight: 100 }}>Experiment results are locked</Text>
      {name ? <Text numberOfLines={2} style={{ color: p.textDim, fontSize: 14, marginTop: 4 }}>{name}</Text> : null}
      <Text style={{ color: p.textDim, fontSize: 14.5, lineHeight: 21, marginTop: 14, marginBottom: 18 }}>
        Starting experiments and checking them off stays free, and every day you logged is kept. Pro opens the result: whether it tends to help or hurt, after how long, and the days behind it.
      </Text>
      <View style={{ flexDirection: 'row' }}>
        <Button title="Upgrade to Pro" variant="primary" onPress={openPaywall} />
      </View>
      {!prices ? null : (
        <Text style={{ color: p.textDim, fontSize: 12, textAlign: 'center', marginTop: 12 }}>{`${mPrice}/mo · ${yPrice}/yr · cancel anytime`}</Text>
      )}
    </View>
  );
}
