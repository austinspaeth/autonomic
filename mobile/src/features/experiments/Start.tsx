/**
 * "Start an experiment": one sentence with a gap in it, and nothing else to
 * set. No delay, no outcomes, no options: the engine finds which outcome
 * moved and after how long (lib/experiments/engine), so the only thing the
 * user has to supply is the thing they want to ask about.
 *
 * The text box sizes itself to what is typed, so the sentence reads as a
 * sentence the whole time. The three-at-once limit is said in the sheet and
 * the button is disabled at it: never tappable-then-refused, and never a
 * toast, which would be invisible from inside a sheet.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import type { TextInputInstance } from 'react-native';
import Reanimated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import type { SheetControls } from '../../components/Sheet';
import { Button } from '../../components/ui';
import { radius, usePalette } from '../../theme';
import { MAX_RUNNING, runningCount } from '../../lib/experiments';
import { NAME_MAX, startExperiment } from '../../store/experiments';
import { useStore } from '../../store/store';

const SENTENCE = { fontSize: 18, fontWeight: '800' as const, letterSpacing: -0.2, lineHeight: 26 };
const MIN_W = 110;
/** The field's own type: a step smaller than the sentence, and NO lineHeight.
 *  On iOS a TextInput with a lineHeight sits its text at the top of the line
 *  box rather than the middle, so the typed word rode high against "Is" and
 *  "affecting me?". A fixed height with zero vertical padding and centred
 *  alignment puts it on the sentence's own middle. */
const FIELD = { fontSize: 16, fontWeight: '700' as const, letterSpacing: -0.1 };
/**
 * Headroom past the text, wider than any one glyph. The width can only follow
 * the measured text a frame AFTER a keystroke, so without it each new letter
 * hit the right edge first, iOS scrolled the text inside the box, and then the
 * box snapped wider: the jank. With it, a letter always lands inside the box
 * and the box eases out to make the next one's room.
 */
const SLACK = 22;
const GROW_MS = 120;
const FIELD_H = 48;

/** The inputs' own focus treatment (components/Field.tsx `FieldBox`): an
 *  accent border drawn over the hairline, inside a soft red glow. */
const FOCUS_GLOW = 'rgba(224,49,39,0.12)';
/** Horizontal padding inside the field, both sides. */
const PAD_X = 14;
const GAP = 8;

export function StartExperimentSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const [name, setName] = useState('');
  const [focused, setFocused] = useState(false);
  const [textW, setTextW] = useState(0);
  const [rowW, setRowW] = useState(0);
  const [isW, setIsW] = useState(0);
  /** The longest name that has fit, so text that would overflow is refused. */
  const lastFit = useRef('');
  // Focused once the sheet has finished rising: `autoFocus` fires mid-animation
  // inside the sheet's Modal and is unreliable there (StandTestSession's rule).
  const inputRef = useRef<TextInputInstance>(null);
  useEffect(() => {
    const id = setTimeout(() => inputRef.current?.focus(), 500);
    return () => clearTimeout(id);
  }, []);
  const running = useStore(({ state }) => runningCount(state.experiments));
  const full = running >= MAX_RUNNING;
  const ok = !!name.trim() && !full;

  // The field may take the whole first line after "Is", and no more: past
  // that the box would wrap or scroll, so typing simply stops there. As it
  // grows, "affecting me?" is pushed onto the next line by the wrap.
  const cap = rowW && isW ? Math.max(MIN_W, rowW - isW - GAP) : 0;
  const want = Math.max(MIN_W, textW + PAD_X * 2 + SLACK);
  const w = cap ? Math.min(want, cap) : want;
  const width = useSharedValue(w);
  useEffect(() => { width.value = withTiming(w, { duration: GROW_MS, easing: Easing.out(Easing.cubic) }); }, [w, width]);
  const growStyle = useAnimatedStyle(() => ({ width: width.value }));

  const onMeasure = (width: number) => {
    const need = Math.ceil(width) + PAD_X * 2 + SLACK;
    if (cap && need > cap && name.length > lastFit.current.length) {
      setName(lastFit.current);
      return;
    }
    lastFit.current = name;
    setTextW(Math.ceil(width));
  };

  const start = () => {
    if (!ok) return;
    const r = startExperiment(name);
    if (r.ok) controls.close();
  };

  return (
    <View>
      <Text style={{ color: p.text, fontSize: 21, fontWeight: '800', letterSpacing: -0.2, paddingRight: 60 }}>Start an experiment</Text>
      <Text style={{ color: p.textDim, fontSize: 14.5, lineHeight: 21, marginTop: 8 }}>
        {'Check it off in your Journal on the days it happens, and we\u2019ll show you whether it tends to help or hurt how you feel, including a crash up to three days later.'}
      </Text>

      <View
        onLayout={(e) => setRowW(Math.floor(e.nativeEvent.layout.width))}
        style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: GAP, rowGap: 10, marginTop: 24, marginBottom: 26 }}
      >
        <Text style={[SENTENCE, { color: p.text }]} onLayout={(e) => setIsW(Math.ceil(e.nativeEvent.layout.width))}>Is</Text>
        <Reanimated.View style={growStyle}>
          {/* The measuring copy: same type, never seen, decides the field's width. */}
          {/* Inside a wide hidden box, so it measures the text's natural width
              rather than one clipped to the field's own. */}
          <View pointerEvents="none" style={{ position: 'absolute', left: 0, top: 0, width: 2000, opacity: 0, alignItems: 'flex-start' }}>
            <Text style={FIELD} onLayout={(e) => onMeasure(e.nativeEvent.layout.width)} numberOfLines={1}>
              {name || ' '}
            </Text>
          </View>
          {focused ? <View pointerEvents="none" style={{ position: 'absolute', top: -4, left: -4, right: -4, bottom: -4, borderRadius: radius.field + 4, backgroundColor: FOCUS_GLOW }} /> : null}
          <TextInput
            value={name}
            onChangeText={setName}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            maxLength={NAME_MAX}
            ref={inputRef}
            autoCapitalize="none"
            returnKeyType="done"
            onSubmitEditing={start}
            accessibilityLabel="What do you want to test?"
            style={[FIELD, {
              width: '100%', height: FIELD_H, color: p.text, paddingHorizontal: PAD_X, paddingVertical: 0,
              textAlignVertical: 'center', includeFontPadding: false,
              backgroundColor: p.sunk, borderWidth: 1, borderColor: p.hairline, borderRadius: radius.field,
            }]}
          />
          {/* Over the hairline rather than replacing it, so focus never shifts the text. */}
          {focused ? <View pointerEvents="none" style={{ position: 'absolute', top: -1, left: -1, right: -1, bottom: -1, borderRadius: radius.field, borderWidth: 1.5, borderColor: p.accent }} /> : null}
        </Reanimated.View>
        <Text style={[SENTENCE, { color: p.text }]}>affecting me?</Text>
      </View>

      <View style={{ flexDirection: 'row' }}>
        <Button title="Start experiment" variant="primary" disabled={!ok} onPress={start} />
      </View>
      <Text style={{ color: p.textDim, fontSize: 12.5, lineHeight: 18, textAlign: 'center', marginTop: 12, paddingHorizontal: 10 }}>
        {full
          ? `You have ${MAX_RUNNING} running, the most at once. End one to start another.`
          : 'We recommend three at most. The steadier your other days, the sooner you’ll know.'}
      </Text>
    </View>
  );
}
