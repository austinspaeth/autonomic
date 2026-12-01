/**
 * Platform health wrapper — Apple HealthKit on iOS, Health Connect on Android
 * (see ./healthConnect.ts). Both implement the same HealthApi so consumers
 * never branch on platform; anything else gets a stub with `available: false`.
 *
 * Read: resting/walking HR, HRV (SDNN on iOS, RMSSD on Android), respiratory
 * rate, blood pressure, body mass (profile weight only), sleep (with overnight
 * HR range), and workouts (mapped to app activity types, with per-workout HR
 * stats). Write: HRV, resting/avg HR, a Mindfulness session (iOS), and blood
 * pressure. `publishReading` maps an app journal entry to the right writes.
 *
 * IMPORTANT — this targets @kingstinct/react-native-healthkit v8, whose API
 * differs from older majors: `requestAuthorization(read, write)` (read first),
 * and every query/save takes real `Date` objects, not ISO strings. Passing a
 * string makes the library throw internally (it calls `.toISOString()` on it),
 * which is why the previous version silently synced nothing.
 *
 * Guarded so importing on Android or without the native module returns a stub
 * with `available: false`. The module is loaded lazily.
 */
import { Linking, Platform } from 'react-native';
import type { CycleFlow, Entry, SleepStages } from '../types';
import { computeHrv, type HrvResult } from '../hrv';
import type { ImportedHrvQuality } from '../hrvQuality';
import { keyOf } from '../dates';
import {
  hasAskedAuth, markAskedAuth, markPromptedThisLaunch, promptedThisLaunch, shareAuthRequest,
} from './askedAuth';
import { requestEcgAuth } from './ecg';
import {
  isMedPickerFault, medPickerNote, normalizeMedPicker, resolveMedPicker,
  type MedPickerOutcome,
} from './medPicker';
import { noteMedPicker } from './medPickerMemory';
import { reportFault } from '../../store/errorReport';
import { ecgNative } from '../../../modules/ecg-health';
import { groupNights, isAppleWatchSleep, nightWindow, summarizeNight, type SleepSample, type StageSpan } from './sleepSummary';
import { SYMPTOM_IMPORT, SYMPTOM_READ_IDS, symptomSeverity } from './symptomMap';
import { medAmountText } from './medications';
import { thinSeries, type HrPoint, type RespPoint } from '../sleep/night';
import { activityTypeFromHk, workoutHrSeries } from './workoutMap';

/** This app's bundle id — used to skip re-importing our own write-backs. */
const OWN_BUNDLE = 'com.autonomic.journal';

/** Which slice of the read set a permission question is about. */
export type HealthScope = 'all' | 'workouts' | 'steps' | 'cycle' | 'logs' | 'connect';
/**
 * What we can honestly say about read access.
 *  - `shouldRequest` — the OS still has questions to ask; requesting shows UI.
 *  - `granted` / `denied` — provable (Health Connect reports grants).
 *  - `unknown` — we asked and the platform won't say. HealthKit *never* reveals
 *    read grants, so iOS lands here for every already-requested type.
 */
export type HealthAuthStatus = 'shouldRequest' | 'granted' | 'denied' | 'unknown';

export interface HealthApi {
  available: boolean;
  /**
   * Ask for the app's WHOLE health permission set — once. Self-gating: when the
   * platform reports nothing left to present (or this exact set was already
   * asked, see ./askedAuth), it resolves without any UI, so entry paths (the
   * add-activity import card, update checks, watch sync) can call it freely
   * without ever re-nagging. Only the explicit Connect buttons pass `force`,
   * which skips the asked-before latch (the OS still won't re-present types it
   * considers determined).
   */
  requestAuth(opts?: { force?: boolean; scope?: HealthScope }): Promise<boolean>;
  /**
   * Whether a read scope has been asked about yet, and (where the platform
   * says) whether it was granted. Lets callers tell "nothing recorded that day"
   * apart from "we may have been denied" instead of showing one empty state for
   * both — see `HEALTH_PERMISSION_HINT`.
   */
  readAuthStatus(scope: HealthScope): Promise<HealthAuthStatus>;
  /**
   * Android only: ask for Health Connect's READ_HEALTH_DATA_IN_BACKGROUND,
   * without which a background job reads nothing at all. Tap paths only (turning
   * a pacing alert on). Absent on iOS, where HealthKit background delivery rides
   * an entitlement instead of a grant.
   */
  requestBackgroundRead?(): Promise<boolean>;
  /** Pull the day's relevant samples for a YYYY-MM-DD key. */
  readDay(dk: string): Promise<HealthDaySamples>;
  /**
   * The day's PASSIVE load, for the pacing budget: steps, the timestamps they
   * fell in, stand minutes, and the all-day heart-rate series.
   *
   * Steps and their spans work with no wearable at all — every phone counts
   * its own — which is what gives a budget something to see on day one.
   * `standMin` is Apple Watch only (the phone cannot know you are standing,
   * and Health Connect has no equivalent record), so it is null everywhere
   * else and the caller falls back to walking minutes.
   *
   * The heart-rate series is returned RAW and unthinned: the caller summarises
   * it (minutes above the line, standing stretches) and thins what it keeps,
   * so the all-day curve never reaches the journal.
   */
  readDayLoad(dk: string): Promise<DayLoadRead>;
  /**
   * Per-sample, timestamped readings for a day (resting HR, BP, HRV) —
   * each keeps its real clock time and a flag for whether this app authored it.
   */
  readImports(dk: string): Promise<ImportedReading[]>;
  /**
   * The day's workouts (Apple Workout app / Health Connect exercise sessions),
   * already mapped to app activity types, each with HR stats aggregated from
   * the heart-rate samples recorded during it.
   */
  readWorkouts(dk: string): Promise<ImportedWorkout[]>;
  /** Read the night that *ends* on `dk` (spans the prior evening → this morning). */
  readSleep(dk: string): Promise<SleepImport | null>;
  /**
   * Bed and wake of every night ending between `fromDk` and `toDk`, from ONE
   * range query and no heart-rate reads — what a repair needs to find which
   * filed nights a new rule would read differently, before paying for a full
   * `readSleep` of just those. iOS only; absent elsewhere.
   */
  readSleepTimes?(fromDk: string, toDk: string): Promise<{ dayKey: string; bed: string; wake: string }[]>;
  /**
   * One-shot historical import across a date range (used once, from onboarding):
   * readings (RR-based HRV, blood pressure, resting heart rate), nights of
   * sleep with their overnight HR, workouts with their HR traces, and
   * medication doses — each tagged with the local day it belongs to. HRV comes
   * only from heartbeat series covering at least {@link HISTORY_HRV_MIN_MS}
   * (real beat-to-beat RR); plain SDNN-only samples are excluded. A year of
   * data takes a while to walk, so `onProgress` reports each phase.
   */
  readHistory(opts: {
    fromISO: string; toISO: string; onProgress?: (p: HistoryProgress) => void;
  }): Promise<HistoryBundle>;
  /**
   * Heartbeat-series readings (real beat-to-beat RR) overlapping a time window,
   * newest first — what an Apple Watch Mindfulness/Breathe session produces.
   * Excludes samples this app authored and series with too few beats.
   */
  readHrvSessions(opts: { fromMs: number; toMs: number }): Promise<WatchHrvSample[]>;
  /**
   * The day's medication doses logged in the platform health app.
   *
   * iOS 26+ only, and through the local `ecg-health` native module rather than
   * the kingstinct bridge, which speaks in type-identifier strings and a dose
   * event is neither a quantity nor a category sample. Everything else answers
   * `[]`: iOS 25 and earlier have no medication log at all, and Health
   * Connect's dose record is still experimental and unexposed. Only doses
   * logged as TAKEN come back — a skipped or untouched reminder is a dose that
   * did not happen (./medications).
   *
   * Needs its own read permission (`scope: 'logs'`), so a phone that has never
   * been asked reads empty rather than failing.
   */
  readMedications(dk: string): Promise<ImportedMed[]>;
  /**
   * The day's symptoms logged in the platform health app, mapped to the
   * journal's own symptom types (./symptomMap). Apple Health only: Health
   * Connect has no symptom records, which is also why the write side is
   * iOS-only. Under the same `scope: 'logs'` permission as medications, asked
   * from a tap, so an install that never opted in reads empty.
   */
  readSymptoms(dk: string): Promise<ImportedSymptom[]>;
  /** iOS writes SDNN (HealthKit's HRV type); Android writes RMSSD (Health
   *  Connect's). Callers pass both when they have them. */
  writeHrvSession(opts: { sdnnMs?: number; rmssdMs?: number; avgHr?: number; startISO: string; durationSec: number }): Promise<void>;
  writeQuantity(kind: 'systolic' | 'diastolic' | 'restingHr', value: number, when: Date): Promise<void>;
  /** Publish an app journal reading to Health. Returns how many samples were written. */
  publishReading(entry: Entry, dk: string): Promise<number>;
  /**
   * Menstrual flow, spotting and overnight temperature across a range of days
   * (src/lib/cycle). Asked for under its OWN permission set (`scope: 'cycle'`),
   * requested only from the cycle setup and Settings taps, never from a launch
   * path: cycle data is the most sensitive thing the app reads, and nobody
   * should meet a sheet asking for it that they did not ask for.
   */
  readCycle(fromDk: string, toDk: string): Promise<CycleImport>;
  /**
   * Replace THIS APP's flow record for a day with `flow` (null removes it).
   * Only ever touches samples this app wrote; another app's entry for the same
   * day is never deleted or overwritten. Returns false when nothing could be
   * written (no permission, or a binary too old to delete what it wrote — then
   * only a first write goes out, so an edit can never leave two flows behind).
   */
  writeCycleDay(dk: string, flow: CycleFlow | null, opts: { periodStart: boolean; replace: boolean }): Promise<boolean>;
  /**
   * Replace THIS APP's cycle-symptom samples for a day with `items` (registry
   * symptom keys, each at its logged time). Apple Health only: Health Connect
   * has no symptom records, so the Android implementation writes nothing. Only
   * the six CYCLE_SYMPTOMS map; anything else is ignored.
   */
  writeCycleSymptoms(dk: string, items: { type: string; time?: string }[]): Promise<boolean>;
}

/** What one cycle read found, one row per day. */
export interface CycleImport {
  /** The heaviest flow recorded per day, other apps' and ours. */
  flows: { dk: string; flow: CycleFlow; key: string; ownApp: boolean }[];
  /** Overnight temperatures, °C, by the morning they belong to. */
  temps: { dk: string; wrist?: number; bbt?: number; skin?: number }[];
}

const FLOW_RANK: Record<CycleFlow, number> = { spotting: 0, light: 1, medium: 2, heavy: 3 };
/** Per-day reduction both platforms share: the heaviest flow wins, and a day
 *  holding any sample of ours is ours (it is a write-back, not news). */
export function heaviestPerDay(rows: { dk: string; flow: CycleFlow; key: string; ownApp: boolean }[]): CycleImport['flows'] {
  const by = new Map<string, CycleImport['flows'][number]>();
  for (const r of rows) {
    const cur = by.get(r.dk);
    if (!cur) { by.set(r.dk, { ...r }); continue; }
    if (FLOW_RANK[r.flow] > FLOW_RANK[cur.flow]) by.set(r.dk, { ...r, ownApp: r.ownApp || cur.ownApp });
    else if (r.ownApp) cur.ownApp = true;
  }
  return [...by.values()].sort((a, b) => (a.dk < b.dk ? -1 : 1));
}

/** What one day's passive load looks like coming off the health store. */
export interface DayLoadRead {
  steps: number | null;
  /** One span per step sample/record that carried any steps, minutes past
   *  local midnight. Overlapping spans are expected (phone AND watch write
   *  the same minutes) and are merged by `walkingMinutes`, never summed. */
  stepSpans: { startMin: number; endMin: number }[] | null;
  standMin: number | null;
  /** Stand minutes per clock hour, 24 long, for the drill-in's bars. Null
   *  wherever `standMin` is. */
  standByHour: number[] | null;
  /** Seconds from local midnight, raw. */
  hr: { t: number; bpm: number }[] | null;
}

export interface HealthDaySamples {
  restingHr: number | null;
  hrvSdnn: number | null;
  systolic: number | null;
  diastolic: number | null;
  respiratoryRate: number | null;
  weightLb: number | null;
  sleep: { bed?: string; wake?: string; interrupted?: boolean } | null;
}

export interface ImportedReading {
  type: 'restingHr' | 'bp' | 'hrv';
  time: string;   // HH:MM local, from the sample's real timestamp
  startMs: number; // epoch ms of the sample start, for dedup windows
  fields: Record<string, string>;
  rr?: number[];        // beat-to-beat RR (ms), when derived from a heartbeat series
  /** The series' seams and the time each lost (see `rrFromSeries`). Stored in
   *  the waveform sidecar beside `rr`, so the reading can be recomputed with
   *  the same answer later. */
  segmentStarts?: number[];
  seamGapsMs?: number[];
  rrClean?: number[];
  /** How good that series was (src/lib/hrvQuality) — absent means there was no
   *  series to grade, never that it was clean. Drives the "Poor quality" tag on
   *  the import offer, and is stamped on the entry that gets written. */
  quality?: ImportedHrvQuality;
  ownApp: boolean;      // true when this app authored the sample (skip on import)
}

/** An {@link ImportedReading} from the historical sweep, tagged with its day. */
export interface HistoryReading extends ImportedReading {
  dayKey: string;       // YYYY-MM-DD (local) the sample belongs to
}

/** An {@link ImportedWorkout} from the historical sweep, tagged with its day. */
export interface HistoryWorkout extends ImportedWorkout { dayKey: string }

/** An {@link ImportedMed} from the historical sweep, tagged with its day. */
export interface HistoryMed extends ImportedMed { dayKey: string }

/** A night from the historical sweep, tagged with the day it *ends* on —
 *  the day whose `sleep` record it belongs to. */
export interface HistorySleep extends SleepImport { dayKey: string }

/** Everything one historical sweep found, ready to be written into the journal. */
export interface HistoryBundle {
  readings: HistoryReading[];
  sleep: HistorySleep[];
  workouts: HistoryWorkout[];
  meds: HistoryMed[];
}

/** Progress from a historical sweep: a phase label plus its own item counts
 *  (0/0 while the phase is still fetching its index). */
export interface HistoryProgress { label: string; done: number; total: number }

/** Minimum RR coverage for an importable historical HRV reading — the same bar
 *  the periodic update check applies (see ./updateSet). */
export const HISTORY_HRV_MIN_MS = 4 * 60 * 1000;

/** A night this short in the historical sweep is a nap or a stray sample, not
 *  a night worth writing into the journal's sleep record. */
export const HISTORY_SLEEP_MIN_MIN = 120;

/** Empty bundle — the stub's answer, and a safe base for partial sweeps. */
export const emptyHistory = (): HistoryBundle => ({ readings: [], sleep: [], workouts: [], meds: [] });

/**
 * Run `work` over `items` a few at a time, reporting progress as each lands.
 * Historical sweeps need one extra query per night/workout; unbounded
 * Promise.all over a year of them would swamp the bridge.
 */
async function mapPooled<T, R>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<R | null>,
  onEach?: (done: number, total: number) => void,
): Promise<R[]> {
  const out: R[] = [];
  let done = 0;
  for (let i = 0; i < items.length; i += size) {
    const slice = items.slice(i, i + size);
    const res = await Promise.all(slice.map((it) => work(it).catch(() => null)));
    for (const r of res) if (r) out.push(r);
    done += slice.length;
    onEach?.(done, items.length);
  }
  return out;
}

/** A workout from the platform health store, mapped to an app activity type. */
export interface ImportedWorkout {
  type: string;              // ACTIVITY_TYPES key (via workoutMap)
  time: string;              // HH:MM local start
  startMs: number;           // epoch ms of the workout start, for dedup windows
  durationMin: number;
  distanceMi: number | null;
  avgHr: number | null;
  minHr: number | null;
  maxHr: number | null;
  /** Full HR trace over the workout ({ t: seconds from start, bpm }), for the
   *  post-import report; null when the source recorded no HR. */
  hrSeries: { t: number; bpm: number }[] | null;
  sourceName: string;        // e.g. "Apple Watch"
  ownApp: boolean;           // authored by this app (watch sessions) — skip on import
}

/** A medication dose from the platform health store (see readMedications). */
export interface ImportedMed {
  name: string;              // as recorded by the health app, e.g. "Magnesium Glycinate"
  time: string;              // HH:MM local
  startMs: number;           // epoch ms of the dose, for dedup windows
  amount: string | null;     // display amount, e.g. "400 mg", when recorded
  ownApp: boolean;           // authored by this app — skip on import
  /** The person's own name for it in the Health app, when they set one: what a
   *  type created for this dose should be called (./medications). */
  nickname?: string | null;
}

/** A symptom logged in the platform health app (see readSymptoms). */
export interface ImportedSymptom {
  /** The journal's symptom type key, already resolved through SYMPTOM_IMPORT —
   *  an unmapped HealthKit type never becomes one of these. */
  type: string;
  time: string;              // HH:MM local
  startMs: number;           // epoch ms, for dedup windows and the item key
  /** 'Mild' | 'Moderate' | 'Severe', or '' when it was logged without a grade.
   *  The journal's built-in symptoms have no severity field, so this rides the
   *  entry's note rather than inventing one (./updates). */
  severity: string;
  ownApp: boolean;           // authored by this app (our own cycle-symptom writes)
}

/** A watch heartbeat-series reading pulled for the live-capture sync flow. */
export interface WatchHrvSample {
  startMs: number;
  endMs: number;
  rr: number[];         // beat-to-beat RR (ms)
  /** Indices into `rr` where the series resumed after a dropout the watch
   *  flagged. Empty on a continuous take. */
  segmentStarts: number[];
  /** Real time lost at each of those seams (ms), index-aligned. */
  seamGapsMs: number[];
  sourceName: string;   // e.g. "Apple Watch"
}

/** A heartbeat series as RR intervals, with its seams and what each one lost. */
export type RrSeries = Pick<WatchHrvSample, 'rr' | 'segmentStarts' | 'seamGapsMs'>;

/** Points kept per night after thinning. A night is 320 pixels wide on the
 *  chart; four hundred points is already more resolution than can be drawn,
 *  and it bounds what a year-long backfill can put on disk. */
export const NIGHT_SERIES_MAX = 400;

export interface SleepImport {
  bed: string;        // HH:MM local
  wake: string;       // HH:MM local
  bedISO: string;
  wakeISO: string;
  hrLow: number | null;
  hrHigh: number | null;
  interrupted: boolean;
  minutesAsleep: number;
  /** Per-stage minutes when the source recorded stages; null when every
   *  sample is plain asleepUnspecified (manual logs, older sources). */
  stages: SleepStages | null;
  /**
   * The night as a series rather than as totals: the overnight heart-rate
   * curve, respiratory rate and the hypnogram, all as seconds from bed.
   *
   * These NEVER go into the journal — the caller writes them to the waveform
   * sidecar under `sleepWaveformId(dk)` and keeps only the summary numbers in
   * `day.sleep`. An inline array in persisted state trips the store's
   * tripwire, and rightly: a year of nights inline would be re-stringified on
   * every mutation.
   */
  hrSeries: HrPoint[] | null;
  respSeries: RespPoint[] | null;
  spans: StageSpan[];
}

const emptyDay: HealthDaySamples = {
  restingHr: null, hrvSdnn: null, systolic: null, diastolic: null,
  respiratoryRate: null, weightLb: null, sleep: null,
};

const stub: HealthApi = {
  available: false,
  async requestAuth() { return false; },
  async readAuthStatus() { return 'unknown'; },
  async readDay() { return emptyDay; },
  async readDayLoad() { return { steps: null, stepSpans: null, standMin: null, standByHour: null, hr: null }; },
  async readImports() { return []; },
  async readHistory() { return emptyHistory(); },
  async readHrvSessions() { return []; },
  async readMedications() { return []; },
  async readSymptoms() { return []; },
  async readWorkouts() { return []; },
  async readSleep() { return null; },
  async writeHrvSession() { /* no-op */ },
  async writeQuantity() { /* no-op */ },
  async publishReading() { return 0; },
  async readCycle() { return { flows: [], temps: [] }; },
  async writeCycleDay() { return false; },
  async writeCycleSymptoms() { return false; },
};

let cached: HealthApi | null = null;

export function health(): HealthApi {
  if (cached) return cached;
  if (Platform.OS === 'android') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const hc = require('react-native-health-connect');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { makeHealthConnect } = require('./healthConnect');
      cached = makeHealthConnect(hc);
    } catch {
      cached = stub;
    }
    return cached!;
  }
  if (Platform.OS !== 'ios') { cached = stub; return cached; }
  let hk: typeof import('@kingstinct/react-native-healthkit');
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    hk = require('@kingstinct/react-native-healthkit');
  } catch {
    cached = stub;
    return cached;
  }
  const mod = (hk as { default?: unknown }).default ?? hk;
  cached = makeReal(mod as HkModule);
  return cached;
}

/** User-facing name of the platform health store, for UI copy. */
export function healthAppName(): string {
  return Platform.OS === 'android' ? 'Health Connect' : 'Apple Health';
}

/**
 * Where a user fixes a read permission we can't fix from here. HealthKit has no
 * deep link into an app's Data Access page, so iOS opens the Health app itself
 * and the copy carries the rest of the path.
 */
export function healthPermissionPath(): string {
  return Platform.OS === 'android'
    ? 'Health Connect → App permissions → Autonomic'
    : 'Apple Health → your profile → Apps';
}

/** Open the platform health app so the user can review this app's access. */
export function openHealthApp(): void {
  if (Platform.OS === 'android') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('react-native-health-connect').openHealthConnectSettings();
    } catch { /* Health Connect missing — nothing to open */ }
    return;
  }
  Linking.openURL('x-apple-health://').catch(() => { /* Health app unavailable */ });
}

/**
 * Hand the user the platform's own permission UI to cut access.
 * Health Connect can actually revoke from here (Android 14+ applies it on the
 * next app start); HealthKit has no revoke API at all, so iOS falls back to
 * opening the Health app where the user flips the toggles themselves.
 * Returns true when the platform revoked it for us.
 */
export async function revokeHealthAuth(): Promise<boolean> {
  if (Platform.OS === 'android') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      await require('react-native-health-connect').revokeAllPermissions();
      return true;
    } catch { return false; }
  }
  openHealthApp();
  return false;
}

/**
 * Loosely-typed surface over the healthkit module (v8). Queries/saves take Date
 * objects; requestAuthorization is (read, write).
 */
type SourceRev = { source?: { bundleIdentifier?: string; name?: string }; productType?: string };
type QSample = { quantity: number; startDate: Date; endDate: Date; uuid?: string; sourceRevision?: SourceRev };
type CSample = { value: number; startDate: Date; endDate: Date; uuid?: string; sourceRevision?: SourceRev; metadata?: Record<string, unknown> };
type Heartbeat = { timeSinceSeriesStart: number; precededByGap?: boolean };
type HeartbeatSeries = { startDate: Date; endDate: Date; heartbeats: readonly Heartbeat[]; uuid?: string; sourceRevision?: SourceRev };
type SaveSample = { quantityType: string; unit: string; quantity: number; startDate: Date; endDate: Date };
type HkWorkout = {
  uuid?: string;
  workoutActivityType: number;
  duration: number;                                    // seconds
  totalDistance?: { unit: string; quantity: number };  // in the requested distanceUnit
  startDate: Date;
  endDate: Date;
  metadata?: { HKIndoorWorkout?: number | boolean } & Record<string, unknown>;
  sourceRevision?: SourceRev;
};
interface HkModule {
  isHealthDataAvailable?: () => Promise<boolean>;
  requestAuthorization?: (read: string[], write: string[]) => Promise<boolean>;
  /** HKAuthorizationRequestStatus: 0 unknown · 1 shouldRequest · 2 unnecessary. */
  getRequestStatusForAuthorization?: (read: string[], write?: string[]) => Promise<number>;
  queryQuantitySamples?: (id: string, opts: Record<string, unknown>) => Promise<readonly QSample[]>;
  /** HKStatisticsQuery. Used for step and stand totals because it MERGES
   *  sources: with a watch paired, iPhone and Watch both write steps for the
   *  same minutes and summing the samples double-counts them. */
  queryStatisticsForQuantity?: (
    id: string, options: readonly string[], from: Date, to?: Date, unit?: string,
  ) => Promise<{ sumQuantity?: { quantity: number } | undefined } | undefined>;
  queryCategorySamples?: (id: string, opts: Record<string, unknown>) => Promise<readonly CSample[]>;
  queryHeartbeatSeriesSamples?: (opts: Record<string, unknown>) => Promise<readonly HeartbeatSeries[]>;
  queryWorkoutSamples?: (opts: Record<string, unknown>) => Promise<readonly HkWorkout[]>;
  saveQuantitySample?: (id: string, unit: string, value: number, opts?: Record<string, unknown>) => Promise<boolean>;
  saveCategorySample?: (id: string, value: number, opts?: Record<string, unknown>) => Promise<boolean>;
  saveCorrelationSample?: (id: string, samples: SaveSample[], opts?: Record<string, unknown>) => Promise<boolean>;
}

/** A sleep sample with the source it came from, so a night is never stitched
 *  across two apps (see `summarizeNight`). */
const toSleepSample = (r: CSample): SleepSample => {
  const bundle = r.sourceRevision?.source?.bundleIdentifier;
  return {
    value: r.value, startDate: r.startDate, endDate: r.endDate,
    source: bundle || r.sourceRevision?.source?.name || '',
    watch: isAppleWatchSleep(bundle, r.sourceRevision?.productType, r.value),
  };
};

/** True when a HealthKit sample was authored by this app (skip re-importing). */
const isOwnSample = (rev?: SourceRev): boolean => {
  const b = rev?.source?.bundleIdentifier;
  const nm = rev?.source?.name || '';
  return b === OWN_BUNDLE || /autonomic/i.test(nm);
};

/**
 * RR intervals (ms) from a heartbeat series, WITH the seams marked.
 *
 * The watch flags a beat it lost track of (`precededByGap`), and the interval
 * spanning that gap is not a real RR. Dropping it is right; concatenating the
 * survivors as if they were one take is not — `computeHrv` then runs Welch over
 * a tachogram stitched across the dropouts and reads the seams as spectral
 * content, the exact artifact the camera path builds `segmentStarts` to avoid.
 * So return the boundaries too: every caller passes them straight through, and
 * a gappy watch reading gets its frequency domain from its longest unbroken
 * stretch, the same as a camera one.
 */
const rrFromSeries = (hb: HeartbeatSeries): RrSeries => {
  const beats = hb.heartbeats || [];
  const rr: number[] = [];
  const segmentStarts: number[] = [];
  // Every beat carries its own timestamp, so the time each seam LOST is known
  // exactly — which is what lets `computeHrv` put the pieces back on the clock
  // and resolve the bands across the seams instead of over the longest piece.
  const seamGapsMs: number[] = [];
  let broken = false; // the next kept interval begins a new segment
  let lastEnd = 0;    // series time (s) at which the last kept interval ended
  for (let i = 1; i < beats.length; i++) {
    if (beats[i].precededByGap) { broken = true; continue; }
    const dt = (beats[i].timeSinceSeriesStart - beats[i - 1].timeSinceSeriesStart) * 1000;
    if (dt <= 250 || dt >= 2500) { broken = true; continue; }
    if (broken && rr.length) {
      segmentStarts.push(rr.length);
      seamGapsMs.push(Math.max(0, (beats[i - 1].timeSinceSeriesStart - lastEnd) * 1000));
    }
    broken = false;
    rr.push(dt);
    lastEnd = beats[i].timeSinceSeriesStart;
  }
  return { rr, segmentStarts, seamGapsMs };
};

/** The quality stamp for a sample whose metrics came from a beat series. Only
 *  ever built from a real `computeHrv` result, so a sample with no series
 *  carries none — absent is UNKNOWN, not clean (src/lib/hrvQuality). */
const qualityOf = (res: HrvResult): ImportedHrvQuality => ({
  artifactPct: Math.round(res.artifactPct * 10) / 10,
  confidence: res.confidence,
  beatCount: res.rrClean.length,
});

const QID = {
  restingHr: 'HKQuantityTypeIdentifierRestingHeartRate',
  heartRate: 'HKQuantityTypeIdentifierHeartRate',
  hrvSdnn: 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN',
  respiratoryRate: 'HKQuantityTypeIdentifierRespiratoryRate',
  systolic: 'HKQuantityTypeIdentifierBloodPressureSystolic',
  diastolic: 'HKQuantityTypeIdentifierBloodPressureDiastolic',
  bodyMass: 'HKQuantityTypeIdentifierBodyMass',
  steps: 'HKQuantityTypeIdentifierStepCount',
  standTime: 'HKQuantityTypeIdentifierAppleStandTime',
  wristTemp: 'HKQuantityTypeIdentifierAppleSleepingWristTemperature',
  basalTemp: 'HKQuantityTypeIdentifierBasalBodyTemperature',
} as const;
/**
 * The unit every quantity is READ in, always passed explicitly. Left out, the
 * library asks HealthKit for the user's preferred unit, which fails (and comes
 * back empty) for a type whose authorization is not settled; the native side
 * then converts every sample into a unit that does not fit and HealthKit
 * raises an Objective-C exception, which no JS catch can reach: the app dies.
 * It also made body mass arrive in pounds on a US phone, then be converted
 * from kilograms a second time.
 */
const READ_UNIT: Record<string, string> = {
  [QID.restingHr]: 'count/min',
  [QID.heartRate]: 'count/min',
  [QID.hrvSdnn]: 'ms',
  [QID.respiratoryRate]: 'count/min',
  [QID.systolic]: 'mmHg',
  [QID.diastolic]: 'mmHg',
  [QID.bodyMass]: 'kg',
  [QID.steps]: 'count',
  [QID.standTime]: 'min',
  [QID.wristTemp]: 'degC',
  [QID.basalTemp]: 'degC',
};
const CID = {
  sleep: 'HKCategoryTypeIdentifierSleepAnalysis',
  mindful: 'HKCategoryTypeIdentifierMindfulSession',
  menstrualFlow: 'HKCategoryTypeIdentifierMenstrualFlow',
  spotting: 'HKCategoryTypeIdentifierIntermenstrualBleeding',
} as const;
/** The cycle symptoms (registry CYCLE_SYMPTOMS) as HealthKit symptom types.
 *  All take HKCategoryValueSeverity, written as `unspecified` (0) because the
 *  journal records that a symptom happened, not how bad it was. */
const SYMPTOM_HK: Record<string, string> = {
  cramps: 'HKCategoryTypeIdentifierAbdominalCramps',
  bloating: 'HKCategoryTypeIdentifierBloating',
  breastTenderness: 'HKCategoryTypeIdentifierBreastPain',
  headache: 'HKCategoryTypeIdentifierHeadache',
  backPain: 'HKCategoryTypeIdentifierLowerBackPain',
  moodChanges: 'HKCategoryTypeIdentifierMoodChanges',
};
const CORR = { bloodPressure: 'HKCorrelationTypeIdentifierBloodPressure' } as const;
const HEARTBEAT_SERIES = 'HKDataTypeIdentifierHeartbeatSeries';
const WORKOUT_TYPE = 'HKWorkoutTypeIdentifier';

/**
 * The set every background path asks for. UNCHANGED, and it has to stay that
 * way: HK_SET_KEY below is derived from it, and the key is the once-only ask
 * latch. Adding a type here changes the key, which makes `hasAskedAuth` read
 * false for every existing install and re-presents the sheet on the next
 * update check — a permission prompt nobody tapped anything to get.
 */
const CORE_READ_IDS = [
  QID.restingHr, QID.heartRate, QID.hrvSdnn, QID.respiratoryRate,
  QID.systolic, QID.diastolic, QID.bodyMass, CID.sleep, HEARTBEAT_SERIES,
  WORKOUT_TYPE,
  // We write Mindfulness sessions; reading them back is what lets an import
  // check tell our own session apart from one logged elsewhere.
  CID.mindful,
];

/**
 * The pacing budget's additions, asked for SEPARATELY and only from a tap.
 *
 * Steps give a phone-only user a passive floor under their day; stand time is
 * the watch's own upright measure. They are not in the core set because that
 * set is asked for on launch paths, and one extra prompt appearing out of
 * nowhere after an app update is exactly the nag ./askedAuth exists to
 * prevent. `connectPacingHealth` in src/store/budget.ts is the only caller.
 */
const STEPS_READ_IDS = [QID.steps, QID.standTime];

/**
 * Cycle-aware tracking's set, the same arrangement as the steps set above:
 * its own latch, asked only from a tap (the cycle setup sheet and Settings →
 * Cycle), and never folded into the core set, whose key is the once-only ask
 * for every existing install. Wrist temperature needs an Apple Watch Series 8
 * or later; asking for it on a phone without one costs nothing and reads empty.
 */
const CYCLE_READ_IDS = [CID.menstrualFlow, CID.spotting, QID.wristTemp, QID.basalTemp];
const CYCLE_WRITE_IDS = [CID.menstrualFlow, CID.spotting, ...Object.values(SYMPTOM_HK)];

/**
 * Symptoms and medications: the "things you already log in Health" set, with
 * its own latch for the same reason the two sets above have theirs — it is
 * asked from a tap (Settings → Apple Health) and never from a launch path.
 *
 * The symptom ids come from the import map itself (./symptomMap), so the
 * permission can never drift from what the import can actually file. The
 * MEDICATION half is not here: a dose event is not a category type and the
 * kingstinct bridge cannot name it, so it is asked for separately through the
 * local native module, in the same tap.
 */
const LOGS_READ_IDS = SYMPTOM_READ_IDS;

const READ_IDS = CORE_READ_IDS;
const WRITE_IDS = [
  QID.hrvSdnn, QID.restingHr, QID.heartRate,
  QID.systolic, QID.diastolic, CID.mindful,
  // Workout SHARE is what the watch app needs (its sessions are HKWorkouts).
  // HealthKit syncs authorization to the paired watch, so asking here — in the
  // one connect-time sheet — means the watch never has to present its own
  // sheet. Before this, phone (workout read) and watch (workout share) each
  // requested a different set and kept re-prompting in turn.
  WORKOUT_TYPE,
];

/** Identity of the current permission set, for the once-only ask latch.
 *  Derived from CORE_READ_IDS so it stays byte-identical across the pacing
 *  release — a test in ./__tests__/authSets pins that. */
const HK_SET_KEY = `hk1:${CORE_READ_IDS.join(',')}|${WRITE_IDS.join(',')}`;
/** The wider set, with its own latch so asking for it never disturbs the core. */
const HK_STEPS_SET_KEY = `hk1steps:${[...CORE_READ_IDS, ...STEPS_READ_IDS].join(',')}|${WRITE_IDS.join(',')}`;
/** The cycle set, with its own latch for the same reason. */
const HK_CYCLE_SET_KEY = `hk1cycle:${[...CORE_READ_IDS, ...CYCLE_READ_IDS].join(',')}|${[...WRITE_IDS, ...CYCLE_WRITE_IDS].join(',')}`;
/** The symptoms/medications set, with its own latch for the same reason. */
const HK_LOGS_SET_KEY = `hk1logs:${[...CORE_READ_IDS, ...LOGS_READ_IDS].join(',')}|${WRITE_IDS.join(',')}`;
/**
 * What the two CONNECT buttons ask for: the core set plus the symptom reads,
 * under its own key again.
 *
 * Symptoms logged in the Health app are ordinary read permissions and belong
 * in the one connect-time sheet — connecting Apple Health is the consent, the
 * same way it already is for readings, sleep and workouts. They still cannot
 * join CORE_READ_IDS: that set's key is the once-only ask latch for every
 * BACKGROUND path, so widening it would make `hasAskedAuth` read false for
 * every existing install and raise a HealthKit sheet on the next quiet update
 * check. Its own scope under its own key is the same arrangement STEPS and
 * CYCLE already use, and the only one that leaves the core alone.
 */
const HK_CONNECT_SET_KEY = `hk1connect:${[...CORE_READ_IDS, ...LOGS_READ_IDS].join(',')}|${WRITE_IDS.join(',')}`;

/**
 * Has HealthKit been asked about this set yet? The only honest question iOS
 * lets us ask about read access. It matters for observer queries: HealthKit
 * errors an observer on a type whose authorization is NOT DETERMINED (a denied
 * one is silently treated as empty), and the library rejects a promise it has
 * already resolved when that happens, which surfaces as a native error. So an
 * observer may only be registered for a set that has been asked.
 */
export function healthKitAsked(scope: 'core' | 'steps'): boolean {
  return hasAskedAuth(scope === 'steps' ? HK_STEPS_SET_KEY : HK_SET_KEY);
}

/** HKCategoryValueMenstrualFlow → the journal's flow. `unspecified` (1) is
 *  somebody recording a period day without saying how heavy, filed as medium:
 *  it must count as a period day, and medium is the one level no rule reads
 *  anything into (the heavy-flow note counts heavy days only). `none` (5) is
 *  an explicit "no flow" and imports nothing. */
const hkFlow = (v: number): CycleFlow | null =>
  v === 2 ? 'light' : v === 3 ? 'medium' : v === 4 ? 'heavy' : v === 1 ? 'medium' : null;
const HK_FLOW_VALUE: Record<Exclude<CycleFlow, 'spotting'>, number> = { light: 2, medium: 3, heavy: 4 };

const pad = (n: number) => String(n).padStart(2, '0');
const hhmm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const num = (v: unknown): number | null => {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) ? n : null;
};

/** Build a local Date from a YYYY-MM-DD key and an optional HH:MM time. */
function dateAt(dk: string, time?: string): Date {
  const [y, m, d] = dk.split('-').map(Number);
  const [hh, mm] = (time && /^\d{1,2}:\d{2}$/.test(time) ? time : '12:00').split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm, 0);
}

/**
 * ECG authorization, folded into the main request.
 *
 * ECG lives outside the kingstinct permission set (a local native module, see
 * ./ecg), so HealthKit's request-status query says nothing about it — we just
 * make the call alongside the main one. It is silent once determined; the
 * per-launch latch bounds the one case where it isn't (a swiped-away sheet).
 */
let ecgAsked = false;
async function ecgAuth(force: boolean): Promise<void> {
  if (!force && ecgAsked) return;
  ecgAsked = true;
  try { await step('ecg', () => requestEcgAuth()); } catch { /* ECG is optional */ }
}

/**
 * Does this phone have a medication log at all? iOS 26 introduced it, and a
 * binary built before 1.39 has no native function to ask with — both answer
 * false, which the UI reads as "this phone cannot do it" rather than as a
 * failure. Cached: it cannot change inside one launch.
 */
let medsSupported: boolean | null = null;
export async function medicationsSupported(): Promise<boolean> {
  if (medsSupported != null) return medsSupported;
  if (Platform.OS !== 'ios') { medsSupported = false; return false; }
  const ask = ecgNative()?.medicationsAvailable;
  if (!ask) { medsSupported = false; return false; }
  try { medsSupported = await ask(); } catch { medsSupported = false; }
  return !!medsSupported;
}

/**
 * The medication log's own read sheet: the Health app's medication PICKER, one
 * tick per medication. A medication is a per-object authorization, so it can
 * never ride the bridge's batch request — doing that raises inside HealthKit
 * and takes the process with it (modules/ecg-health, which is why the native
 * side owns the whole call). Only ever called from the 'logs' tap — see
 * requestAuth — because the picker is presented on EVERY call, answered or not.
 */
async function requestMedicationAuth(): Promise<MedPickerOutcome> {
  const ask = ecgNative()?.requestMedicationAuth;
  // Timed, because `success` alone cannot say whether a sheet was SHOWN —
  // HealthKit reports it either way, and "nothing to ask about" is the common
  // answer once somebody's medications are already settled. Only the native
  // call is inside the clock; `medicationsSupported` is cached and resolves
  // from memory, and including it would only ever shorten the measurement.
  const t0 = Date.now();
  const raw = ask
    ? await (async () => {
      try { return normalizeMedPicker(await step('meds', () => ask())); }
      catch (e) { return { ok: false, code: 'failed', message: String((e as Error)?.message ?? '') || undefined }; }
    })()
    : normalizeMedPicker(undefined);
  const out = resolveMedPicker(raw, Date.now() - t0);
  // Recorded for the support dump: every answer, including the two that are
  // not faults, because "nothing imports" is answered by WHICH of them it was.
  noteMedPicker(out);
  // Reported only when it is actually a failure. A cancel is the commonest
  // outcome there is and an empty medication list is the person's own data;
  // a /fault row for either would count people using the feature as people
  // hitting a bug (./medPicker).
  if (isMedPickerFault(out.code)) reportFault('health.medPicker', out.code);
  return out;
}

/**
 * The way back to that picker, and the only one besides the toggle itself.
 *
 * A grant covers the medications that were ticked AT THAT MOMENT, and the
 * module drops a dose it cannot name rather than filing it unnamed, so a
 * prescription added to the Health app after the toggle went on imports
 * nothing and says nothing: the dose carries a concept identifier, the name
 * comes from the medication list, and the list returns only what was shared.
 * Settings -> Apple Health is where that is fixed (features/Health.tsx).
 *
 * Three things it deliberately does not do. It does NOT go through
 * `requestAuth({ scope: 'logs' })`, which would re-run the whole symptom batch
 * for nothing — that half is settled once and this one never is. It marks NO
 * latch (no markAskedAuth, no HK_LOGS_SET_KEY): the picker is presented on
 * every call by design, so a latch would be a claim about a sheet that always
 * shows. And it must stay out of every launch path, which is the askedAuth
 * rule: only a tap may reach it.
 *
 * The answer is NOT a grant. Apple's `success` "doesn't indicate whether the
 * user actually granted" — it is false only when something went wrong
 * presenting or processing the request — so nothing may be persisted on it and
 * nothing may report "shared". Which medications came back is the list query's
 * answer, asked the next time doses are read.
 */
export async function openMedicationPicker(): Promise<MedPickerOutcome> {
  if (Platform.OS !== 'ios') return { ok: false, code: 'unsupported' };
  if (!(await medicationsSupported())) return { ok: false, code: 'unsupported' };
  return requestMedicationAuth();
}

export { medPickerNote, type MedPickerOutcome };

/**
 * Dev-only timing around each native leg of the authorization dance. Every one
 * of them is a promise the platform may simply never settle (an OS sheet that
 * didn't present has no callback), so when a check hangs, the packager log
 * names which leg to blame instead of leaving it to guesswork.
 */
async function step<T>(name: string, run: () => Promise<T> | undefined): Promise<T | undefined> {
  if (!__DEV__) return run();
  const t0 = Date.now();
  try {
    const v = await run();
    console.log(`[health auth] ${name} → ${String(v)} in ${Date.now() - t0}ms`);
    return v;
  } catch (e) {
    console.log(`[health auth] ${name} threw after ${Date.now() - t0}ms`, e);
    throw e;
  }
}

function makeReal(mod: HkModule): HealthApi {
  /** Every quantity read goes through here, so none can go out without a unit. */
  const querySamples = (id: string, opts: Record<string, unknown>) => {
    const unit = READ_UNIT[id];
    if (!unit) return Promise.reject(new Error(`no read unit for ${id}`));
    return mod.queryQuantitySamples?.(id, { ...opts, unit });
  };
  const dayBounds = (dk: string) => ({ from: dateAt(dk, '00:00'), to: dateAt(dk, '23:59') });

  const avgQ = async (id: string, from: Date, to: Date): Promise<number | null> => {
    try {
      const rows = (await querySamples(id, { from, to, limit: 500 })) || [];
      if (!rows.length) return null;
      return rows.reduce((s, r) => s + r.quantity, 0) / rows.length;
    } catch { return null; }
  };
  /**
   * A quantity as a series of {seconds-from-`base`, value} points, thinned to
   * NIGHT_SERIES_MAX. This is the read that used to be `rangeQ` — every
   * overnight heart-rate sample was fetched and all but min/max thrown away,
   * which is why the report could say "49-92" but never when the 92 happened.
   */
  const seriesQ = async (id: string, from: Date, to: Date, base: Date): Promise<{ t: number; v: number }[]> => {
    try {
      // `limit: 0` is HKObjectQueryNoLimit, and it is load-bearing. The
      // library's `ascending` defaults to `limit === 0`, so ANY positive limit
      // asks HealthKit for the newest N samples in the window — a watch logs
      // heart rate every ~5s while it tracks sleep, so a 9-hour night is well
      // past 5000 and the query silently dropped the FIRST hour and a half of
      // it. The line then started an hour after bedtime while breathing (a
      // once-per-several-minutes sample) spanned the whole night. The window is
      // one night, so unbounded here is safe; `thinSeries` does the bounding.
      const rows = (await querySamples(id, { from, to, limit: 0 })) || [];
      const baseMs = base.getTime();
      const pts = rows
        .map((r) => ({ t: Math.round((r.startDate.getTime() - baseMs) / 1000), v: r.quantity }))
        .filter((q) => Number.isFinite(q.v) && q.v > 0)
        .sort((a, b) => a.t - b.t);
      return thinSeries(pts, NIGHT_SERIES_MAX);
    } catch { return []; }
  };
  /**
   * A cumulative total over a window, MERGED ACROSS SOURCES.
   *
   * This is the only correct way to total steps on iOS. With a watch paired,
   * HealthKit holds the phone's step samples AND the watch's for the same
   * minutes; `queryQuantitySamples` returns both and summing them reports
   * roughly twice the day. HKStatisticsQuery de-duplicates by source, which is
   * what the Health app itself shows.
   */
  const sumQ = async (id: string, from: Date, to: Date, unit?: string): Promise<number | null> => {
    try {
      const r = await mod.queryStatisticsForQuantity?.(id, ['cumulativeSum'], from, to, unit);
      const v = r?.sumQuantity?.quantity;
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    } catch { return null; }
  };

  /** Every sample in a (long) window, unthinned — the cycle read's
   *  temperatures, one per night across a year. */
  const samplesQAll = async (id: string, from: Date, to: Date): Promise<readonly QSample[]> => {
    try { return (await querySamples(id, { from, to, limit: 0 })) || []; }
    catch { return []; }
  };
  /** Raw per-sample rows (kept: timestamp + provenance), for timestamped imports. */
  const samplesQ = async (id: string, from: Date, to: Date): Promise<readonly QSample[]> => {
    try { return (await querySamples(id, { from, to, limit: 500 })) || []; }
    catch { return []; }
  };
  const saveQ = async (id: string, unit: string, value: number, start: Date, end: Date) => {
    try { await mod.saveQuantitySample?.(id, unit, value, { start, end }); return true; } catch { return false; }
  };

  return {
    available: true,

    requestAuth(opts) {
      const force = !!opts?.force;
      // The pacing budget asks for a WIDER set under its own latch, so the
      // core set's key — and therefore every background path's once-only ask —
      // is untouched by this feature existing.
      const cycle = opts?.scope === 'cycle';
      const logs = opts?.scope === 'logs';
      // The Connect buttons: core + the symptom reads, one sheet, its own key.
      const connect = opts?.scope === 'connect';
      const wide = opts?.scope === 'steps' || cycle || logs || connect;
      const readIds = cycle ? [...CORE_READ_IDS, ...CYCLE_READ_IDS]
        : logs || connect ? [...CORE_READ_IDS, ...LOGS_READ_IDS]
        : wide ? [...CORE_READ_IDS, ...STEPS_READ_IDS] : CORE_READ_IDS;
      const writeIds = cycle ? [...WRITE_IDS, ...CYCLE_WRITE_IDS] : WRITE_IDS;
      const setKey = cycle ? HK_CYCLE_SET_KEY : logs ? HK_LOGS_SET_KEY
        : connect ? HK_CONNECT_SET_KEY
        : wide ? HK_STEPS_SET_KEY : HK_SET_KEY;
      return shareAuthRequest(async () => {
        try {
          if (mod.isHealthDataAvailable && !(await step('available', () => mod.isHealthDataAvailable!()))) return false;
          // Fully determined (status 2 = unnecessary): a request would present
          // nothing — skip the native round-trip entirely.
          let st = 0;
          try { st = (await step('status', () => mod.getRequestStatusForAuthorization?.(readIds, writeIds))) ?? 0; } catch { st = 0; }
          const settled = st === 2;
          if (settled && hasAskedAuth(setKey) && !force) { await ecgAuth(force); return true; }
          // The OS still has something to ask about: a fresh install, a type
          // added by an app update (the phone's workout read / the watch's
          // workout share both arrived this way), or a sheet the user swiped
          // away. Entry paths DO ask — a missing grant is exactly why a check
          // comes back empty — but only once per launch, so nothing nags.
          if (!force && !settled && promptedThisLaunch()) return true;
          if (!settled) markPromptedThisLaunch();
          // v8 order: (read, write).
          const ok = (await step('request', () => mod.requestAuthorization?.(readIds, writeIds))) ?? false;
          if (ok) { markAskedAuth(setKey); if (wide) markAskedAuth(HK_SET_KEY); }
          // ECG sits outside the kingstinct set (local native module) — same
          // step, sequential so the two sheets can't race.
          await ecgAuth(force);
          // The medication log is outside it too, and is asked ONLY in the
          // 'logs' tap: it is a second sheet, and nothing on a launch path may
          // raise one. A phone under iOS 26 resolves false and asks nothing.
          if (logs) await requestMedicationAuth();
          return ok;
        } catch { return false; }
      });
    },

    async readAuthStatus(scope) {
      // HealthKit answers only "would a request show UI?" — a determined type
      // reads back as `unnecessary` whether the user granted it or denied it,
      // so an already-asked scope can never resolve better than 'unknown'.
      // For 'steps' that still answers the one question the pacing ask needs:
      // `shouldRequest` means the sheet has never been shown for them.
      try {
        const read = scope === 'workouts' ? [WORKOUT_TYPE, QID.heartRate]
          : scope === 'steps' ? STEPS_READ_IDS : scope === 'cycle' ? CYCLE_READ_IDS
          : scope === 'logs' ? LOGS_READ_IDS
          : scope === 'connect' ? [...CORE_READ_IDS, ...LOGS_READ_IDS] : READ_IDS;
        const write = scope === 'all' ? WRITE_IDS : scope === 'cycle' ? CYCLE_WRITE_IDS : [];
        const st = await mod.getRequestStatusForAuthorization?.(read, write);
        return st === 1 ? 'shouldRequest' : 'unknown';
      } catch { return 'unknown'; }
    },

    async readDay(dk) {
      const { from, to } = dayBounds(dk);
      const [restingHr, hrvSdnn, respiratoryRate, systolic, diastolic, weightKg] = await Promise.all([
        avgQ(QID.restingHr, from, to),
        avgQ(QID.hrvSdnn, from, to),
        avgQ(QID.respiratoryRate, from, to),
        avgQ(QID.systolic, from, to),
        avgQ(QID.diastolic, from, to),
        avgQ(QID.bodyMass, from, to),
      ]);
      let sleep: HealthDaySamples['sleep'] = null;
      const s = await this.readSleep(dk);
      if (s) sleep = { bed: s.bed, wake: s.wake, interrupted: s.interrupted };
      return {
        restingHr: restingHr != null ? Math.round(restingHr) : null,
        hrvSdnn: hrvSdnn != null ? Math.round(hrvSdnn) : null,
        respiratoryRate,
        systolic: systolic != null ? Math.round(systolic) : null,
        diastolic: diastolic != null ? Math.round(diastolic) : null,
        weightLb: weightKg != null ? Math.round(weightKg * 2.20462) : null,
        sleep,
      };
    },

    async readDayLoad(dk) {
      const start = dateAt(dk, '00:00');
      const now = new Date();
      const end = dateAt(dk, '23:59');
      // Today stops at now; a past day runs to its end.
      const to = now < end ? now : end;

      const [steps, standMin, stepRows, standRows, hrPts] = await Promise.all([
        sumQ(QID.steps, start, to, 'count'),
        sumQ(QID.standTime, start, to, 'min'),
        // Unlimited, not `samplesQ`: its 500 cap keeps the NEWEST samples, and
        // a phone plus a watch write well past that on an active day, which
        // dropped the morning's walking from the minutes and the hourly bars.
        (async () => {
          try { return (await querySamples(QID.steps, { from: start, to, limit: 0 })) || []; }
          catch { return []; }
        })(),
        // Only for WHEN: the total above stays the statistics query. Only a
        // watch writes stand time, so there is no second device to double.
        (async () => {
          try { return (await querySamples(QID.standTime, { from: start, to, limit: 0, unit: 'min' })) || []; }
          catch { return []; }
        })(),
        // Raw and unthinned: the caller integrates over it. `limit: 0` for the
        // same reason seriesQ documents — any positive limit silently returns
        // the NEWEST N and drops the start of the day.
        (async () => {
          try {
            const rows = (await querySamples(QID.heartRate, { from: start, to, limit: 0 })) || [];
            const baseMs = start.getTime();
            return rows
              .map((r) => ({ t: Math.round((r.startDate.getTime() - baseMs) / 1000), bpm: r.quantity }))
              .filter((q) => Number.isFinite(q.bpm) && q.bpm > 0)
              .sort((a, b) => a.t - b.t);
          } catch { return []; }
        })(),
      ]);

      const baseMs = start.getTime();
      const stepSpans = stepRows
        .filter((r) => r.quantity > 0)
        .map((r) => ({
          startMin: Math.floor((r.startDate.getTime() - baseMs) / 60000),
          endMin: Math.ceil(((r.endDate || r.startDate).getTime() - baseMs) / 60000),
        }))
        .filter((sp) => sp.endMin > sp.startMin);

      const standByHour: number[] = new Array(24).fill(0);
      standRows.forEach((r) => {
        const h = Math.floor((r.startDate.getTime() - baseMs) / 3600000);
        if (h >= 0 && h < 24 && Number.isFinite(r.quantity) && r.quantity > 0) standByHour[h] += r.quantity;
      });
      const hasStand = standMin != null && standMin > 0;

      return {
        steps,
        stepSpans: stepSpans.length ? stepSpans : null,
        // A zero with no sample behind it is "no watch", not "did not stand".
        standMin: hasStand ? Math.round(standMin) : null,
        standByHour: hasStand && standRows.length ? standByHour.map((m) => Math.round(m)) : null,
        hr: hrPts.length ? hrPts : null,
      };
    },

    async readImports(dk) {
      const { from, to } = dayBounds(dk);
      const out: ImportedReading[] = [];
      const ts = (s: QSample) => ({ time: hhmm(s.startDate), startMs: s.startDate.getTime(), ownApp: isOwnSample(s.sourceRevision) });

      const [rhr, sys, dia, sdnn] = await Promise.all([
        samplesQ(QID.restingHr, from, to),
        samplesQ(QID.systolic, from, to),
        samplesQ(QID.diastolic, from, to),
        samplesQ(QID.hrvSdnn, from, to),
      ]);

      rhr.forEach((s) => out.push({ type: 'restingHr', ...ts(s), fields: { hr: String(Math.round(s.quantity)), position: 'Laying' } }));
      // Pair systolic + diastolic by (near-)identical timestamps (saved together).
      sys.forEach((s) => {
        const m = dia.find((d) => Math.abs(d.startDate.getTime() - s.startDate.getTime()) < 2000);
        if (m) out.push({ type: 'bp', ...ts(s), fields: { sys: String(Math.round(s.quantity)), dia: String(Math.round(m.quantity)) } });
      });

      // Beat-to-beat HRV from heartbeat series → full metrics (RMSSD, power, …).
      const hrvSeriesTimes: number[] = [];
      try {
        const series = (await mod.queryHeartbeatSeriesSamples?.({ from, to, limit: 100 })) || [];
        for (const hb of series) {
          const { rr, segmentStarts, seamGapsMs } = rrFromSeries(hb);
          if (rr.length < 20) continue;
          const res = computeHrv(rr, { segmentStarts, seamGapsMs });
          if (!res.time || !Object.keys(res.fields).length) continue;
          hrvSeriesTimes.push(hb.startDate.getTime());
          out.push({ type: 'hrv', time: hhmm(hb.startDate), startMs: hb.startDate.getTime(), ownApp: isOwnSample(hb.sourceRevision), fields: res.fields, rr, segmentStarts, seamGapsMs, rrClean: res.rrClean, quality: qualityOf(res) });
        }
      } catch { /* series unavailable */ }

      // SDNN-only fallback where a beat series didn't already cover that moment.
      sdnn.forEach((s) => {
        if (hrvSeriesTimes.some((t) => Math.abs(t - s.startDate.getTime()) < 5 * 60000)) return;
        out.push({ type: 'hrv', ...ts(s), fields: { sdnn: String(Math.round(s.quantity)) } });
      });

      return out;
    },

    async readHistory({ fromISO, toISO, onProgress }) {
      const from = new Date(fromISO);
      const to = new Date(toISO);
      const out = emptyHistory();
      const step = (label: string, done = 0, total = 0) => {
        try { onProgress?.({ label, done, total }); } catch { /* progress is advisory */ }
      };
      // Generous cap: resting HR is ~1/day, so this comfortably spans years.
      const LIMIT = 50000;

      // Resting HR — one reading each, at its real timestamp.
      step('Resting heart rate');
      try {
        const rows = (await querySamples(QID.restingHr, { from, to, limit: LIMIT })) || [];
        for (const s of rows) {
          out.readings.push({
            type: 'restingHr', time: hhmm(s.startDate), startMs: s.startDate.getTime(),
            ownApp: isOwnSample(s.sourceRevision), dayKey: keyOf(s.startDate),
            fields: { hr: String(Math.round(s.quantity)), position: 'Laying' },
          });
        }
      } catch { /* resting HR unavailable */ }

      // Blood pressure — pair systolic + diastolic saved at (near-)identical times.
      step('Blood pressure');
      try {
        const [sys, dia] = await Promise.all([
          querySamples(QID.systolic, { from, to, limit: LIMIT }),
          querySamples(QID.diastolic, { from, to, limit: LIMIT }),
        ]);
        for (const s of sys || []) {
          const m = (dia || []).find((d) => Math.abs(d.startDate.getTime() - s.startDate.getTime()) < 2000);
          if (!m) continue;
          out.readings.push({
            type: 'bp', time: hhmm(s.startDate), startMs: s.startDate.getTime(),
            ownApp: isOwnSample(s.sourceRevision), dayKey: keyOf(s.startDate),
            fields: { sys: String(Math.round(s.quantity)), dia: String(Math.round(m.quantity)) },
          });
        }
      } catch { /* blood pressure unavailable */ }

      // HRV — heartbeat series only, so every reading carries real RR intervals,
      // and only sessions long enough to trust (same bar as the daily check).
      step('HRV sessions');
      try {
        const series = (await mod.queryHeartbeatSeriesSamples?.({ from, to, limit: LIMIT })) || [];
        for (const hb of series) {
          const { rr, segmentStarts, seamGapsMs } = rrFromSeries(hb);
          if (rr.length < 20) continue;
          if (rr.reduce((s, v) => s + v, 0) < HISTORY_HRV_MIN_MS) continue;
          const res = computeHrv(rr, { segmentStarts, seamGapsMs });
          if (!res.time || !Object.keys(res.fields).length) continue;
          out.readings.push({
            type: 'hrv', time: hhmm(hb.startDate), startMs: hb.startDate.getTime(),
            ownApp: isOwnSample(hb.sourceRevision), dayKey: keyOf(hb.startDate),
            fields: res.fields, rr, segmentStarts, seamGapsMs, rrClean: res.rrClean, quality: qualityOf(res),
          });
        }
      } catch { /* heartbeat series unavailable */ }

      // Sleep — one range query bucketed into nights (see groupNights), then
      // each night's overnight HR range. Per-night HR is a separate query, so
      // they run pooled rather than 365-at-once.
      step('Sleep');
      try {
        const rows = (await mod.queryCategorySamples?.(CID.sleep, { from, to, limit: 100000 })) || [];
        const nights = groupNights(rows.map(toSleepSample));
        out.sleep = await mapPooled(nights, 6, async ({ dayKey, rows: night }) => {
          const sum = summarizeNight(night);
          if (!sum || sum.minutesAsleep < HISTORY_SLEEP_MIN_MIN) return null;
          const [hrPts, respPts] = await Promise.all([
            seriesQ(QID.heartRate, sum.bed, sum.wake, sum.bed),
            seriesQ(QID.respiratoryRate, sum.bed, sum.wake, sum.bed),
          ]);
          const hrSeries = hrPts.map((q) => ({ t: q.t, bpm: q.v }));
          const bpms = hrSeries.map((q) => q.bpm);
          return {
            dayKey,
            bed: hhmm(sum.bed),
            wake: hhmm(sum.wake),
            bedISO: sum.bed.toISOString(),
            wakeISO: sum.wake.toISOString(),
            hrLow: bpms.length ? Math.round(Math.min(...bpms)) : null,
            hrHigh: bpms.length ? Math.round(Math.max(...bpms)) : null,
            interrupted: sum.interrupted,
            minutesAsleep: sum.minutesAsleep,
            stages: sum.stages,
            hrSeries: hrSeries.length ? hrSeries : null,
            respSeries: respPts.length ? respPts.map((q) => ({ t: q.t, br: q.v })) : null,
            spans: sum.spans,
          } satisfies HistorySleep;
        }, (done, total) => step('Sleep', done, total));
      } catch { /* sleep unavailable */ }

      // Workouts — one range query, then each session's HR samples for its
      // stats and the trace the workout report draws.
      step('Workouts');
      try {
        const rows = (await mod.queryWorkoutSamples?.({ from, to, distanceUnit: 'mi', limit: 5000 })) || [];
        const usable = rows.filter((w) => Math.round((w.duration || 0) / 60) >= 1);
        out.workouts = await mapPooled(usable, 4, async (w) => {
          let avgHr: number | null = null; let minHr: number | null = null; let maxHr: number | null = null;
          let hr: readonly QSample[] = [];
          try { hr = (await querySamples(QID.heartRate, { from: w.startDate, to: w.endDate, limit: 0 })) || []; } catch { /* HR unavailable */ } // limit 0 = no limit AND ascending; see seriesQ
          if (hr.length) {
            let sum = 0; let min = Infinity; let max = -Infinity;
            for (const s of hr) { sum += s.quantity; if (s.quantity < min) min = s.quantity; if (s.quantity > max) max = s.quantity; }
            avgHr = Math.round(sum / hr.length); minHr = Math.round(min); maxHr = Math.round(max);
          }
          const dist = w.totalDistance?.quantity;
          return {
            type: activityTypeFromHk(w.workoutActivityType, !!w.metadata?.HKIndoorWorkout),
            time: hhmm(w.startDate),
            startMs: w.startDate.getTime(),
            dayKey: keyOf(w.startDate),
            durationMin: Math.round((w.duration || 0) / 60),
            distanceMi: dist && dist > 0 ? Math.round(dist * 100) / 100 : null,
            avgHr, minHr, maxHr,
            hrSeries: workoutHrSeries(hr.map((s) => ({ ms: s.startDate.getTime(), bpm: s.quantity })), w.startDate.getTime()),
            sourceName: w.sourceRevision?.source?.name || 'Apple Health',
            ownApp: isOwnSample(w.sourceRevision),
          } satisfies HistoryWorkout;
        }, (done, total) => step('Workouts', done, total));
        out.workouts.sort((a, b) => a.startMs - b.startMs);
      } catch { /* workouts unavailable */ }

      // Medications — no HealthKit dose query exists yet (see readMedications),
      // so history has nothing to sweep; wired through for when it lands.
      step('Medications');

      return out;
    },

    async readHrvSessions({ fromMs, toMs }) {
      try {
        // predicateForSamples matches on overlap, so a Breathe session that
        // started slightly before the window still comes back.
        const series = (await mod.queryHeartbeatSeriesSamples?.({ from: new Date(fromMs), to: new Date(toMs), limit: 50 })) || [];
        const out: WatchHrvSample[] = [];
        for (const hb of series) {
          if (isOwnSample(hb.sourceRevision)) continue;
          const { rr, segmentStarts, seamGapsMs } = rrFromSeries(hb);
          if (rr.length < 20) continue;
          out.push({
            startMs: hb.startDate.getTime(),
            endMs: hb.endDate.getTime(),
            rr,
            segmentStarts,
            seamGapsMs,
            sourceName: hb.sourceRevision?.source?.name || 'Apple Watch',
          });
        }
        return out.sort((a, b) => b.startMs - a.startMs);
      } catch { return []; }
    },

    /**
     * Doses from the Health app's own medication log (iOS 26+).
     *
     * The native module already filters to TAKEN and already joins each dose to
     * its medication's name; everything left to do here is shape it the way the
     * rest of the import pipeline expects. Two rules worth stating:
     *
     *  - the window is the DAY, and a dose is placed by when it was taken
     *    (`start`), never by its scheduled time: a 9pm pill logged at 11:40pm
     *    belongs to the day it was swallowed on.
     *  - a dose with no recorded amount gets `amount: null`, not "0".
     */
    async readMedications(dk) {
      const query = ecgNative()?.queryMedications;
      if (!query) return [];
      const { from, to } = dayBounds(dk);
      try {
        const rows = await query(from.getTime(), to.getTime() + 60_000, 400);
        const out: ImportedMed[] = [];
        for (const r of rows || []) {
          const startMs = Number(r.start);
          if (!Number.isFinite(startMs)) continue;
          const name = String(r.name || '').trim();
          if (!name) continue;          // nothing to match a type on
          const when = new Date(startMs);
          out.push({
            name,
            nickname: (r.nickname || '').trim() || null,
            time: hhmm(when),
            startMs,
            amount: medAmountText({ dose: r.dose, unit: r.unit, form: r.form }),
            // The Health app writes the user's own log; our own medication
            // writes do not exist (nothing in the app publishes doses), but the
            // check costs nothing and keeps the rule uniform across readers.
            ownApp: r.bundleId === OWN_BUNDLE,
          });
        }
        return out.sort((a, b) => a.startMs - b.startMs);
      } catch { return []; }
    },

    /**
     * Symptoms logged in the Health app, as journal symptom types.
     *
     * Only the types ./symptomMap knows are read at all — they are the same
     * list the 'logs' permission asks for — so an unmapped HealthKit symptom
     * cannot arrive here looking for a home. A sample recording that a symptom
     * was NOT present is dropped (`symptomSeverity` returns null), which is the
     * one case that would otherwise put a symptom in the journal on a day the
     * person said they did not have it.
     */
    async readSymptoms(dk) {
      const { from, to } = dayBounds(dk);
      const out: ImportedSymptom[] = [];
      for (const [hkId, type] of Object.entries(SYMPTOM_IMPORT)) {
        let rows: readonly CSample[] = [];
        try { rows = (await mod.queryCategorySamples?.(hkId, { from, to, limit: 200 })) || []; }
        catch { continue; }            // one refused type must not lose the rest
        for (const r of rows) {
          const severity = symptomSeverity(Number(r.value));
          if (severity == null) continue;
          out.push({
            type,
            time: hhmm(r.startDate),
            startMs: r.startDate.getTime(),
            severity,
            ownApp: isOwnSample(r.sourceRevision),
          });
        }
      }
      return out.sort((a, b) => a.startMs - b.startMs);
    },

    async readWorkouts(dk) {
      const { from, to } = dayBounds(dk);
      try {
        const rows = (await mod.queryWorkoutSamples?.({ from, to, distanceUnit: 'mi', limit: 200 })) || [];
        const out: ImportedWorkout[] = [];
        for (const w of rows) {
          const durationMin = Math.round((w.duration || 0) / 60);
          if (durationMin < 1) continue; // zero-length blips (triathlon transitions etc.)
          // HR stats from the raw samples recorded during the workout — a watch
          // workout samples every few seconds, so one query covers avg/min/max.
          let avgHr: number | null = null; let minHr: number | null = null; let maxHr: number | null = null;
          let hr: readonly QSample[] = [];
          try { hr = (await querySamples(QID.heartRate, { from: w.startDate, to: w.endDate, limit: 0 })) || []; } catch { /* HR unavailable */ } // limit 0 = no limit AND ascending; see seriesQ
          if (hr.length) {
            let sum = 0; let min = Infinity; let max = -Infinity;
            for (const s of hr) { sum += s.quantity; if (s.quantity < min) min = s.quantity; if (s.quantity > max) max = s.quantity; }
            avgHr = Math.round(sum / hr.length); minHr = Math.round(min); maxHr = Math.round(max);
          }
          const dist = w.totalDistance?.quantity;
          out.push({
            type: activityTypeFromHk(w.workoutActivityType, !!w.metadata?.HKIndoorWorkout),
            time: hhmm(w.startDate),
            startMs: w.startDate.getTime(),
            durationMin,
            distanceMi: dist && dist > 0 ? Math.round(dist * 100) / 100 : null,
            avgHr, minHr, maxHr,
            hrSeries: workoutHrSeries(hr.map((s) => ({ ms: s.startDate.getTime(), bpm: s.quantity })), w.startDate.getTime()),
            sourceName: w.sourceRevision?.source?.name || 'Apple Health',
            ownApp: isOwnSample(w.sourceRevision),
          });
        }
        return out.sort((a, b) => a.startMs - b.startMs);
      } catch { return []; }
    },

    async readSleep(dk) {
      // A night that ends on `dk` usually starts the previous evening. Query a
      // generous window (prev-day 18:00 → this-day 14:00); summarizeNight
      // takes ONE source's night out of it (the watch's when there is one, so
      // a sleep app writing the same night never stretches it), then the main
      // session of that source (so a nap doesn't skew bed/wake).
      const { from, to } = nightWindow(dk);
      try {
        const rows = (await mod.queryCategorySamples?.(CID.sleep, { from, to, limit: 0 })) || [];
        const night = summarizeNight(rows.map(toSleepSample), { from, to });
        if (!night) return null;
        const [hrPts, respPts] = await Promise.all([
          seriesQ(QID.heartRate, night.bed, night.wake, night.bed),
          seriesQ(QID.respiratoryRate, night.bed, night.wake, night.bed),
        ]);
        const hrSeries = hrPts.map((q) => ({ t: q.t, bpm: q.v }));
        const bpms = hrSeries.map((q) => q.bpm);
        return {
          bed: hhmm(night.bed),
          wake: hhmm(night.wake),
          bedISO: night.bed.toISOString(),
          wakeISO: night.wake.toISOString(),
          // min/max come off the same series now — one query, not two.
          hrLow: bpms.length ? Math.round(Math.min(...bpms)) : null,
          hrHigh: bpms.length ? Math.round(Math.max(...bpms)) : null,
          interrupted: night.interrupted,
          minutesAsleep: night.minutesAsleep,
          stages: night.stages,
          hrSeries: hrSeries.length ? hrSeries : null,
          respSeries: respPts.length ? respPts.map((q) => ({ t: q.t, br: q.v })) : null,
          spans: night.spans,
        };
      } catch { return null; }
    },

    async readSleepTimes(fromDk, toDk) {
      const from = nightWindow(fromDk).from;
      const to = nightWindow(toDk).to;
      try {
        const rows = (await mod.queryCategorySamples?.(CID.sleep, { from, to, limit: 0 })) || [];
        const out: { dayKey: string; bed: string; wake: string }[] = [];
        for (const { dayKey, rows: night } of groupNights(rows.map(toSleepSample))) {
          const sum = summarizeNight(night);
          if (sum) out.push({ dayKey, bed: hhmm(sum.bed), wake: hhmm(sum.wake) });
        }
        return out;
      } catch { return []; }
    },

    async writeHrvSession({ sdnnMs, avgHr, startISO, durationSec }) {
      const start = new Date(startISO);
      const end = new Date(start.getTime() + durationSec * 1000);
      if (sdnnMs != null && Number.isFinite(sdnnMs) && sdnnMs > 0) await saveQ(QID.hrvSdnn, 'ms', sdnnMs, start, end);
      // Session-average HR is a HeartRate sample, NOT RestingHeartRate — that
      // identifier is Apple's derived all-day metric and writing to it skews
      // every consumer of resting HR (including our own readAll/import).
      if (avgHr != null && Number.isFinite(avgHr) && avgHr > 0) await saveQ(QID.heartRate, 'count/min', avgHr, start, end);
      try { await mod.saveCategorySample?.(CID.mindful, 0, { start, end }); } catch { /* graceful */ }
    },

    async writeQuantity(kind, value, when) {
      const map: Record<string, [string, string, number]> = {
        systolic: [QID.systolic, 'mmHg', value],
        diastolic: [QID.diastolic, 'mmHg', value],
        restingHr: [QID.restingHr, 'count/min', value],
      };
      const entry = map[kind];
      if (!entry) return;
      const [id, unit, v] = entry;
      await saveQ(id, unit, v, when, when);
    },

    async readCycle(fromDk, toDk) {
      const from = dateAt(fromDk, '00:00');
      const to = dateAt(toDk, '23:59');
      const cats = async (id: string): Promise<readonly CSample[]> => {
        try { return (await mod.queryCategorySamples?.(id, { from, to, limit: 0 })) || []; } catch { return []; }
      };
      const [flowRows, spotRows, wristRows, bbtRows] = await Promise.all([
        cats(CID.menstrualFlow), cats(CID.spotting),
        samplesQAll(QID.wristTemp, from, to), samplesQAll(QID.basalTemp, from, to),
      ]);
      const rows: CycleImport['flows'] = [];
      for (const r of flowRows) {
        const flow = hkFlow(r.value);
        if (!flow) continue;
        rows.push({ dk: keyOf(r.startDate), flow, key: `hk:${r.uuid || `${CID.menstrualFlow}:${r.startDate.getTime()}`}`, ownApp: isOwnSample(r.sourceRevision) });
      }
      for (const r of spotRows) {
        rows.push({ dk: keyOf(r.startDate), flow: 'spotting', key: `hk:${r.uuid || `${CID.spotting}:${r.startDate.getTime()}`}`, ownApp: isOwnSample(r.sourceRevision) });
      }
      // A night's wrist temperature belongs to the morning it ends on, the
      // day the sleep record is filed under too.
      const temps = new Map<string, { dk: string; wrist?: number; bbt?: number }>();
      const put = (dk: string, k: 'wrist' | 'bbt', v: number) => {
        if (!Number.isFinite(v) || v < 30 || v > 43) return;
        const t = temps.get(dk) || { dk };
        t[k] = Math.round(v * 100) / 100;
        temps.set(dk, t);
      };
      for (const r of wristRows) put(keyOf(r.endDate), 'wrist', r.quantity);
      for (const r of bbtRows) put(keyOf(r.startDate), 'bbt', r.quantity);
      return { flows: heaviestPerDay(rows), temps: [...temps.values()].sort((a, b) => (a.dk < b.dk ? -1 : 1)) };
    },

    async writeCycleDay(dk, flow, { periodStart, replace }) {
      const start = dateAt(dk, '00:00');
      const end = new Date(start.getTime() + 24 * 3600 * 1000 - 1000);
      // kingstinct cannot delete a CATEGORY sample, so replacing our own write
      // goes through the local ECG module, which only ever deletes objects this
      // app created. On a binary without it, only a first write goes out: an
      // edit that could not remove the old sample would leave two flows on one
      // day in every app that reads Apple Health.
      const del = ecgNative()?.deleteOwnCategory;
      if (replace) {
        if (!del) return false;
        try {
          await del(CID.menstrualFlow, start.getTime(), end.getTime());
          await del(CID.spotting, start.getTime(), end.getTime());
        } catch { return false; }
      }
      if (!flow) return true;
      try {
        if (flow === 'spotting') {
          // HKCategoryValueNotApplicable.
          await mod.saveCategorySample?.(CID.spotting, 0, { start, end });
        } else {
          // HealthKit REQUIRES HKMenstrualCycleStart on every flow sample and
          // throws without it.
          await mod.saveCategorySample?.(CID.menstrualFlow, HK_FLOW_VALUE[flow], {
            start, end, metadata: { HKMenstrualCycleStart: periodStart },
          });
        }
        return true;
      } catch { return false; }
    },

    async writeCycleSymptoms(dk, items) {
      const del = ecgNative()?.deleteOwnCategory;
      if (!del) return false;
      const start = dateAt(dk, '00:00');
      const end = new Date(start.getTime() + 24 * 3600 * 1000 - 1000);
      try {
        // Ours only, every mapped type, so an unpicked symptom leaves Apple
        // Health along with the journal.
        for (const id of Object.values(SYMPTOM_HK)) await del(id, start.getTime(), end.getTime());
        for (const it of items) {
          const id = SYMPTOM_HK[it.type];
          if (!id) continue;
          const at = dateAt(dk, it.time || '12:00');
          await mod.saveCategorySample?.(id, 0, { start: at, end: at });
        }
        return true;
      } catch { return false; }
    },

    async publishReading(entry, dk) {
      const when = dateAt(dk, (entry.time as string) || '12:00');
      let written = 0;

      if (entry.type === 'bp') {
        const sys = num(entry.sys); const dia = num(entry.dia);
        if (sys != null && dia != null) {
          try {
            await mod.saveCorrelationSample?.(CORR.bloodPressure, [
              { quantityType: QID.systolic, unit: 'mmHg', quantity: sys, startDate: when, endDate: when },
              { quantityType: QID.diastolic, unit: 'mmHg', quantity: dia, startDate: when, endDate: when },
            ], { start: when, end: when });
            written += 1;
          } catch { /* graceful */ }
        }
        return written;
      }

      if (entry.type === 'restingHr') {
        const v = num(entry.hr);
        if (v != null) written += (await saveQ(QID.restingHr, 'count/min', v, when, when)) ? 1 : 0;
        return written;
      }

      if (entry.type === 'hrv' || entry.type === 'breathHrv') {
        const sdnn = num(entry.sdnn);
        if (sdnn != null) written += (await saveQ(QID.hrvSdnn, 'ms', sdnn, when, when)) ? 1 : 0;
        return written;
      }

      return written;
    },
  };
}
