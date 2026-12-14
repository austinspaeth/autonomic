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
import React, { useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import type { SheetControls } from '../../components/Sheet';
import { Button } from '../../components/ui';
import { radius, usePalette } from '../../theme';
import { MAX_RUNNING, runningCount } from '../../lib/experiments';
import { NAME_MAX, startExperiment } from '../../store/experiments';
import { useStore } from '../../store/store';

const SENTENCE = { fontSize: 20, fontWeight: '800' as const, letterSpacing: -0.2, lineHeight: 30 };
const MIN_W = 110;
/** The field's own type: a step smaller than the sentence, and NO lineHeight.
 *  On iOS a TextInput with a lineHeight sits its text at the top of the line
 *  box rather than the middle, so the typed word rode high against "Is" and
 *  "affecting me?". A fixed height with zero vertical padding and centred
 *  alignment puts it on the sentence's own middle. */
const FIELD = { fontSize: 17, fontWeight: '700' as const, letterSpacing: -0.1 };
const FIELD_H = 36;

export function StartExperimentSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const [name, setName] = useState('');
  const [w, setW] = useState(MIN_W);
  const running = useStore(({ state }) => runningCount(state.experiments));
  const full = running >= MAX_RUNNING;
  const ok = !!name.trim() && !full;

  const start = () => {
    if (!ok) return;
    const r = startExperiment(name);
    if (r.ok) controls.close();
  };

  return (
    <View>
      <Text style={{ color: p.text, fontSize: 21, fontWeight: '800', letterSpacing: -0.2, paddingRight: 60 }}>Start an experiment</Text>
      <Text style={{ color: p.textDim, fontSize: 14.5, lineHeight: 21, marginTop: 8 }}>
        {'Check it off in your Journal on the days it happens, and we’ll show you whether it tends to help or hurt how you feel, including a crash up to three days later.'}
      </Text>

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8, rowGap: 6, marginTop: 24, marginBottom: 26 }}>
        <Text style={[SENTENCE, { color: p.text }]}>Is</Text>
        <View style={{ maxWidth: '100%' }}>
          {/* The measuring copy: same type, never seen, decides the field's width. */}
          <Text
            style={[FIELD, { position: 'absolute', opacity: 0, paddingHorizontal: 12 }]}
            onLayout={(e) => setW(Math.max(MIN_W, Math.ceil(e.nativeEvent.layout.width) + 4))}
            numberOfLines={1}
          >
            {name || ' '}
          </Text>
          <TextInput
            value={name}
            onChangeText={setName}
            maxLength={NAME_MAX}
            autoFocus
            autoCapitalize="none"
            returnKeyType="done"
            onSubmitEditing={start}
            accessibilityLabel="What do you want to test?"
            style={[FIELD, {
              width: w, maxWidth: '100%', height: FIELD_H, color: p.text, paddingHorizontal: 12, paddingVertical: 0,
              textAlignVertical: 'center', includeFontPadding: false,
              backgroundColor: p.surface2, borderWidth: 1, borderColor: p.border, borderRadius: radius.control,
            }]}
          />
        </View>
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
