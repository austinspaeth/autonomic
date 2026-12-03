/**
 * In-app guided POTS stand test with a Bluetooth strap — the phone twin of
 * the watch companion's StandTestController/StandTestViews, wearing the same
 * dial and stacked prompt cards as the hand-entered test (./StandDial), minus
 * the cards that ask for a number: the strap is the one typing.
 *
 * intro → get ready (strap connects; Start gated on it) → lying 5:00 (grey
 * arc; "End rest step early") → stand prompt card (buzz; "I'm standing" or a
 * 15 s auto-start) → standing 10:00 (red arc, live Δ; "Finish test early"
 * flags endedEarly) → the results card, which replaces this one. The 1 Hz series records only fresh
 * strap samples (sensor gaps leave gaps — no fake data). Beside it the test
 * keeps every RR interval the strap sends, with its arrival time, and a log of
 * how each step ended and when the strap dropped out (lib/pots/standCapture):
 * the raw material for the partner export (lib/pots/standExport). The clock derives
 * from the wall clock and is also driven from BLE sample arrivals, so a
 * backgrounded phone keeps honest time exactly like the HRV session.
 */
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { playTone } from '../../lib/tone';
import { AppState, Text, View, type TextInputInstance } from 'react-native';
import { useScreenAwake } from '../../lib/screenAwake';
import { SheetControls, SheetFooter, useSheets } from '../../components/Sheet';
import { Button } from '../../components/ui';
import { TextField } from '../../components/Field';
import { BpTally } from '../../components/BpTally';
import type { Bp } from '../../lib/pots/manual';
import { fonts, usePalette, GRADE_COLORS } from '../../theme';
import { ble } from '../../lib/ble/manager';
import { buildStandTestFields, restingBaseline, type HrPoint } from '../../lib/pots/live';
import { addBeats, emptyBeatLog, STAND_PROTOCOL, type StandEvent, type StandEventKind } from '../../lib/pots/standCapture';
import { beatQuality, timeBeats } from '../../lib/pots/standHrv';
import { computeScores, profileCtx } from '../../lib/scoring';
import { getState } from '../../store/store';
import { pingPots } from '../../store/ping';
import { ageFromBirthday, keyOf, pad, uid } from '../../lib/dates';
import type { Entry } from '../../lib/types';
import {
  completionBuzz, deltaColor, fmtCountdown, PotsResultsSheet, signedDelta, Stat, stageBuzz, useStrapHr,
} from './common';
import {
  Body, Dial, DIAL, PauseMark, Prompt, PromptTitle, SKIP_MS, StandCard, StandIntro, type IntroStep,
} from './StandDial';

const REST_SEC = STAND_PROTOCOL.restSec;
const PROMPT_SEC = STAND_PROTOCOL.promptSec;
const STAND_SEC = STAND_PROTOCOL.standSec;
/** Halfway through the stand: a dot on the dial, and the optional mid-stand
 *  blood pressure. */
const MID_STAND_MIN = 5;
/** A blood pressure card left unanswered this long closes on its own and the
 *  reading counts as missed: past it, it is no longer a reading at that mark. */
const BP_WINDOW_MS = 2 * 60 * 1000;
/** The dial's dots: stand up and the end, plus halfway through the stand when
 *  blood pressure is on (the only reason anything happens there). */
const STOPS_PLAIN = [REST_SEC / 60, (REST_SEC + STAND_SEC) / 60];
const STOPS_BP = [REST_SEC / 60, REST_SEC / 60 + MID_STAND_MIN, (REST_SEC + STAND_SEC) / 60];

/** `bpRest` / `bpEnd`: waiting on the optional blood pressure, before standing
 *  and once the stand has run out. The clock is held in both. */
type Stage = 'intro' | 'setup' | 'resting' | 'bpRest' | 'prompt' | 'standing' | 'bpEnd' | 'done';
type CardKind = 'settle' | 'stand' | 'bp';

/** The steps, which change with the blood pressure option: three readings
 *  to enter, so "nothing to enter" is no longer true. */
const introSteps = (withBp: boolean): IntroStep[] => (withBp ? [
  { title: 'Lie still', time: '5 min', sub: 'Rest while your strap sets your baseline.' },
  { title: 'Blood pressure', time: 'Lying', sub: 'Stay lying down while you measure.' },
  { title: 'Stand up', time: 'Standing', sub: 'Stay still. No walking or leaning.' },
  { title: 'Blood pressure', time: 'At 5 min', sub: 'Keep standing while you measure. The test keeps running.' },
  { title: 'Blood pressure', time: 'At 10 min', sub: 'Keep standing while you measure. This is the last one.' },
] : [
  { title: 'Lie still', time: '5 min', sub: 'Rest while your strap sets your baseline.' },
  { title: 'Stand up', time: '10 min', sub: 'Stay still. No walking or leaning.' },
  { title: 'Nothing to enter', time: 'Live', sub: 'Your strap records your heart rate the whole way through.' },
]);

/** The blood pressure entered so far, lying down then 5 and 10 minutes in. */
function BpRow({ log }: { log: { rest?: Bp; [min: number]: Bp | undefined } }) {
  return (
    <BpTally
      title="Blood pressure"
      slots={[
        { label: 'Lying', ...log.rest },
        { label: `${MID_STAND_MIN} min`, ...log[MID_STAND_MIN] },
        { label: `${STAND_SEC / 60} min`, ...log[STAND_SEC / 60] },
      ]}
    />
  );
}

/** A blood pressure asked for mid-test: `mark` is null for the lying-down one.
 *  Skippable, since a cuff that will not read must not hold the test hostage. */
function BpCard({ mark, onSave }: { mark: number | null; onSave: (bp: Bp | null) => void }) {
  const p = usePalette();
  const [sys, setSys] = useState('');
  const [dia, setDia] = useState('');
  const ref = useRef<TextInputInstance>(null);
  const diaRef = useRef<TextInputInstance>(null);
  useEffect(() => {
    const id = setTimeout(() => ref.current?.focus(), 500);
    return () => clearTimeout(id);
  }, []);
  // Whatever they typed is kept: the cuff's number is theirs to enter, and a
  // plausibility check here would refuse readings from people whose pressure
  // is the reason they are taking this test. Both boxes, digits only.
  const bp: Bp | null = sys && dia ? { sys: +sys, dia: +dia } : null;
  return (
    <View>
      {mark != null ? (
        <Text style={{ color: p.accent, fontSize: 12, fontWeight: '700', letterSpacing: 1.4, textTransform: 'uppercase', marginBottom: 8 }}>
          {`${mark} minutes standing`}
        </Text>
      ) : null}
      <PromptTitle>Take your blood pressure</PromptTitle>
      <Body>{mark == null ? 'Stay lying down while you measure.' : mark >= STAND_SEC / 60 ? 'Keep standing while you measure. This is the last one.' : 'Keep standing while you measure. The test keeps running.'}</Body>
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <TextField
          label="Systolic" value={sys} keyboardType="numeric" inputRef={ref}
          // Three digits is a whole systolic (two-digit ones are rare), so
          // move on to diastolic without a tap.
          onChange={(v) => { setSys(v); if (v.length === 3 && sys.length < 3) diaRef.current?.focus(); }}
        />
        <TextField label="Diastolic" value={dia} onChange={setDia} keyboardType="numeric" inputRef={diaRef} />
      </View>
      <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
        <Button title="Skip" variant="default" onPress={() => onSave(null)} />
        <Button title="Save" variant="primary" disabled={!bp} onPress={() => { if (bp) onSave(bp); }} />
      </View>
    </View>
  );
}

interface ConnBus { subscribe: (f: () => void) => () => void; get: () => boolean }

/** The card over the idle dial. Start waits for the strap: a 15 minute test
 *  must not begin before it answers. */
function SettleCard({ conn, onStart }: { conn: ConnBus; onStart: () => void }) {
  const connected = useSyncExternalStore(conn.subscribe, conn.get);
  return (
    <View>
      <PromptTitle>Lie down and get settled</PromptTitle>
      <Body>Put your strap on and lie flat with your phone in reach. Tap start once you are comfortable.</Body>
      <Text style={{ color: connected ? GRADE_COLORS.good : GRADE_COLORS.ok, fontWeight: '600', marginBottom: 14 }}>
        {connected ? '✓ Strap connected' : 'Connecting to strap…'}
      </Text>
      <View style={{ flexDirection: 'row' }}>
        <Button title="Start test" variant="primary" onPress={onStart} disabled={!connected} />
      </View>
    </View>
  );
}

export function StandTestSession({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  useScreenAwake();

  const [stage, setStage] = useState<Stage>('intro');
  const [delta, setDelta] = useState<number | null>(null);
  const [peakDelta, setPeakDelta] = useState<number | null>(null);
  /** The prompt the test is waiting on, and whether its card is on screen. */
  const [card, setCard] = useState<CardKind | null>(null);
  const [cardUp, setCardUp] = useState(false);
  /** The rest cut short: the arc catches up from here while the card rises. */
  const [skip, setSkip] = useState<{ from: number; at: number } | null>(null);
  const [, setTick] = useState(0);
  /** The intro's "also take blood pressure" box. */
  const [withBp, setWithBp] = useState(false);
  const withBpRef = useRef(false);
  withBpRef.current = withBp;
  const bpRestRef = useRef<Bp | null>(null);
  const bpMarksRef = useRef<{ min: number; sys: number; dia: number }[]>([]);
  /** What the row under the stats shows, as each reading is entered. */
  const [bpLog, setBpLog] = useState<{ rest?: Bp; [min: number]: Bp | undefined }>({});
  /** Which blood pressure the open card is for (null = lying down). */
  const bpMarkRef = useRef<number | null>(null);
  const askedMidRef = useRef(false);
  /** Counts blood pressure asks, so a cutoff only ever closes its own card. */
  const bpAskRef = useRef(0);
  const bpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Set when the stand ran out and the last blood pressure is being taken:
   *  the test's end is that moment, not whenever the card is answered. */
  const endTRef = useRef<number | null>(null);
  const endNotedRef = useRef(false);
  const toneDoneRef = useRef(false);

  const stageRef = useRef<Stage>('intro');
  const finishedRef = useRef(false);
  const testStartRef = useRef(0);      // ms epoch of Start
  const stageStartRef = useRef(0);     // ms epoch of the current stage's entry
  const seriesRef = useRef<HrPoint[]>([]);
  const lastTRef = useRef(0);          // last test-second a sample was recorded at
  const restSecondsRef = useRef(0);
  const standAtRef = useRef<number | null>(null);
  const baselineRef = useRef<number | null>(null);
  const peakDeltaRef = useRef(0);
  const buzzedRef = useRef<{ 30: boolean; 50: boolean }>({ 30: false, 50: false });
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const beatsRef = useRef(emptyBeatLog());
  const eventsRef = useRef<StandEvent[]>([]);
  /** The strap dropped mid-test: the next beats begin a new stretch. */
  const restartRef = useRef(false);
  const upToken = useRef(0);
  const closeCard = useRef<(() => void) | null>(null);

  const clock = () => Date.now();
  const setStageBoth = (s: Stage) => { stageRef.current = s; setStage(s); stageStartRef.current = clock(); };
  const testElapsedNow = () => Math.round((clock() - testStartRef.current) / 1000);
  const stageElapsedNow = () => (clock() - stageStartRef.current) / 1000;
  // `bpEnd` is past the test's end: the last blood pressure is being typed in,
  // and nothing the strap sends then belongs to the test (beats, or a
  // disconnect logged after the end event and read as the test's end).
  const running = () => testStartRef.current > 0 && !finishedRef.current && stageRef.current !== 'bpEnd';
  const note = (kind: StandEventKind, how?: string) => {
    eventsRef.current.push({ t: Math.max(0, clock() - testStartRef.current), kind, ...(how ? { how } : null) });
  };

  // The prompt cards are built once when they open, so they reach the test
  // through a ref that always holds this render's handlers.
  const act = useRef<{ begin: () => void; standing: () => void; bp: (bp: Bp | null) => void }>({ begin: () => {}, standing: () => {}, bp: () => {} });

  /** Raise the blood pressure card for `bpMarkRef`, with its two-minute
   *  cutoff: unanswered by then, it closes and counts as skipped. */
  function askBp() {
    const ask = ++bpAskRef.current;
    if (bpTimerRef.current) clearTimeout(bpTimerRef.current);
    bpTimerRef.current = setTimeout(() => {
      if (bpAskRef.current !== ask || finishedRef.current) return;
      closeCard.current?.();
      act.current.bp(null);
    }, BP_WINDOW_MS);
    raise('bp');
  }

  function raise(kind: CardKind) {
    const token = ++upToken.current;
    setCard(kind);
    setCardUp(true);
    // Every card that comes up is felt, whatever raised it.
    stageBuzz();
    openSheet((c) => {
      closeCard.current = c.close;
      return (
        <Prompt onGone={() => { if (upToken.current === token) { setCardUp(false); closeCard.current = null; } }}>
          {kind === 'settle'
            ? <SettleCard conn={conn.current} onStart={() => { act.current.begin(); c.close(); }} />
            : kind === 'bp'
              ? <BpCard mark={bpMarkRef.current} onSave={(bp) => { act.current.bp(bp); c.close(); }} />
              : <StandCard onStanding={() => { act.current.standing(); c.close(); }} />}
        </Prompt>
      );
    }, { fitContent: true });
  }

  const enterPrompt = () => {
    if (stageRef.current !== 'resting') return;
    const at = Math.min(REST_SEC, stageElapsedNow());
    if (at < REST_SEC) setSkip({ from: at, at: Date.now() });
    note('rest_end', at < REST_SEC ? 'skipped' : 'completed');
    baselineRef.current = restingBaseline(seriesRef.current, testElapsedNow());
    // The rest is over: the one cue in this test that has to be heard.
    playTone();
    if (withBpRef.current) {
      // Lying-down blood pressure first; standing waits for it.
      bpMarkRef.current = null;
      setStageBoth('bpRest');
      askBp();
      return;
    }
    setStageBoth('prompt');
    raise('stand');
  };

  const enterStanding = (how: 'tapped' | 'auto' = 'tapped') => {
    if (stageRef.current !== 'prompt') return;
    note('stand', how);
    standAtRef.current = testElapsedNow();
    peakDeltaRef.current = 0;
    setCard(null);
    // The 15 s auto-start gets here with the card still up.
    closeCard.current?.();
    setStageBoth('standing');
  };

  /** The stand ran out with blood pressure on: the test ENDS now (event, end
   *  time, tone) and the last reading is asked for before the results. */
  const endForBp = () => {
    if (finishedRef.current || stageRef.current === 'bpEnd') return;
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    note('end', 'completed');
    endNotedRef.current = true;
    endTRef.current = testElapsedNow();
    completionBuzz();
    playTone();
    toneDoneRef.current = true;
    // A mid-stand card still waiting is overtaken by this one.
    closeCard.current?.();
    bpMarkRef.current = STAND_SEC / 60;
    setStageBoth('bpEnd');
    askBp();
  };

  const finish = (early: boolean) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    if (timerRef.current) clearInterval(timerRef.current);
    if (!endNotedRef.current) {
      note('end', early ? 'early' : 'completed');
      completionBuzz();
    }
    // Ended by hand, the person already knows; the tone is for a test that ran out.
    if (!early && !toneDoneRef.current) playTone();
    const startDate = new Date(testStartRef.current);
    const profile = getState().profile;
    const fields = buildStandTestFields({
      series: seriesRef.current,
      baseline: baselineRef.current,
      standAt: standAtRef.current,
      endT: endTRef.current ?? testElapsedNow(),
      restSeconds: restSecondsRef.current,
      endedEarly: early,
      age: ageFromBirthday(profile?.birthday),
      sex: profile?.sex as string | undefined,
    });
    const strapName = getState().settings.lastBleDeviceName;
    const events = eventsRef.current;
    const endMs = events[events.length - 1].t;
    const at = (kind: StandEventKind) => events.find((e) => e.kind === kind);
    const restEnd = at('rest_end'), stood = at('stand');
    const dropouts = events.filter((e) => e.kind === 'disconnect').length;
    const beats = beatsRef.current;
    const quality = beats.rr.length ? beatQuality(beats, timeBeats(beats), endMs, dropouts) : null;
    const entry: Entry = {
      id: uid(),
      type: 'standTest',
      time: `${pad(startDate.getHours())}:${pad(startDate.getMinutes())}`,
      startedAt: startDate.toISOString(),
      note: '',
      source: 'polar',
      ...(strapName ? { sourceName: strapName } : {}),
      ...fields,
      // How the test actually ran, in seconds, beside how it was planned.
      ...(restEnd ? { restSec: Math.round(restEnd.t / 1000) } : null),
      ...(stood ? { standSec: Math.round((endMs - stood.t) / 1000) } : null),
      ...(restEnd?.how === 'skipped' ? { restSkipped: true } : null),
      ...(stood?.how === 'auto' ? { standAuto: true } : null),
      ...(dropouts ? { dropouts } : null),
      // The optional blood pressure, typed in: lying down, then at each mark.
      ...(bpRestRef.current ? { restSys: bpRestRef.current.sys, restDia: bpRestRef.current.dia } : null),
      ...(bpMarksRef.current.length ? { standBp: bpMarksRef.current.slice() } : null),
      // Named apart from an HRV reading's own quality stamp: a stand test is
      // not one, and nothing that grades those should pick this up.
      ...(quality ? { rrBeats: quality.beats, rrArtifactPct: quality.artifactPct, rrConfidence: quality.confidence } : null),
      sampledHr: seriesRef.current,
      standRr: beats.rr,
      standRrArr: beats.arr,
      standSeams: beats.seams,
      standEvents: events,
    };
    entry.scores = computeScores(entry, profileCtx(profile));
    // The capture is the event, not the save — the same rule the HRV pair
    // follows, and the reason a discarded result still counts as one taken.
    pingPots('stand');
    ble().disconnect().catch(() => {});
    stageRef.current = 'done';
    // The data is in hand: this card is finished with, and the report takes
    // its place.
    controls.close();
    openSheet((c) => (
      <PotsResultsSheet
        entry={entry} dayKey={keyOf(startDate)} controls={c}
        title="Stand test"
      />
    ), { hideClose: true });
  };

  // The heart of the state machine. Fired by the interval, every BLE sample,
  // and foreground returns — all wall-clock derived, so overlapping calls are
  // harmless and background time is never lost.
  const tick = () => {
    if (finishedRef.current) return;
    const st = stageRef.current;
    if (st === 'intro' || st === 'setup' || st === 'bpEnd') return;
    const testElapsed = testElapsedNow();
    const se = stageElapsedNow();
    setTick((n) => n + 1);

    const bpm = strap.freshHr();
    if (bpm != null && testElapsed > lastTRef.current) {
      lastTRef.current = testElapsed;
      seriesRef.current.push({ t: testElapsed, bpm: Math.round(bpm) });
      if (st === 'resting') restSecondsRef.current += 1;
      const base = baselineRef.current;
      if (base != null && (st === 'prompt' || st === 'standing')) {
        const d = bpm - base;
        setDelta(d);
        if (st === 'standing') {
          peakDeltaRef.current = Math.max(peakDeltaRef.current, d);
          setPeakDelta(peakDeltaRef.current);
          // Safety buzz when the rise first crosses the POTS-range marks.
          if (d >= 30 && !buzzedRef.current[30]) { buzzedRef.current[30] = true; stageBuzz(); }
          if (d >= 50 && !buzzedRef.current[50]) { buzzedRef.current[50] = true; stageBuzz(); }
        }
      }
    } else if (bpm == null && (st === 'prompt' || st === 'standing')) {
      setDelta(null); // sensor gap — never fake a delta
    }

    if (st === 'resting' && se >= REST_SEC) enterPrompt();
    // No tap — start anyway so the timing stays honest.
    else if (st === 'prompt' && se >= PROMPT_SEC) enterStanding('auto');
    else if (st === 'standing' && se >= STAND_SEC) { if (withBpRef.current) endForBp(); else finish(false); }
    else if (st === 'standing' && withBpRef.current && !askedMidRef.current && se >= MID_STAND_MIN * 60) {
      // Mid-stand blood pressure. The clock keeps running: they stay standing.
      askedMidRef.current = true;
      bpMarkRef.current = MID_STAND_MIN;
      playTone();
      askBp();
    }
  };
  const tickRef = useRef(tick);
  tickRef.current = tick;

  const strap = useStrapHr(
    (s) => {
      if (running() && s.rr.length) {
        addBeats(beatsRef.current, s.rr, clock() - testStartRef.current, restartRef.current);
        restartRef.current = false;
      }
      tickRef.current();
    },
    (up) => {
      if (!running()) return;
      note(up ? 'reconnect' : 'disconnect');
      if (!up) restartRef.current = true;
    },
  );


  // The settle card lives in another sheet; it hears about the strap here.
  const connState = useRef({ value: false, subs: new Set<() => void>() });
  const conn = useRef<ConnBus>({
    subscribe: (f) => { connState.current.subs.add(f); return () => { connState.current.subs.delete(f); }; },
    get: () => connState.current.value,
  });
  useEffect(() => {
    connState.current.value = strap.connected;
    connState.current.subs.forEach((f) => f());
  }, [strap.connected]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') tickRef.current(); });
    return () => {
      sub.remove();
      if (timerRef.current) clearInterval(timerRef.current);
      if (bpTimerRef.current) clearTimeout(bpTimerRef.current);
      ble().disconnect().catch(() => {});
    };
  }, []);

  const begin = () => {
    if (stageRef.current !== 'setup') return;
    testStartRef.current = clock();
    beatsRef.current = emptyBeatLog();
    eventsRef.current = [{ t: 0, kind: 'start' }];
    restartRef.current = false;
    setCard(null);
    setStageBoth('resting');
    timerRef.current = setInterval(() => tickRef.current(), 250);
  };
  const onBp = (bp: Bp | null) => {
    // Answered (or cut off): this ask is settled, its cutoff must not fire.
    bpAskRef.current++;
    if (bpTimerRef.current) { clearTimeout(bpTimerRef.current); bpTimerRef.current = null; }
    const mark = bpMarkRef.current;
    if (mark == null) {
      bpRestRef.current = bp;
      if (bp) setBpLog((l) => ({ ...l, rest: bp }));
      setCard(null);
      setStageBoth('prompt');
      raise('stand');
      return;
    }
    if (bp) { bpMarksRef.current.push({ min: mark, ...bp }); setBpLog((l) => ({ ...l, [mark]: bp })); }
    setCard(null);
    if (stageRef.current === 'bpEnd') finish(false);
  };
  act.current = { begin, standing: () => enterStanding('tapped'), bp: onBp };

  const toSetup = () => { setStageBoth('setup'); raise('settle'); };

  // The arc's catch-up after a rest ended early.
  useEffect(() => {
    if (!skip) return;
    const id = setInterval(() => {
      if (Date.now() - skip.at >= SKIP_MS) setSkip(null);
      else setTick((n) => n + 1);
    }, 16);
    return () => clearInterval(id);
  }, [skip]);

  /* ---------- render ---------- */

  if (stage === 'intro') {
    return (
      <StandIntro
        steps={introSteps(withBp)} onStart={toSetup}
        option={{ label: 'Also take blood pressure', sub: 'Before you stand, then at 5 and 10 minutes.', on: withBp, onToggle: () => setWithBp((v) => !v) }}
      />
    );
  }

  const se = stageElapsedNow();
  const elapsedSec = stage === 'setup' ? 0
    : stage === 'resting' ? Math.min(REST_SEC, se)
      : skip ? skip.from + (REST_SEC - skip.from) * (1 - (1 - Math.min(1, (Date.now() - skip.at) / SKIP_MS)) ** 3)
        : stage === 'prompt' || stage === 'bpRest' ? REST_SEC
          : stage === 'standing' ? REST_SEC + Math.min(STAND_SEC, se)
            : REST_SEC + STAND_SEC;
  const stops = withBp ? STOPS_BP : STOPS_PLAIN;
  const reached = skip ? 0
    : stage === 'prompt' || stage === 'bpRest' ? 1
      : stage === 'standing' ? (withBp && se >= MID_STAND_MIN * 60 ? 2 : 1)
        : stage === 'bpEnd' ? stops.length
          : 0;
  const paused = (stage === 'setup' || stage === 'prompt' || stage === 'bpRest' || stage === 'bpEnd') && !skip;
  // The sheet is always "Stand test"; what the person should be doing right
  // now is the centred line over the dial, where their eyes already are.
  const phase = stage === 'setup' ? 'Get ready'
      : stage === 'prompt' ? 'Stand up'
        : stage === 'standing' ? 'Stand still'
          : stage === 'bpRest' || stage === 'bpEnd' ? 'Blood pressure' : 'Lie still';
  const sub = stage === 'resting' ? 'We’ll buzz when it’s time to stand.'
      : stage === 'standing' ? 'Your strap is recording.'
        : stage === 'bpRest' ? 'Stay lying down while you measure.'
          : stage === 'bpEnd' ? 'Keep standing while you measure.' : '';
  const big = { color: p.text, fontSize: 50, fontFamily: fonts.numHeavy, fontVariant: ['tabular-nums' as const], lineHeight: 54 };

  return (
    <View style={{ flex: 1 }}>
      <Text style={{ fontSize: 24, fontWeight: '700', color: p.text, paddingRight: 52 }}>Stand test</Text>
      <Text style={{ fontSize: 22, fontWeight: '700', color: p.text, textAlign: 'center', marginTop: 22 }}>{phase}</Text>
      <Text style={{ color: p.textDim, fontSize: 14, marginTop: 4, minHeight: 20, textAlign: 'center' }}>{sub}</Text>
      <View style={{ alignSelf: 'center', width: DIAL, height: DIAL, marginTop: 12, alignItems: 'center', justifyContent: 'center' }}>
        <View style={{ position: 'absolute', opacity: paused ? 0.35 : 1 }}>
          <Dial stops={stops} elapsedMin={elapsedSec / 60} reached={reached} idle={stage === 'setup'} />
        </View>
        {skip ? null : paused ? <PauseMark /> : (
          <>
            <Text style={big}>{fmtCountdown(Math.ceil((stage === 'resting' ? REST_SEC : REST_SEC + STAND_SEC) - elapsedSec))}</Text>
            <Text style={{ color: p.textFaint, fontSize: 12.5, marginTop: 4 }}>{stage === 'resting' ? 'until you stand' : 'of standing left'}</Text>
          </>
        )}
      </View>

      {/* The one thing the hand-entered test cannot show: the strap, live. */}
      <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 26, marginTop: 16 }}>
        <Stat label="HR" value={strap.hr != null ? String(strap.hr) : '—'} unit="bpm" />
        <Stat label="Rise" value={delta != null ? signedDelta(delta) : '—'} unit="Δ bpm" color={deltaColor(delta, 'standDelta')} />
        <Stat label="Peak" value={peakDelta != null ? signedDelta(peakDelta) : '—'} unit="Δ bpm" color={deltaColor(peakDelta, 'standDelta')} />
      </View>
      <View style={{ minHeight: 22, marginTop: 12, alignItems: 'center' }}>
        {!strap.connected ? <Text style={{ color: GRADE_COLORS.ok }}>Connecting to strap…</Text> : null}
      </View>
      {/* Pinned to the bottom, just above the footer (the sheet opens with
          `grow`), so it reads as the test's tally rather than one more stat. */}
      {withBp ? <View style={{ marginTop: 'auto', paddingTop: 12, paddingBottom: 4 }}><BpRow log={bpLog} /></View> : null}

      <SheetFooter>
        {card && !cardUp ? (
          // Its card was closed without an answer; the test waits for it.
          <Button title="Continue" variant="primary" onPress={() => raise(card)} />
        ) : stage === 'resting' ? (
          // Skips the rest of the lying-down clock straight to standing up.
          <Button title="End rest step early" variant="default" onPress={enterPrompt} />
        ) : stage === 'standing' ? (
          <Button title="Finish test early" variant="default" onPress={() => finish(true)} />
        ) : stage === 'bpEnd' ? (
          // The test itself is done; only the last reading is outstanding.
          <Button title="See results" variant="default" onPress={() => finish(false)} />
        ) : (
          <Button title="End test early" variant="default" onPress={() => controls.closeAll()} />
        )}
      </SheetFooter>
    </View>
  );
}
