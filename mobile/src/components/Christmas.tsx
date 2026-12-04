/**
 * The Christmas season's nav mark (lib/seasonal: isChristmasSeason).
 * Decoration only: it takes no touches of its own.
 *
 * ChristmasMark is the brand mark in pine green with a small gold star on its
 * spike, read as a tree. It is laid out at exactly the brand mark's size; the
 * star hangs ABOVE that box (absolutely positioned, so it adds nothing to any
 * measured frame), and the bar's MARK_SLOT_W holds in and out of the season.
 */
import React from 'react';
import { Platform, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { BrandMark, brandMarkWidth } from './Icon';
import { PINE, STAR_GOLD_XMAS } from '../lib/seasonal';

const STAR_D = 'M12 2l2.9 6.2 6.8.7-5.1 4.6 1.5 6.7L12 16.8 5.9 20.2l1.5-6.7L2.3 8.9l6.8-.7z';
/** Where the mark's spike tops out, as a share of its width. */
const SPIKE_X = 0.52;

export function ChristmasMark({ size }: { size: number }) {
  const w = brandMarkWidth(size);
  const star = Math.round(size * 0.52);
  return (
    <View style={{ width: w, height: size }}>
      <BrandMark size={size} color={PINE} />
      <View
        pointerEvents="none"
        style={{
          position: 'absolute', left: w * SPIKE_X - star / 2, top: -size * 0.4, width: star, height: star,
          // The design's soft gold glow. iOS draws a coloured shadow from the
          // star's own shape; Android cannot colour one and draws none.
          ...(Platform.OS === 'ios' ? { shadowColor: '#ffd36a', shadowOpacity: 0.9, shadowRadius: 3, shadowOffset: { width: 0, height: 0 } } : null),
        }}
      >
        <Svg width={star} height={star} viewBox="0 0 24 24">
          <Path d={STAR_D} fill={STAR_GOLD_XMAS} />
        </Svg>
      </View>
    </View>
  );
}
