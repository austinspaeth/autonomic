/**
 * The brand mark and the Settings cog that flank a tab's header control
 * (the Journal's date pill, Trend's range tabs). They moved up here from the
 * floating tab bar, and only for the bottom-bar layout: the folding iPhone's
 * rail and sidebar carry their own cog, so these render nothing there.
 */
import React from 'react';
import { Pressable } from 'react-native';
import { BrandMark, brandMarkWidth } from '../components/Icon';
import { ChristmasMark } from '../components/Christmas';
import { TurkeyMark } from '../components/TurkeyMark';
import { useToast } from '../components/Toast';
import { useSheets } from '../components/Sheet';
import { PUMPKIN } from '../lib/seasonal';
import { useChristmas, useHalloween, useThanksgiving } from '../store/seasonal';
import { useNavLayout } from '../store/fold';
import { usePalette } from '../theme';
import { MenuSheet } from './Settings';
import { SolidCog } from './FoldNav';

const SLOT = { width: 40, height: 40, alignItems: 'center' as const, justifyContent: 'center' as const };
const MARK = 17;

/** The mark wears the season's variant and says its greeting when there is one. */
export function HeaderBrand() {
  const halloween = useHalloween();
  const thanksgiving = useThanksgiving();
  const christmas = useChristmas();
  const toast = useToast();
  const bar = useNavLayout().kind === 'bar';
  if (!bar) return null;
  const seasonal = halloween || thanksgiving || christmas;
  const greeting = christmas ? 'Merry Christmas & Happy New Year 🎄' : thanksgiving ? 'Gobble gobble! Happy Thanksgiving! 🦃' : 'Happy Halloween 🎃';
  return (
    <Pressable
      accessibilityRole="image"
      accessibilityLabel="Autonomic"
      disabled={!seasonal}
      onPress={() => toast(greeting, 3000)}
      hitSlop={8}
      style={SLOT}
    >
      {christmas ? <ChristmasMark size={MARK} /> : thanksgiving
        ? <TurkeyMark width={brandMarkWidth(MARK)} />
        : <BrandMark size={MARK} color={halloween ? PUMPKIN : undefined} />}
    </Pressable>
  );
}

export function HeaderCog() {
  const p = usePalette();
  const { openSheet } = useSheets();
  const bar = useNavLayout().kind === 'bar';
  if (!bar) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Settings"
      onPress={() => openSheet((c) => <MenuSheet controls={c} />)}
      hitSlop={8}
      style={SLOT}
    >
      <SolidCog size={22} color={p.textDim} />
    </Pressable>
  );
}
