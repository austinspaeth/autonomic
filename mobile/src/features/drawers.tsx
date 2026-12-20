/**
 * Water/trigger/bowel drawers — ported from the PWA's waterDrawer,
 * triggerMenu, bowelForm.
 */
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { SheetControls, SheetFooter, useSheets } from '../components/Sheet';
import { FieldButton, FieldLabel, TextField, TimeField, onlyNumeric } from '../components/Field';
import { Button, DaySaveButton, HelpDot, ProgressBar, Segmented } from '../components/ui';
import type { HelpContent } from '../lib/help';
import { Icon } from '../components/Icon';
import { GRADE_COLORS, SALT_WHITE, SALT_WHITE_SOFT, WATER_BLUE, WATER_BLUE_SOFT, fonts, radius, usePalette } from '../theme';
import { applyProtocolChange, resolveProtocol, saltGoalMg, waterGoalL } from '../lib/scoring/day';
import { BM_KINDS, BM_VOLUMES, bmLabel } from '../lib/registry';
import { LogPickerSheet } from './LogPicker';
import { LogGroupCard, logGroupSheetOptions } from './LogGroupCard';
import { useDeleteButton } from './EntryForm';
import { ensureDay, getState, save, useStore, useUnits } from '../store/store';
import { CUP_L, SALT_UNIT, SHAKE_MG, cupText, fmtSalt, fmtWater, saltNum, waterNum, waterToL, waterUnit, waterUnitWord } from '../lib/units';
import { pingLogged } from '../store/ping';
import { defaultTimeFor, uid } from '../lib/dates';
import type { Movement } from '../lib/types';

export function useDrawers(dk: string) {
  const { openSheet } = useSheets();
  return {
    water: () => openSheet((c) => <WaterDrawer dk={dk} controls={c} />),
    salt: () => openSheet((c) => <SaltDrawer dk={dk} controls={c} />),
    triggers: () => openSheet((c) => <LogPickerSheet kind="triggers" dk={dk} controls={c} />),
    triggerGroup: (logId: string, count: number) => openSheet(
      (c) => <LogGroupCard dk={dk} group={{ kind: 'triggers', logIds: [logId] }} controls={c} />,
      logGroupSheetOptions(count),
    ),
    bowel: (existing: Movement | null) => openSheet((c) => <BowelForm dk={dk} existing={existing} controls={c} />),
  };
}

/** One glass is `CUP_L` (250 ml) in BOTH unit systems, so the ten-glass grid
 *  fills the default 2.5 L goal and a glass tapped in ounces is the same glass
 *  in litres. Everything below computes in litres; only the figure, the field
 *  and the labels follow the units. */
const roundL = (n: number) => Math.round(n * 100) / 100;

/** The amount field's state: the text as typed, in the display unit, and the
 *  litres it stands for. Taps and steps set the litres and re-derive the text,
 *  so a glass is exactly a quarter litre however its ounces round. */
function useAmount(initialL: number) {
  const units = useUnits();
  const [liters, setL] = useState(initialL);
  const [text, setTextRaw] = useState(() => String(waterNum(initialL, units)));
  const setLiters = (l: number) => { const v = roundL(Math.max(0, l)); setL(v); setTextRaw(String(waterNum(v, units))); };
  const setText = (t: string) => { const v = onlyNumeric(t); setTextRaw(v); setL(waterToL(Math.max(0, parseFloat(v) || 0), units)); };
  return { units, liters, text, setLiters, setText };
}

function WaterDrawer({ dk, controls }: { dk: string; controls: SheetControls }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  // Subscribed, not read once — the goal card stacks on top of this drawer and
  // the progress bar has to follow the new goal the moment it saves.
  const goal = useStore((s) => waterGoalL(s.state.settings.protocol));
  const { units, liters, text, setLiters, setText } = useAmount(+((getState().days[dk]?.food.water) || 0));
  const cups = Math.round(liters / CUP_L);
  const pct = Math.min(1, liters / goal);
  const step = (dir: 1 | -1) => setLiters(liters + dir * CUP_L);
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 6 }}>Water</Text>
      <Text style={{ color: p.textDim, fontSize: 14, lineHeight: 20, marginBottom: 16, paddingRight: 58 }}>
        {`Tap how many glasses of water you drank, or enter the total ${waterUnitWord(units)} manually below.`}
      </Text>
      {/* Progress summary — total vs the daily goal (protocol amount or 2.5 L). */}
      <View style={{ backgroundColor: p.surface2, borderColor: p.border, borderWidth: 1, borderRadius: radius.card, padding: 16, marginBottom: 18 }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between' }}>
          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
            <Text style={{ fontFamily: fonts.numHeavy, fontSize: 38, color: WATER_BLUE, fontVariant: ['tabular-nums'] }}>{waterNum(liters, units)}</Text>
            <Text style={{ color: p.text, fontSize: 16, fontWeight: '700' }}>{waterUnit(units)}</Text>
          </View>
          <Text style={{ color: p.textDim, fontSize: 15, fontWeight: '600', marginBottom: 7 }}>{`${cups} cup${cups === 1 ? '' : 's'}`}</Text>
        </View>
        <ProgressBar pct={pct} color={WATER_BLUE} track={p.gaugeTrack} style={{ marginTop: 10 }} />
        <Text style={{ color: p.textDim, fontSize: 13, marginTop: 10 }}>{`Goal · ${fmtWater(goal, units)} / day`}</Text>
      </View>
      {/* Rows of glasses, each = one cup (0.25 L). Tapping the last full glass
          takes that cup back off. Three rows to start; once every visible row
          is full a fresh empty row appears, so the grid never runs out. */}
      <View style={{ gap: 8, marginBottom: 22 }}>
        {Array.from({ length: Math.max(3, Math.floor(cups / 5) + 1) }, (_, row) => (
          <View key={row} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
            {[0, 1, 2, 3, 4].map((col) => {
              const i = row * 5 + col;
              const v = roundL((i + 1) * CUP_L);
              const full = liters >= v - 0.001;
              return (
                <Pressable key={i} onPress={() => setLiters(Math.abs(liters - v) < 0.001 ? i * CUP_L : v)} style={{ flex: 1, aspectRatio: 1, borderWidth: 1, borderColor: full ? WATER_BLUE : p.border, backgroundColor: full ? WATER_BLUE_SOFT : p.surface2, borderRadius: radius.control, alignItems: 'center', justifyContent: 'center' }}>
                  <Icon name="cup" size={26} color={full ? WATER_BLUE : p.textDim} />
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
      <View style={{ flexDirection: 'row' }}>
        <TextField
          unit={waterUnit(units)} value={text} onChange={setText} keyboardType="decimal-pad" placeholder="0"
          style={{ marginBottom: 0 }}
          trailing={<>
            <FieldButton glyph="−" label="One cup less" onPress={() => step(-1)} last={false} />
            <FieldButton glyph="+" label="One cup more" onPress={() => step(1)} />
          </>}
        />
      </View>
      <Text style={{ color: p.textDim, fontSize: 13, marginTop: 10 }}>{`1 cup ≈ ${cupText(units)}. Steps adjust by one cup.`}</Text>
      <SheetFooter>
        {/* Stacked: the footer is a row, so each button gets a row of its own
            inside one column. */}
        <View style={{ flex: 1, gap: 10 }}>
          <View style={{ flexDirection: 'row' }}>
            <Button
              title="Change water goal"
              onPress={() => openSheet((c) => <WaterGoalCard controls={c} />, { fitContent: true })}
            />
          </View>
          <View style={{ flexDirection: 'row' }}>
            <DaySaveButton
              dk={dk}
              title="Save"
              onPress={() => {
                const l = roundL(liters);
                ensureDay(dk).food.water = l;
                save();
                // Saving zero is clearing the day's water, not logging any.
                if (l > 0) pingLogged('water');
                controls.closeAll();
              }}
            />
          </View>
        </View>
      </SheetFooter>
    </View>
  );
}

/**
 * Daily water goal, edited from the water drawer. A `fitContent` card so the
 * whole thing rides up on the keyboard (see Sheet.tsx) instead of the input
 * disappearing behind it. Saving writes the clean-day protocol's water amount,
 * which is the one place the goal lives (`waterGoalL`) — so changing it here
 * changes the protocol requirement too. Whether water is an enabled requirement
 * is left exactly as the user set it in the protocol editor.
 */
function WaterGoalCard({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const inProtocol = useStore((s) => resolveProtocol(s.state.settings.protocol).water.enabled);
  const { units, liters, text, setLiters, setText } = useAmount(waterGoalL(getState().settings.protocol));
  const step = (dir: 1 | -1) => setLiters(liters + dir * CUP_L);
  const onSave = () => {
    const s = getState();
    const proto = resolveProtocol(s.settings.protocol);
    // Settings-only write: no ensureDay/mutate, so the O(history) memos keyed on
    // `days` don't recompute for a goal change.
    applyProtocolChange(s.settings, { ...proto, water: { ...proto.water, liters: roundL(liters) } });
    save();
    controls.close();
  };
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 6, paddingRight: 56 }}>Water goal</Text>
      <Text style={{ color: p.textDim, fontSize: 14, lineHeight: 20, marginBottom: 18 }}>
        {inProtocol
          ? 'How much water you aim to drink each day. Water is part of your clean-day protocol, so this is the amount a clean day needs too.'
          : 'How much water you aim to drink each day. It also sets the amount your clean-day protocol would use if you turn its water requirement on.'}
      </Text>
      <View style={{ flexDirection: 'row' }}>
        <TextField
          label={`${waterUnitWord(units)[0].toUpperCase()}${waterUnitWord(units).slice(1)} per day`} unit={waterUnit(units)} value={text} onChange={setText} keyboardType="decimal-pad"
          style={{ marginBottom: 0 }}
          trailing={<>
            <FieldButton glyph="−" label="One cup less" onPress={() => step(-1)} last={false} />
            <FieldButton glyph="+" label="One cup more" onPress={() => step(1)} />
          </>}
        />
      </View>
      <Text style={{ color: p.textDim, fontSize: 13, marginTop: 10 }}>{`Steps adjust by one cup (about ${cupText(units)}).`}</Text>
      <SheetFooter>
        <Button title="Save goal" variant="primary" onPress={onSave} disabled={liters <= 0} />
      </SheetFooter>
    </View>
  );
}

/** The salt field's state, the water drawer's `useAmount` in milligrams. Salt
 *  is read in mg in BOTH unit systems, so the text and the number are the same
 *  quantity and there is nothing to convert. */
function useSaltAmount(initialMg: number) {
  const [mg, setMgRaw] = useState(Math.round(initialMg));
  const [text, setTextRaw] = useState(() => String(Math.round(initialMg)));
  const setMg = (n: number) => { const v = Math.round(Math.max(0, n)); setMgRaw(v); setTextRaw(String(v)); };
  const setText = (t: string) => { const v = t.replace(/[^0-9]/g, ''); setTextRaw(v); setMgRaw(Math.max(0, parseInt(v, 10) || 0)); };
  return { mg, text, setMg, setText };
}

/**
 * The water drawer's twin for salt. Each shaker is `SHAKE_MG` (500 mg of salt,
 * not sodium) and the figure is milligrams whatever the units setting says. The
 * goal lives on the clean-day protocol (`saltGoalMg`), exactly as water's does.
 */
function SaltDrawer({ dk, controls }: { dk: string; controls: SheetControls }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  const goal = useStore((s) => saltGoalMg(s.state.settings.protocol));
  const { mg, text, setMg, setText } = useSaltAmount(+((getState().days[dk]?.food.salt) || 0));
  const shakes = Math.floor(mg / SHAKE_MG);
  const pct = Math.min(1, mg / goal);
  const step = (dir: 1 | -1) => setMg(mg + dir * SHAKE_MG);
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 6 }}>Salt</Text>
      <Text style={{ color: p.textDim, fontSize: 14, lineHeight: 20, marginBottom: 16, paddingRight: 58 }}>
        Tap one shaker for every 500 mg of salt you had, or enter the total in milligrams below.
      </Text>
      <View style={{ backgroundColor: p.surface2, borderColor: p.border, borderWidth: 1, borderRadius: radius.card, padding: 16, marginBottom: 18 }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between' }}>
          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
            <Text style={{ fontFamily: fonts.numHeavy, fontSize: 38, color: SALT_WHITE, fontVariant: ['tabular-nums'] }}>{saltNum(mg)}</Text>
            <Text style={{ color: p.text, fontSize: 16, fontWeight: '700' }}>{SALT_UNIT}</Text>
          </View>
          <Text style={{ color: p.textDim, fontSize: 15, fontWeight: '600', marginBottom: 7 }}>{`${shakes} shaker${shakes === 1 ? '' : 's'}`}</Text>
        </View>
        <ProgressBar pct={pct} color={SALT_WHITE} track={p.gaugeTrack} style={{ marginTop: 10 }} />
        <Text style={{ color: p.textDim, fontSize: 13, marginTop: 10 }}>{`Goal · ${fmtSalt(goal)} / day`}</Text>
      </View>
      {/* Rows of shakers, each = 500 mg. Tapping the last full one takes it
          back off; a fresh empty row appears once every visible row is full. */}
      <View style={{ gap: 8, marginBottom: 22 }}>
        {Array.from({ length: Math.max(3, Math.floor(shakes / 5) + 1) }, (_, row) => (
          <View key={row} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
            {[0, 1, 2, 3, 4].map((col) => {
              const i = row * 5 + col;
              const v = (i + 1) * SHAKE_MG;
              const full = mg >= v;
              return (
                <Pressable key={i} onPress={() => setMg(mg === v ? i * SHAKE_MG : v)} style={{ flex: 1, aspectRatio: 1, borderWidth: 1, borderColor: full ? SALT_WHITE : p.border, backgroundColor: full ? SALT_WHITE_SOFT : p.surface2, borderRadius: radius.control, alignItems: 'center', justifyContent: 'center' }}>
                  <Icon name="salt" size={26} color={full ? SALT_WHITE : p.textDim} />
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
      <View style={{ flexDirection: 'row' }}>
        <TextField
          unit={SALT_UNIT} value={text} onChange={setText} keyboardType="numeric" placeholder="0"
          style={{ marginBottom: 0 }}
          trailing={<>
            <FieldButton glyph="−" label="One shaker less" onPress={() => step(-1)} last={false} />
            <FieldButton glyph="+" label="One shaker more" onPress={() => step(1)} />
          </>}
        />
      </View>
      <Text style={{ color: p.textDim, fontSize: 13, marginTop: 10 }}>1 shaker = 500 mg of salt. Steps adjust by one shaker.</Text>
      <SheetFooter>
        <View style={{ flex: 1, gap: 10 }}>
          <View style={{ flexDirection: 'row' }}>
            <Button
              title="Change salt goal"
              onPress={() => openSheet((c) => <SaltGoalCard controls={c} />, { fitContent: true })}
            />
          </View>
          <View style={{ flexDirection: 'row' }}>
            <DaySaveButton
              dk={dk}
              title="Save"
              onPress={() => {
                const food = ensureDay(dk).food;
                // Zero clears the day's salt rather than logging any, and the
                // key goes with it, as the migrator keeps a salt-free day.
                if (mg > 0) food.salt = mg; else delete food.salt;
                save();
                if (mg > 0) pingLogged('salt');
                controls.closeAll();
              }}
            />
          </View>
        </View>
      </SheetFooter>
    </View>
  );
}

/** Daily salt goal, edited from the salt drawer. Writes the clean-day
 *  protocol's salt amount, the one place the goal lives (`saltGoalMg`), and
 *  leaves whether salt is a REQUIRED part of the protocol as the user set it. */
function SaltGoalCard({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const inProtocol = useStore((s) => resolveProtocol(s.state.settings.protocol).salt.enabled);
  const { mg, text, setMg, setText } = useSaltAmount(saltGoalMg(getState().settings.protocol));
  const step = (dir: 1 | -1) => setMg(mg + dir * SHAKE_MG);
  const onSave = () => {
    const s = getState();
    const proto = resolveProtocol(s.settings.protocol);
    applyProtocolChange(s.settings, { ...proto, salt: { ...proto.salt, mg } });
    save();
    controls.close();
  };
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 6, paddingRight: 56 }}>Salt goal</Text>
      <Text style={{ color: p.textDim, fontSize: 14, lineHeight: 20, marginBottom: 18 }}>
        {inProtocol
          ? 'How much salt you aim for each day. Salt is part of your clean-day protocol, so this is the amount a clean day needs too.'
          : 'How much salt you aim for each day. It also sets the amount your clean-day protocol would use if you turn its salt requirement on.'}
      </Text>
      <View style={{ flexDirection: 'row' }}>
        <TextField
          label="Milligrams per day" unit={SALT_UNIT} value={text} onChange={setText} keyboardType="numeric"
          style={{ marginBottom: 0 }}
          trailing={<>
            <FieldButton glyph="−" label="One shaker less" onPress={() => step(-1)} last={false} />
            <FieldButton glyph="+" label="One shaker more" onPress={() => step(1)} />
          </>}
        />
      </View>
      <Text style={{ color: p.textDim, fontSize: 13, marginTop: 10 }}>Steps adjust by one shaker (500 mg). This is salt, not sodium; your doctor may give a target in either.</Text>
      <SheetFooter>
        <Button title="Save goal" variant="primary" onPress={onSave} disabled={mg <= 0} />
      </SheetFooter>
    </View>
  );
}

/** Small visual for each stool type card — matches the Bristol range. */
function KindGlyph({ kind }: { kind: string }) {
  const dot = (size: number, color: string) => ({ width: size, height: size, borderRadius: size / 2, backgroundColor: color });
  switch (kind) {
    case 'Loose':
      return <View style={{ flexDirection: 'row', gap: 3 }}><View style={dot(9, GRADE_COLORS.bad)} /><View style={dot(9, GRADE_COLORS.bad)} /></View>;
    case 'Formed':
      return <View style={{ width: 22, height: 9, borderRadius: 5, backgroundColor: GRADE_COLORS.good }} />;
    case 'Hard':
      return <View style={{ flexDirection: 'row', gap: 3 }}><View style={dot(6, GRADE_COLORS.ok)} /><View style={dot(6, GRADE_COLORS.ok)} /></View>;
    default: // Diarrhea
      return (
        <Svg width={24} height={12} viewBox="0 0 24 12">
          <Path d="M1 6 C3.5 1.5, 6.5 1.5, 9 6 C11.5 10.5, 14.5 10.5, 17 6 C19 2.5, 21 2.5, 23 6" stroke={GRADE_COLORS.crash} strokeWidth={2.4} strokeLinecap="round" fill="none" />
        </Svg>
      );
  }
}

/** The "?" beside the form's title: what the Type and Volume choices mean. */
const BOWEL_HELP: HelpContent = {
  what: 'Type is how it looked. Hard is dry lumps. Formed is smooth and soft, the healthy middle. Loose is mushy. Diarrhea is watery. Volume is roughly how much. Small pieces means little pebbles, like deer droppings.',
  why: 'Dysautonomia often slows or speeds up the gut. Logging the type over time shows your own pattern, and Insights can link it to sleep, food and medications.',
};

function BowelForm({ dk, existing, controls }: { dk: string; existing: Movement | null; controls: SheetControls }) {
  const p = usePalette();
  const [time, setTime] = useState(existing?.time || defaultTimeFor(dk));
  // Formed, not the first card: this field is now graded (lib/digestion), and a
  // default of Loose filed every untouched entry as the loose end.
  const [kind, setKind] = useState(existing?.kind || 'Formed');
  const [volume, setVolume] = useState(existing?.volume || 'Small pieces');
  const [strain, setStrain] = useState<'none' | 'mild' | 'severe'>(
    existing?.straining === 'severe' ? 'severe' : existing?.straining ? 'mild' : 'none',
  );
  const save2 = () => {
    const m: Movement = { ...existing, id: existing?.id || uid(), time, kind, volume, straining: strain === 'none' ? false : strain };
    const dig = ensureDay(dk).digestion;
    const i = dig.movements.findIndex((x) => x.id === m.id);
    if (i >= 0) dig.movements[i] = m; else dig.movements.push(m);
    save();
    if (i < 0) pingLogged('bowel');
    controls.closeAll();
  };
  const card = (active: boolean) => ({
    borderWidth: 1, borderRadius: radius.control, padding: 13,
    borderColor: active ? p.accent : p.border, backgroundColor: active ? p.accentSoft : p.surface2,
  });
  useDeleteButton(controls, existing ? {
    title: 'Delete this bowel movement?',
    onConfirm: () => { const dig = ensureDay(dk).digestion; dig.movements = dig.movements.filter((x) => x.id !== existing.id); save(); controls.closeAll(); },
  } : null);
  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 16 }}>
        <Text style={{ fontSize: 21, fontWeight: '700', color: p.text }}>{(existing ? 'Edit ' : '') + 'Bowel movement'}</Text>
        <HelpDot title="Bowel movement" text={BOWEL_HELP} />
      </View>
      <TimeField label="Time" value={time} onChange={setTime} />
      <FieldLabel>Type</FieldLabel>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
        {BM_KINDS.map((k) => {
          const active = k.val === kind;
          return (
            <Pressable key={k.val} onPress={() => setKind(k.val)} style={[card(active), { flexBasis: '47%', flexGrow: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }]}>
              <View style={{ width: 26, alignItems: 'center' }}><KindGlyph kind={k.val} /></View>
              <View>
                <Text style={{ color: p.text, fontSize: 16, fontWeight: active ? '700' : '600' }}>{k.val}</Text>
                <Text style={{ color: p.textDim, fontSize: 13, marginTop: 1 }}>{k.bristol}</Text>
              </View>
            </Pressable>
          );
        })}
      </View>
      <FieldLabel>Volume</FieldLabel>
      <View style={{ flexDirection: 'row', gap: 8, marginBottom: 14 }}>
        {BM_VOLUMES.map((v) => {
          const active = v.val === volume;
          return (
            <Pressable key={v.val} onPress={() => setVolume(v.val)} style={[card(active), { flex: 1, alignItems: 'center', paddingHorizontal: 4, paddingVertical: 12 }]}>
              <View style={{ height: 28, justifyContent: 'center' }}>
                <View style={{ width: v.dot, height: v.dot, borderRadius: v.dot / 2, backgroundColor: active ? p.accent : p.textDim, opacity: active ? 1 : 0.55 }} />
              </View>
              <Text style={{ color: active ? p.text : p.textDim, fontSize: 13, fontWeight: active ? '700' : '500', textAlign: 'center', marginTop: 4 }}>{v.val}</Text>
            </Pressable>
          );
        })}
      </View>
      <FieldLabel>Straining</FieldLabel>
      <Segmented
        options={[{ val: 'none', label: 'None' }, { val: 'mild', label: 'Mild' }, { val: 'severe', label: 'Severe' }]}
        value={strain}
        onChange={setStrain}
      />
      <SheetFooter>
        <DaySaveButton dk={dk} title="Save" onPress={save2} />
      </SheetFooter>
    </View>
  );
}

export { bmLabel };
