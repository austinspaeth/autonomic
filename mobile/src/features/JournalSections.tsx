/**
 * The Journal sections: Sleep, Readings, Activities, Meds, Symptoms,
 * Triggers, Hydration, Digestion — each a Card with a header + "+ Add".
 */
import React, { useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { AddDashButton, Button, Card, DaySaveButton, Muted, PastDayNotice, Pill, ProgressBar, Row, RowValue, SectionHeader, Segmented } from '../components/ui';
import { Icon } from '../components/Icon';
import { TextField, TimeField } from '../components/Field';
import { useSheets, SheetFooter, type SheetControls } from '../components/Sheet';
import { useToast } from '../components/Toast';
import { CAUTION_GOLD, SALT_WHITE, WATER_BLUE, fonts, radius, usePalette } from '../theme';
import {
  READING_TYPES,
  bmLabel, readingLabel, readingRowValue, summarizeFields,
} from '../lib/registry';
import { typesFor } from '../lib/typeCatalog';
import { sortedTriggerLogs, ungroupedTriggers } from '../lib/triggerLogs';
import { orthoDeltaCat, orthoMaxDelta, rowScoreCategory, SCORE_COLORS, GRADE_LABEL, profileCtx } from '../lib/scoring';
import { SALT_UNIT, fmtSalt, fmtWater, getUnits, saltNum, waterNum } from '../lib/units';
import { sleepGrade, sleepHours, sleepInterruption, stagesForWindow, saltGoalMg, waterGoalL, type DaysMap } from '../lib/scoring/day';
import type { SleepRecord, SleepStages } from '../lib/types';
import { ensureDay, fp, getSleepSeries, getState, getWaveform, save, storeSleepSeries, useStateWhen, useStore, useUnits } from '../store/store';
import { setJournalSectionY } from '../store/nav';
import { pingLogged } from '../store/ping';
import type { OpenSheet } from './forms';
import { trustedReadings } from '../lib/hrvQuality';
import { fmtDateLong, fmtDuration, fmtTime12, minsBetween, periodOf, todayKey } from '../lib/dates';
import { health, healthAppName, type SleepImport } from '../lib/health';
import { fmtMin } from '../lib/sleep/stages';
import { StageBar } from '../components/StageBar';
import { bedShiftSec, clipNight, rebaseNight, stagesFromSpans, typicalOvernightLow } from '../lib/sleep/night';
import { SleepConfirmSheet } from './Health';
import { SleepReportSheet } from './SleepReport';
import { useEntryForms } from './forms';
import { useDrawers } from './drawers';
import { CycleOfferCard, CycleSection } from './cycle/Cycle';
import { ExperimentsSection, StartExperimentLink } from './experiments/JournalCard';

/**
 * The parent subscribes to NOTHING: each card below reads the store itself,
 * through `useStateWhen` with only the slice it draws, so a glass of water
 * re-renders the Hydration card and not the eleven others. A card added here
 * must do the same, or it re-renders on every save in the app.
 */
export function JournalSections({ dk }: { dk: string }) {
  const forms = useEntryForms(dk);
  const drawers = useDrawers(dk);
  return (
    <>
      {/* Experiments first: the one thing on this screen that is ticked rather
          than typed, and it exists only once somebody started one. */}
      <ExperimentsSection dk={dk} />
      {/* Cycle, right above Sleep: the one-time offer until it is answered,
          then the Cycle card while tracking is on. */}
      <CycleOfferCard dk={dk} />
      <CycleSection dk={dk} />
      <SleepSection dk={dk} />
      <ReadingsCard dk={dk} forms={forms} />
      <ActivitiesCard dk={dk} forms={forms} />
      {/* Meds */}
      <LoggedSection title="Medications & Supplements" dk={dk} arr="meds" onAdd={forms.pickMed} addLabel="+ Add medication" onOpen={forms.openMed} showPeriod />
      {/* Symptoms */}
      <LoggedSection title="Symptoms" dk={dk} arr="symptoms" onAdd={forms.pickSymptom} addLabel="+ Add symptom" onOpen={forms.openSymptom} showValue showTime />
      {/* Triggers */}
      <TriggerSection dk={dk} onAdd={drawers.triggers} onOpen={drawers.triggerGroup} />
      {/* Hydration */}
      <HydrationSection dk={dk} onPress={drawers.water} />
      {/* Salt */}
      <SaltSection dk={dk} onPress={drawers.salt} />
      <BowelCard dk={dk} drawers={drawers} />
      {/* Notes */}
      <NotesSection dk={dk} />
      {/* The way into the first experiment, today only, until one exists. */}
      <StartExperimentLink dk={dk} />
    </>
  );
}

type Forms = ReturnType<typeof useEntryForms>;
type Drawers = ReturnType<typeof useDrawers>;
const sortByTime = <T extends { time?: unknown }>(xs: readonly T[]): T[] =>
  [...xs].sort((a, b) => (String(a.time || '')).localeCompare(String(b.time || '')));

function ReadingsCard({ dk, forms }: { dk: string; forms: Forms }) {
  const p = usePalette();
  // The profile grades each row (age, sex, pacemaker); the date decides
  // whether live capture is offered, and it changes at midnight with nothing
  // else saved, so it is a dep too.
  const state = useStateWhen((s) => [fp(s.days[dk]?.readings), fp(s.profile), s.settings.units, todayKey()]);
  const ctx = profileCtx(state.profile);
  const readings = state.days[dk]?.readings || [];
  return (
    <Card>
      <SectionHeader title="Readings" />
      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
        {/* Imported HRV samples too short to trust are never listed — they'd
            be tappable fiction and they'd skew every average (hrvQuality.ts). */}
        {[...trustedReadings(readings)].sort((a, b) => ((a.time as string) || '').localeCompare((b.time as string) || '')).map((r) => {
          const def = READING_TYPES[r.type];
          if (!def) return null;
          // Episodes grade on the max delta seen across the captured curve
          // (a ≥30 bpm drop below baseline flags the blue warning zone).
          const curve = r.type === 'orthostatic' ? getWaveform(String(r.id))?.sampledHr : undefined;
          const cat = r.type === 'orthostatic' ? orthoDeltaCat(orthoMaxDelta(r, curve)) : rowScoreCategory(r, ctx);
          return <Row key={r.id} icon={def.icon as never} title={readingLabel(r)} right={<View style={{ flexDirection: 'row', alignItems: 'center' }}>{/* A reading kept after the app flagged it: the gold alert mark, so the
                caveat is visible in the list and not only inside the entry.
                It rides the value slot rather than the title, which keeps
                `Row`'s string API alone. */}
            {r.degraded ? <View style={{ marginRight: 6 }}><Icon name="alert" size={14} color={CAUTION_GOLD} /></View> : null}<RowValue text={readingRowValue(r, curve)} cat={cat} />{r.time ? <Pill text={fmtTime12(r.time)} /> : null}</View>} onPress={() => forms.openReadingSummary(r)} />;
        })}
        <View style={{ gap: 8, marginTop: 6 }}>
          {/* Live HRV capture only makes sense on today — a live reading
              belongs to the day it happens, never a back-dated one. */}
          {dk === todayKey() ? (
            <Pressable onPress={forms.captureHrv} style={({ pressed }) => [{ flexDirection: 'row', gap: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: p.accent, borderRadius: radius.control, paddingVertical: 13 }, pressed && { opacity: 0.7 }]}>
              <Icon name="activity" size={18} color="#fff" />
              <Text style={{ color: '#fff', fontSize: 15, fontWeight: '600' }}>Capture training HRV</Text>
            </Pressable>
          ) : null}
          <AddDashButton onPress={forms.pickReading} label="+ Add reading" />
        </View>
      </View>
    </Card>
  );
}

function ActivitiesCard({ dk, forms }: { dk: string; forms: Forms }) {
  const p = usePalette();
  // Units: a summary line carries distance and pace.
  const state = useStateWhen((s) => [fp(s.days[dk]?.activities), s.customTypes, s.hiddenTypes, s.settings.units]);
  const types = typesFor(state, 'activities');
  return (
    <Card onLayout={(e) => setJournalSectionY('activities', e.nativeEvent.layout.y)}>
      <SectionHeader title="Activities" />
      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
        {sortByTime(state.days[dk]?.activities || []).map((a) => {
          const def = types[a.type];
          if (!def) return null;
          const headline = def.summary ? def.summary(a) : summarizeFields(def, a);
          return <Row key={a.id} icon={def.icon as never} title={def.label} right={<View style={{ flexDirection: 'row', alignItems: 'center' }}>{headline ? <Text style={{ color: p.text, fontWeight: '600' }}>{headline}</Text> : null}{a.time ? <Pill text={fmtTime12(a.time)} /> : null}</View>} onPress={() => forms.openActivity(a)} />;
        })}
        <View style={{ marginTop: 6 }}><AddDashButton onPress={forms.pickActivity} label="+ Add activity" /></View>
      </View>
    </Card>
  );
}

function BowelCard({ dk, drawers }: { dk: string; drawers: Drawers }) {
  const movements = useStateWhen((s) => [fp(s.days[dk]?.digestion?.movements)]).days[dk]?.digestion?.movements || [];
  return (
    <Card>
      <SectionHeader title="Bowel Movements" />
      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
        {sortByTime(movements).map((m) => (
          <Row key={m.id} icon="poop" title={bmLabel(m)} right={m.time ? <Pill text={fmtTime12(m.time)} /> : undefined} onPress={() => drawers.bowel(m)} />
        ))}
        <View style={{ marginTop: 6 }}><AddDashButton onPress={() => drawers.bowel(null)} label="+ Add bowel movement" /></View>
      </View>
    </Card>
  );
}

/** Water logged vs the daily goal (clean-day protocol amount, else 2.5 L).
 *  Tapping anywhere opens the water drawer. */
function HydrationSection({ dk, onPress }: { dk: string; onPress: () => void }) {
  const p = usePalette();
  useUnits(); // the amount and goal are drawn in the user's units
  const water = useStore((s) => +(s.state.days[dk]?.food?.water || 0));
  const goal = useStore((s) => waterGoalL(s.state.settings.protocol));
  const pct = Math.min(1, water / goal);
  return (
    <Card>
      <SectionHeader title="Hydration" />
      <Pressable onPress={onPress} style={({ pressed }) => [{ paddingHorizontal: 14, paddingBottom: 14 }, pressed && { opacity: 0.6 }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Icon name="cup" size={21} color={p.textDim} />
          {/* 16pt regular title; the liters figure is the blue grotesque number
              (Manrope ExtraBold), the " Liters" unit stays regular in text color. */}
          <Text style={{ color: p.text, fontSize: 16, flex: 1 }}>Water</Text>
          <Text style={{ fontSize: 14, color: WATER_BLUE, fontVariant: ['tabular-nums'] }}>
            <Text style={{ fontFamily: fonts.numHeavy, fontSize: 20 }}>{waterNum(water)}</Text>
            <Text style={{ color: p.text }}>{getUnits() === 'metric' ? ` Liter${water === 1 ? '' : 's'}` : ' oz'}</Text>
          </Text>
        </View>
        <ProgressBar pct={pct} color={WATER_BLUE} track={p.surface2} style={{ marginTop: 12 }} />
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 }}>
          <Text style={{ color: p.textDim, fontSize: 13 }}>{`${fmtWater(water)} logged`}</Text>
          <Text style={{ color: p.textDim, fontSize: 13 }}>{`Goal ${fmtWater(goal)}`}</Text>
        </View>
      </Pressable>
    </Card>
  );
}

/** Salt logged vs the daily goal, Hydration's twin in white and milligrams
 *  (whatever the units setting). Tapping anywhere opens the salt drawer. */
function SaltSection({ dk, onPress }: { dk: string; onPress: () => void }) {
  const p = usePalette();
  useUnits();
  const salt = useStore((s) => +(s.state.days[dk]?.food?.salt || 0));
  const goal = useStore((s) => saltGoalMg(s.state.settings.protocol));
  const pct = Math.min(1, salt / goal);
  return (
    <Card>
      <SectionHeader title="Sodium Intake" />
      <Pressable onPress={onPress} style={({ pressed }) => [{ paddingHorizontal: 14, paddingBottom: 14 }, pressed && { opacity: 0.6 }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Icon name="salt" size={21} color={p.textDim} />
          <Text style={{ color: p.text, fontSize: 16, flex: 1 }}>Salt</Text>
          <Text style={{ fontSize: 14, color: SALT_WHITE, fontVariant: ['tabular-nums'] }}>
            <Text style={{ fontFamily: fonts.numHeavy, fontSize: 20 }}>{saltNum(salt)}</Text>
            <Text style={{ color: p.text }}>{` ${SALT_UNIT}`}</Text>
          </Text>
        </View>
        <ProgressBar pct={pct} color={SALT_WHITE} track={p.surface2} style={{ marginTop: 12 }} />
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 }}>
          <Text style={{ color: p.textDim, fontSize: 13 }}>{`${fmtSalt(salt)} logged`}</Text>
          <Text style={{ color: p.textDim, fontSize: 13 }}>{`Goal ${fmtSalt(goal)}`}</Text>
        </View>
      </Pressable>
    </Card>
  );
}

/** Free-text day notes. The journal shows the note read-only (the box grows to
 *  fit the full text); tapping it opens a card-modal editor with a Save button
 *  pinned above the keyboard. The text is only surfaced when building
 *  AI-insights prompts. */
function NotesSection({ dk }: { dk: string }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  // Primitive selector: re-renders only when this day's note text changes.
  const note = useStore((s) => s.state.days[dk]?.notes || '');
  return (
    <Card>
      <SectionHeader title="Notes" />
      <View style={{ paddingHorizontal: 14, paddingBottom: 14 }}>
        <Pressable
          onPress={() => openSheet((c) => <NotesSheet dk={dk} controls={c} />)}
          style={({ pressed }) => [
            { backgroundColor: p.surface2, borderColor: p.border, borderWidth: 1, borderRadius: radius.control, padding: 12, minHeight: 90 },
            pressed && { opacity: 0.6 },
          ]}
        >
          <Text style={{ fontSize: 15, lineHeight: 21, color: note ? p.text : p.textDim }}>
            {note || 'Write anything about your health or experiences today.'}
          </Text>
        </Pressable>
      </View>
    </Card>
  );
}

/** Card-modal note editor. Save (pinned above the keyboard, next to the
 *  standard minimize-keyboard chevron) commits the draft and closes. */
function NotesSheet({ dk, controls }: { dk: string; controls: SheetControls }) {
  const p = usePalette();
  const [text, setText] = useState(() => getState().days[dk]?.notes || '');
  const save_ = () => {
    const d = ensureDay(dk);
    if ((d.notes || '') !== text) { d.notes = text; save(); }
    controls.close();
  };
  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 16 }}>{`Notes for ${fmtDateLong(dk)}`}</Text>
      <TextInput
        value={text}
        onChangeText={setText}
        multiline
        keyboardAppearance="dark"
        placeholder="Write anything about your health or experiences today."
        placeholderTextColor={p.textDim}
        style={{ backgroundColor: p.surface2, borderColor: p.border, borderWidth: 1, borderRadius: radius.control, padding: 12, fontSize: 15, lineHeight: 21, color: p.text, minHeight: 180, textAlignVertical: 'top' }}
      />
      <SheetFooter>
        <DaySaveButton dk={dk} title="Save" onPress={save_} />
      </SheetFooter>
    </View>
  );
}


/**
 * "Log your sleep" and "Log an activity", reachable from outside this file.
 *
 * The sleep editor is deliberately module-private (it writes through on change
 * and has no Save of its own), so the pacing budget's one Todo row cannot open
 * it directly. This is the seam: one exported function, so the Todo lands on
 * exactly the card the Journal's own "+ Add" lands on rather than a second
 * copy of it that could drift.
 */
export function openSleepAdd(openSheet: OpenSheet, dk: string, canHealth = health().available) {
  return canHealth
    ? openSheet(() => <SleepImportSheet dk={dk} />, { fitContent: true })
    : openSheet((c) => <SleepEditSheet dk={dk} controls={c} add />, { fitContent: true });
}



function SleepSection({ dk }: { dk: string }) {
  const p = usePalette();
  const state = useStateWhen((s) => [fp(s.days[dk]?.sleep), todayKey()]);
  const { openSheet } = useSheets();
  const sleep = state.days[dk]?.sleep || { bed: '', wake: '' };
  const hasData = !!(sleep.bed && sleep.wake);
  const canHealth = health().available;

  // Empty night: the whole row is the add affordance (chevron on the right),
  // opening a mini card that looks the night up in the health store and always
  // offers manual entry — the same shape as "+ Add activity"'s import card.
  // Without a health store there's nothing to look up, so it opens the editor.
  const openAdd = () => openSleepAdd(openSheet, dk, canHealth);

  return (
    <Card>
      <SectionHeader title="Sleep" />
      <View style={{ paddingHorizontal: 14, paddingBottom: 14 }}>
        {hasData ? (
          // No edit button here: the card opens the sleep report, which carries
          // the edit pencil in its action pill. Two routes to the same editor
          // from one card is one too many.
          <SleepGrade dk={dk} sleep={sleep} />
        ) : (
          <Pressable
            onPress={openAdd}
            style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', gap: 8 }, pressed && { opacity: 0.6 }]}
          >
            <View style={{ flex: 1, flexDirection: 'row', alignItems: 'flex-start', gap: 10, backgroundColor: p.surface2, borderRadius: radius.control, padding: 12 }}>
              <Text style={{ flex: 1, color: p.textDim, fontSize: 13, lineHeight: 18 }}>
                {dk !== todayKey()
                  // A past night is never still "on its way" from the health
                  // store, so don't tell them to check back — it just wasn't
                  // recorded. Adding/editing stays open either way.
                  ? 'No sleep was recorded for this day. Add it here.'
                  : canHealth
                    ? `Waiting for last night’s sleep from ${healthAppName()}. It can take a while after you wake for the data to be ready. Check back, or enter it yourself.`
                    : 'Enter last night’s sleep details.'}
              </Text>
            </View>
            <Icon name="chevronRight" size={18} color={p.textDim} />
          </Pressable>
        )}
      </View>
    </Card>
  );
}

/** Mini "add sleep" card: looks last night up in the health store (tap the
 *  result to confirm the window before it's written) and always leaves a manual
 *  path in the footer. Same pattern as the reading / workout import cards. */
function SleepImportSheet({ dk }: { dk: string }) {
  const p = usePalette();
  const toast = useToast();
  const { openSheet } = useSheets();
  const [loading, setLoading] = useState(true);
  const [found, setFound] = useState<SleepImport | null>(null);
  React.useEffect(() => {
    let alive = true;
    health().readSleep(dk)
      .then((s) => { if (alive) setFound(s); })
      .catch(() => { /* graceful — falls through to the empty state */ })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [dk]);
  const openManual = () => openSheet((c) => <SleepEditSheet dk={dk} controls={c} add />, { fitContent: true });
  // A past night is settled: the health store either has it or never will, so
  // the copy drops the "still on its way, check back" framing.
  const past = dk !== todayKey();
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 4 }}>Add sleep</Text>
      <Text style={{ color: p.textDim, fontSize: 14, marginBottom: 16 }}>{`Import ${past ? 'this night' : 'last night'} from ${healthAppName()}, or enter it manually.`}</Text>
      {loading ? (
        <View style={{ alignItems: 'center', paddingVertical: 30, gap: 12 }}>
          <ActivityIndicator color={p.accent} />
          <Text style={{ color: p.textDim, fontSize: 14 }}>{`Getting sleep from ${healthAppName()}…`}</Text>
        </View>
      ) : !found ? (
        <Muted>{past
          ? `No sleep was recorded in ${healthAppName()} for this night. Enter it manually below.`
          : `No sleep in ${healthAppName()} for this night yet. It can take a while after you wake for the data to be ready. Check back, or enter it manually below.`}</Muted>
      ) : (
        <Pressable
          // Even when found, the window is confirmed before it's written.
          onPress={() => openSheet((c) => <SleepConfirmSheet dk={dk} data={found} controls={c} onDone={() => toast('Sleep saved')} />)}
          style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14 }, pressed && { opacity: 0.5 }]}
        >
          <Icon name="moon" size={22} color={p.accent} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: p.text, fontSize: 17, fontWeight: '600' }}>{`${fmtTime12(found.bed)} – ${fmtTime12(found.wake)}`}</Text>
            <Text style={{ color: p.textDim, fontSize: 13, marginTop: 1 }}>
              {found.minutesAsleep > 0 ? `${fmtMin(found.minutesAsleep)} asleep${found.interrupted ? ', interrupted' : ''}` : healthAppName()}
            </Text>
          </View>
          <Icon name="chevronRight" size={20} color={p.textDim} />
        </Pressable>
      )}
      <SheetFooter>
        <Button title="Enter manually" variant="default" onPress={openManual} />
      </SheetFooter>
    </View>
  );
}

/** Why the night graded the way it did — shown under the divider when there's
 *  something worth flagging (short/interrupted night, elevated overnight HR). */
function sleepNote(days: DaysMap, dk: string, hrs: number | null, interrupted: boolean, hrLow: number | null): string | null {
  const reasons: string[] = [];
  if (hrs != null && hrs < 7) reasons.push(hrs < 5 ? 'very short duration' : 'short duration');
  if (interrupted) reasons.push('interrupted sleep');
  const typical = typicalOvernightLow(days, dk);
  if (hrLow != null && typical != null && hrLow >= typical + 5) {
    reasons.push(`elevated overnight HR (${hrLow} bpm vs ${Math.round(typical)} typical)`);
  }
  if (!reasons.length) return null;
  const joined = reasons.length > 1 ? `${reasons.slice(0, -1).join(', ')} and ${reasons[reasons.length - 1]}` : reasons[0];
  return joined.charAt(0).toUpperCase() + joined.slice(1) + '.';
}

/** Graded summary of a night with data: grade chip, hours asleep, stage bar.
 *  Tapping it opens the full sleep report (`SleepReport.tsx`) — the card itself
 *  is unchanged apart from the chevron that says so. The report's action-pill
 *  pencil is the ONLY route to the editor for a night with data. */
function SleepGrade({ dk, sleep }: { dk: string; sleep: { bed: string; wake: string; quality?: string; hrLow?: string | number; hrHigh?: string | number; stages?: SleepStages } }) {
  const p = usePalette();
  // The grade and its note compare this night with others (the usual
  // overnight low), so any day write is a reason to look again; the profile
  // carries the CPAP and pacemaker switches the grade reads.
  const state = useStateWhen((s) => [s.days, fp(s.profile)]);
  const { openSheet } = useSheets();
  const openEdit = () => openSheet((c) => <SleepEditSheet dk={dk} controls={c} />, { fitContent: true });
  const openReport = () => openSheet(() => <SleepReportSheet dk={dk} />, { action: { icon: 'edit', onPress: openEdit } });
  const grade = sleepGrade(state.days, dk, profileCtx(state.profile));
  // Stages only count when they still describe the recorded window — after a
  // hand-corrected bed/wake they don't, and duration comes from the times.
  const stages = stagesForWindow(sleep as SleepRecord);
  const asleepMin = stages ? stages.deep + stages.rem + stages.core : null;
  const hrs = asleepMin != null ? asleepMin / 60 : sleepHours(state.days, dk);
  const color = grade ? SCORE_COLORS[grade] : p.textDim;
  const interrupted = sleep.quality === 'interrupted';
  // The note explains the GRADE, so it reads the flag as graded (a CPAP's brief
  // wakes cost nothing); the window line below still says what was recorded.
  const gradedInterrupted = sleepInterruption(sleep as SleepRecord, profileCtx(state.profile)).interrupted;
  const hrLowN = parseFloat(String(sleep.hrLow ?? ''));
  const note = sleepNote(state.days as never, dk, hrs, gradedInterrupted, Number.isFinite(hrLowN) ? hrLowN : null);
  const hrRange = sleep.hrLow != null && sleep.hrLow !== '' && sleep.hrHigh != null && sleep.hrHigh !== ''
    ? `${sleep.hrLow}–${sleep.hrHigh} bpm`
    : sleep.hrLow != null && sleep.hrLow !== '' ? `${sleep.hrLow} bpm low` : null;
  return (
    <Pressable
      onPress={openReport}
      style={({ pressed }) => [{ borderWidth: 1, borderRadius: radius.card, padding: 14, marginBottom: 2, backgroundColor: p.surface2, borderColor: p.border }, pressed && { opacity: 0.6 }]}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={{ flex: 1, fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, color: p.textDim, fontWeight: '700' }}>Last night</Text>
        {grade ? (
          <View style={{ backgroundColor: color, paddingHorizontal: 11, paddingVertical: 4, borderRadius: 999 }}>
            <Text style={{ color: '#fff', fontSize: 12, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.4 }}>{GRADE_LABEL[grade]}</Text>
          </View>
        ) : null}
        <Icon name="chevronRight" size={18} color={p.textDim} />
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'baseline', marginTop: 6 }}>
        <Text style={{ fontSize: 38, fontFamily: fonts.numHeavy, color: p.text, fontVariant: ['tabular-nums'] }}>{hrs != null ? hrs.toFixed(1) : '–'}</Text>
        <Text style={{ fontSize: 16, fontWeight: '700', color: p.textDim, marginLeft: 6 }}>hrs asleep</Text>
      </View>
      <Text style={{ fontSize: 13, color: p.textDim, marginTop: 4 }}>
        {`${fmtTime12(sleep.bed)} → ${fmtTime12(sleep.wake)}`}
        {interrupted ? ' · Interrupted' : ''}
        {hrRange ? ` · HR ${hrRange}` : ''}
      </Text>
      {stages ? <StageBar stages={stages} /> : null}
      {note ? (
        <>
          <View style={{ height: 1, backgroundColor: p.border, marginTop: 14 }} />
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start', marginTop: 12 }}>
            <View style={{ marginTop: 1 }}><Icon name="info" size={15} color={color} /></View>
            <Text style={{ flex: 1, fontSize: 13, lineHeight: 18, color: p.textDim }}>{note}</Text>
          </View>
        </>
      ) : null}
    </Pressable>
  );
}

type SleepShape = { bed: string; wake: string; quality?: string; hrLow?: string | number; hrHigh?: string | number };

/** An overnight heart rate, written through when the field is left (these
 *  fields have no Save). */
function SleepHrField({ label, initial, onCommit }: { label: string; initial: unknown; onCommit: (v: string) => void }) {
  const [text, setText] = useState(initial != null ? String(initial) : '');
  return <TextField label={label} unit="bpm" value={text} onChange={setText} onBlur={() => onCommit(text)} keyboardType="decimal-pad" />;
}

/** Bed/wake/quality/HR inputs — shared by the inline manual editor and the edit sheet. */
function SleepEditFields({ dk, sleep }: { dk: string; sleep: SleepShape }) {
  const setField = (field: string, v: string) => {
    const s = ensureDay(dk).sleep;
    const prevBed = s.bed;
    const fields = s as never as Record<string, unknown>;
    // A corrected import is the user's night now; Health must not replace it.
    // Compared first: the HR fields commit on blur, changed or not.
    if (s.imported && String(fields[field] ?? '') !== v) s.edited = true;
    fields[field] = v;
    // Correcting the window KEEPS the overnight series: it was measured, and
    // the times are what was wrong. The curve is stored as offsets from bed,
    // so a new bedtime shifts every point by the same amount (lossless — what
    // now falls outside bed → wake is hidden at read time, not deleted, so
    // moving a time back restores the night). With a hypnogram the stage
    // minutes are re-summed over the new window; without one, a breakdown
    // that no longer spans it (watch off half the night) is dropped rather
    // than reported against times that contradict it.
    if (field === 'bed' || field === 'wake') {
      let series = getSleepSeries(dk);
      const shift = field === 'bed' ? bedShiftSec(prevBed, v) : null;
      if (series && shift) {
        series = rebaseNight(series, shift);
        storeSleepSeries(dk, { hrSeries: series.sampledHr, respSeries: series.sampledResp, spans: series.stageSpans });
      }
      const hrs = sleepHours({ [dk]: { sleep: s } as never }, dk);
      if (series?.stageSpans?.length && hrs != null) {
        const spans = clipNight(series, hrs * 3600).stageSpans || [];
        if (spans.length) s.stages = stagesFromSpans(spans);
      }
      if (s.stages && !stagesForWindow(s)) delete s.stages;
    }
    save();
    // These fields write through, so there is no Save to count. A night is
    // logged once it holds both ends; the ping is capped per day, so the rest of
    // the edits that follow cost nothing.
    if ((field === 'bed' || field === 'wake') && s.bed && s.wake) pingLogged('sleep');
  };
  return (
    <>
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <View style={{ flex: 1 }}><TimeField label="Bed (last night)" value={sleep.bed} onChange={(v) => setField('bed', v)} /></View>
        <View style={{ flex: 1 }}><TimeField label="Woke (this morning)" value={sleep.wake} onChange={(v) => setField('wake', v)} /></View>
      </View>
      <Segmented options={[{ val: 'good', label: 'Good sleep' }, { val: 'interrupted', label: 'Interrupted' }]} value={(sleep.quality as 'good' | 'interrupted') || 'good'} onChange={(v) => setField('quality', v)} style={{ marginBottom: 12 }} />
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <SleepHrField label="HR low" initial={sleep.hrLow} onCommit={(v) => setField('hrLow', v)} />
        <SleepHrField label="HR high" initial={sleep.hrHigh} onCommit={(v) => setField('hrHigh', v)} />
      </View>
    </>
  );
}

/** Card-modal editor for a night — opened from the sleep report's pencil, and
 *  with `add` from the import card's "Enter manually". Fields write straight through
 *  on change, so Done only dismisses. */
function SleepEditSheet({ dk, controls, add }: { dk: string; controls: SheetControls; add?: boolean }) {
  const p = usePalette();
  const state = useStateWhen((s) => [fp(s.days[dk]?.sleep)]);
  const sleep = state.days[dk]?.sleep || { bed: '', wake: '' };
  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 16 }}>{add ? 'Enter sleep details' : 'Edit sleep details'}</Text>
      {/* These fields write through on change, so there is no Save to re-dress
          in the back-dated treatment — the warning has to be its own line. */}
      <PastDayNotice dk={dk} text={`You're editing the night logged under ${fmtDateLong(dk)}, not last night.`} />
      <SleepEditFields dk={dk} sleep={sleep} />
      <SheetFooter>
        {/* Stacked on the import card, Done dismisses both — the night is
            already saved, so there's nothing to come back to underneath. */}
        <Pressable onPress={add ? controls.closeAll : controls.close} style={({ pressed }) => [{ flex: 1, borderRadius: radius.control, backgroundColor: p.accent, paddingVertical: 13, alignItems: 'center' }, pressed && { opacity: 0.7 }]}>
          <Text style={{ color: '#fff', fontSize: 16, fontWeight: '600' }}>Done</Text>
        </Pressable>
      </SheetFooter>
    </View>
  );
}

function LoggedSection({ title, dk, arr, onAdd, addLabel, onOpen, showValue, showTime, showPeriod }: {
  title: string; dk: string; arr: 'meds' | 'symptoms';
  onAdd: () => void; addLabel: string; onOpen: (r: never) => void; showValue?: boolean; showTime?: boolean; showPeriod?: boolean;
}) {
  const state = useStateWhen((s) => [fp(s.days[dk]?.[arr]), s.customTypes, s.hiddenTypes]);
  const typeMap = typesFor(state, arr);
  const p = usePalette();
  const list = sortByTime(state.days[dk]?.[arr] || []);
  return (
    <Card>
      <SectionHeader title={title} />
      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
        {list.map((m) => {
          const def = typeMap[m.type];
          if (!def) return null;
          const value = showValue ? summarizeFields(def as never, m) : '';
          // A symptom that has ended says so on its own line rather than in the
          // pill, which would fight the label for the row's width.
          const end = (m.endTime as string) || '';
          const ran = end ? minsBetween(m.time as string, end) : null;
          const sub = end ? `Ended ${fmtTime12(end)}${ran ? ` (${fmtDuration(ran)})` : ''}` : undefined;
          return (
            <Row key={m.id} icon={def.icon as never} title={def.label} sub={sub}
              right={<View style={{ flexDirection: 'row', alignItems: 'center' }}>
                {value ? <Text style={{ color: p.text, fontWeight: '600' }}>{value}</Text> : null}
                {showTime && m.time ? <Pill text={fmtTime12(m.time as string)} /> : null}
                {showPeriod && m.time ? <Pill text={periodOf(m.time as string)} /> : null}
              </View>}
              onPress={() => onOpen(m as never)} />
          );
        })}
        <View style={{ marginTop: 6 }}><AddDashButton onPress={onAdd} label={addLabel} /></View>
      </View>
    </Card>
  );
}

/** Each logged trigger is its own row: its time, and a tap that reopens its
 *  card (the note is read there, not under the row). Triggers from before they carried either sit in no log and keep the
 *  plain row with its own remove. */
function TriggerSection({ dk, onAdd, onOpen }: { dk: string; onAdd: () => void; onOpen: (logId: string, count: number) => void }) {
  const p = usePalette();
  const state = useStateWhen((s) => [fp(s.days[dk]?.food?.triggers), fp(s.days[dk]?.food?.triggerLogs), s.customTypes, s.hiddenTypes]);
  const trigTypes = typesFor(state, 'triggers');
  const food = state.days[dk]?.food;
  const groups = sortedTriggerLogs(food)
    .map((l) => ({ log: l, labels: l.types.filter((t) => trigTypes[t]).map((t) => trigTypes[t].label) }))
    .filter((g) => g.labels.length);
  const loose = ungroupedTriggers(food).filter((k) => trigTypes[k]);
  return (
    <Card>
      <SectionHeader title="Triggers" />
      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
        {groups.map(({ log, labels }) => (
          <Row key={log.id} icon="alert" title={labels.join(', ')}
            right={log.time ? <Pill text={fmtTime12(log.time)} /> : undefined}
            onPress={() => onOpen(log.id, labels.length)} />
        ))}
        {loose.map((k) => (
          <Row key={k} icon="alert" title={trigTypes[k].label} right={<Pressable onPress={() => { delete ensureDay(dk).food.triggers[k]; save(); }} hitSlop={8}><Icon name="x" size={18} color={p.textDim} /></Pressable>} />
        ))}
        <View style={{ marginTop: 6 }}><AddDashButton onPress={onAdd} label="+ Add trigger" /></View>
      </View>
    </Card>
  );
}
