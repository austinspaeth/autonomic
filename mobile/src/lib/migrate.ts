/**
 * Pure state normalization for the import + load path. `migrate()` accepts
 * ANY parsed JSON (imports are user-picked files) and always returns a state
 * object every render can trust: valid YYYY-MM-DD day keys only, entry arrays
 * of plain objects with string id/type/time, object-shaped sleep/food records.
 * Anything malformed is dropped or coerced — never persisted, since a bad
 * value written to MMKV would crash every subsequent launch.
 *
 * Day keys are validated against DATE_KEY_RE before being copied. Besides
 * rejecting junk keys, this closes a prototype-pollution hole: JSON.parse
 * creates "__proto__" as an own key, and assigning `out.days["__proto__"] =
 * {...}` would silently REPLACE the prototype of the days map instead of
 * adding a day.
 */
import { validExertionBpm } from './exertion';
import { addDays, todayKey, uid } from './dates';
import { MED_TYPES } from './registry';
import { isPlausibleHpa, type PressureMap } from './pressure';
import { dropMissingTypes } from './protocolTypes';
import { resolveProtocol } from './scoring/day';
import type {
  AppState,
  BodyTempMap,
  CycleFlow,
  CycleMode,
  CycleRecord,
  DayLoad,
  DayRecord,
  Entry,
  Experiment,
  ExperimentOutcome,
  ExperimentResult,
  ExperimentRun,
  FoodRecord,
  Meal,
  Movement,
  Protocol,
  ProtocolChange,
  SleepRecord,
  ThemeSetting,
  TriggerLog,
  TypeDef,
} from './types';

/** Shape of a valid day key (and ISO date generally). */
export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const SCHEMA_VERSION = 1;
const TYPE_SECTIONS = ['activities', 'meds', 'symptoms', 'triggers'] as const;

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Finite number from a number or numeric string; anything else -> 0. */
const num = (v: unknown): number => {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return typeof n === 'number' && isFinite(n) ? n : 0;
};

export function defaultState(): AppState {
  return {
    version: SCHEMA_VERSION,
    settings: { theme: 'system' },
    profile: { sex: '', birthday: '', weight: '', height: '' },
    // Fresh installs start with an empty medication catalog — the built-in med
    // types exist only so long-standing journals keep their labels. New users
    // add their own meds; imported journals keep whatever they had visible.
    hiddenTypes: { meds: Object.keys(MED_TYPES) },
    meta: { lastUpdated: null, lastImport: null },
    days: {},
  };
}

export function blankDay(): DayRecord {
  return {
    sleep: { bed: '', wake: '' },
    readings: [],
    activities: [],
    meds: [],
    symptoms: [],
    food: { water: 0, calories: 0, triggers: {}, meals: [] },
    digestion: { movements: [] },
  };
}

/** Logged-entry arrays: keep plain objects with a string type (renders key
 *  registry lookups off it); guarantee string id/time/note. Extra template
 *  fields pass through untouched — legacy HRV readings arrive with embedded
 *  arrays (rrRaw, sampledHr), which MUST survive migrate(): the store strips
 *  them into the waveform sidecar right after (src/lib/waveforms.ts). */
function cleanEntries(v: unknown): Entry[] {
  if (!Array.isArray(v)) return [];
  const out: Entry[] = [];
  for (const e of v) {
    if (!isPlainObject(e) || typeof e.type !== 'string' || !e.type) continue;
    const entry = { ...e, id: typeof e.id === 'string' && e.id ? e.id : uid() } as Entry;
    if (entry.time !== undefined && typeof entry.time !== 'string') delete entry.time;
    if (entry.note !== undefined && typeof entry.note !== 'string') delete entry.note;
    // The period tag's third option was renamed Random → Other; retag old data.
    if (entry.period === 'Random') entry.period = 'Other';
    // Apple Health imports predate the `imported` flag; recognize them by their
    // stamped note so readingLabel can tell them from watch-captured readings.
    if (entry.source === 'watch' && entry.imported === undefined &&
        typeof entry.note === 'string' && entry.note.startsWith('From Apple Health')) {
      entry.imported = true;
    }
    out.push(entry);
  }
  return out;
}

/** The upper/lower body split collapsed into one Strength training type; the
 *  side an old entry recorded moves into its note so nothing is lost. Runs on
 *  every load/import (idempotent — the legacy keys no longer exist to re-match). */
const STRENGTH_LEGACY: Record<string, string> = { upperBody: 'Upper body', lowerBody: 'Lower body' };
function mergeStrength(e: Entry): Entry {
  const side = STRENGTH_LEGACY[e.type];
  if (!side) return e;
  e.type = 'strength';
  e.note = typeof e.note === 'string' && e.note ? `${side} · ${e.note}` : side;
  return e;
}

function cleanMovements(v: unknown): Movement[] {
  if (!Array.isArray(v)) return [];
  const out: Movement[] = [];
  for (const m of v) {
    if (!isPlainObject(m)) continue;
    const mv = { ...m, id: typeof m.id === 'string' && m.id ? m.id : uid() } as Movement;
    if (mv.time !== undefined && typeof mv.time !== 'string') delete mv.time;
    out.push(mv);
  }
  return out;
}

function cleanSleep(v: unknown): SleepRecord {
  if (!isPlainObject(v)) return { bed: '', wake: '' };
  const s = { ...v, bed: str(v.bed), wake: str(v.wake) } as SleepRecord;
  if (s.quality !== undefined && s.quality !== 'good' && s.quality !== 'interrupted') delete s.quality;
  if (s.hrLow !== undefined && typeof s.hrLow !== 'string' && typeof s.hrLow !== 'number') delete s.hrLow;
  if (s.hrHigh !== undefined && typeof s.hrHigh !== 'string' && typeof s.hrHigh !== 'number') delete s.hrHigh;
  if (s.imported !== undefined && s.imported !== true) delete s.imported;
  if (s.edited !== undefined && s.edited !== true) delete s.edited;
  if (s.stages !== undefined) {
    if (isPlainObject(v.stages)) {
      const st = v.stages;
      s.stages = { deep: num(st.deep), rem: num(st.rem), core: num(st.core), awake: num(st.awake) };
    } else {
      delete s.stages;
    }
  }
  return s;
}

function cleanFood(v: unknown): FoodRecord {
  const f: Record<string, unknown> = isPlainObject(v) ? v : {};
  const triggers: Record<string, number> = {};
  if (isPlainObject(f.triggers)) {
    for (const k of Object.keys(f.triggers)) {
      const n = num(f.triggers[k]);
      if (n > 0 && k !== '__proto__') triggers[k] = n;
    }
  }
  // Groups are an annotation over the counts, so a type a group names is
  // present in the counts whatever the file said.
  const triggerLogs: TriggerLog[] = [];
  if (Array.isArray(f.triggerLogs)) {
    for (const l of f.triggerLogs) {
      if (!isPlainObject(l) || !Array.isArray(l.types)) continue;
      const types = l.types.filter((t): t is string => typeof t === 'string' && !!t && t !== '__proto__');
      if (!types.length) continue;
      const log: TriggerLog = { id: typeof l.id === 'string' && l.id ? l.id : uid(), types };
      if (typeof l.time === 'string') log.time = l.time;
      if (typeof l.note === 'string') log.note = l.note;
      types.forEach((t) => { if (!(triggers[t] > 0)) triggers[t] = 1; });
      triggerLogs.push(log);
    }
  }
  return {
    water: num(f.water),
    // Salt is optional on the record (older journals and exports never carry
    // it), so a day with none logged keeps no key at all.
    ...(num(f.salt) > 0 ? { salt: Math.round(num(f.salt)) } : null),
    calories: num(f.calories),
    triggers,
    ...(triggerLogs.length ? { triggerLogs } : null),
    meals: cleanEntries(f.meals) as Meal[],
  };
}

/**
 * The day's passive load, kept.
 *
 * This is a MIGRATION of real health data, not a cosmetic field: the pacing
 * budget writes `days[dk].load` once per day and can never write it again —
 * `refreshDayLoad` only ever reads TODAY, because a finished day is finished.
 * So a cleaner that dropped it (as this one silently did) erased every past
 * day's pacing on the next launch, and each morning the app opened having
 * forgotten what yesterday cost. Anything added to DayLoad must be added here
 * too, or it will not survive a relaunch.
 *
 * Nulls are preserved as nulls: in DayLoad null means UNKNOWN, and coercing an
 * unknown to zero would report a day nobody watched as a quiet one.
 */
function cleanLoad(v: unknown): DayLoad | undefined {
  if (!isPlainObject(v)) return undefined;
  const n = (x: unknown): number | null => {
    const f = typeof x === 'string' ? parseFloat(x) : x;
    return typeof f === 'number' && isFinite(f) ? f : null;
  };
  const spans = (x: unknown, kinds: boolean) => {
    if (!Array.isArray(x)) return null;
    const out = x
      .filter(isPlainObject)
      .map((s) => ({
        startMin: n(s.startMin),
        endMin: n(s.endMin),
        ...(kinds ? { kind: s.kind === 'still' ? 'still' as const : 'walk' as const } : {}),
      }))
      .filter((s) => s.startMin != null && s.endMin != null);
    return out.length ? (out as never) : null;
  };
  const hours = (x: unknown): number[] | null =>
    Array.isArray(x) && x.length === 24 ? x.map((h) => n(h) ?? 0) : null;
  const byHour = isPlainObject(v.uprightByHour)
    ? { walk: hours(v.uprightByHour.walk), still: hours(v.uprightByHour.still), stand: hours(v.uprightByHour.stand) }
    : null;
  const bands = Array.isArray(v.hrBands)
    ? v.hrBands.map((b) => n(b) ?? 0)
    : null;
  const slots = Array.isArray(v.hrAboveSlots)
    ? v.hrAboveSlots.filter(Array.isArray).map((s: unknown[]) => s.map((x) => n(x) ?? 0)).filter((s) => s.length > 1)
    : null;
  const longest = isPlainObject(v.longestStretch)
    ? { startMin: n(v.longestStretch.startMin) ?? 0, endMin: n(v.longestStretch.endMin) ?? 0 }
    : null;
  return {
    steps: n(v.steps),
    stepsVersion: n(v.stepsVersion),
    walkingMin: n(v.walkingMin),
    standMin: n(v.standMin),
    stillUprightMin: n(v.stillUprightMin),
    stillFloorBpm: n(v.stillFloorBpm),
    uprightSpans: spans(v.uprightSpans, true),
    uprightByHour: byHour,
    hrAboveMin: n(v.hrAboveMin),
    hrBands: bands,
    ...(slots ? { hrAboveSlots: slots } : {}),
    hrBelowMin: n(v.hrBelowMin),
    hrBelowByHour: hours(v.hrBelowByHour),
    hrCoverageMin: n(v.hrCoverageMin),
    hrSampleGapMin: n(v.hrSampleGapMin),
    pricedVersion: n(v.pricedVersion),
    hrStretches: n(v.hrStretches),
    longestStretch: longest,
    peakBpm: n(v.peakBpm),
    lineBpm: n(v.lineBpm),
    readAt: typeof v.readAt === 'string' && v.readAt ? v.readAt : null,
  };
}

const CYCLE_FLOWS: readonly CycleFlow[] = ['spotting', 'light', 'medium', 'heavy'];
const CYCLE_MODES: readonly CycleMode[] = ['regular', 'irregular', 'contraception', 'perimenopause', 'pregnant'];

/**
 * A day's logged bleeding, kept. Like `load`, this is real health data that a
 * cleaner which did not know the field would erase on the next launch, so it
 * is rebuilt field by field: a flow this build does not know drops the record
 * (no bleeding claimed) rather than guessing one.
 */
export function cleanCycle(v: unknown): CycleRecord | undefined {
  if (!isPlainObject(v)) return undefined;
  if (!CYCLE_FLOWS.includes(v.flow as CycleFlow)) return undefined;
  const out: CycleRecord = { flow: v.flow as CycleFlow };
  if (v.imported === true) out.imported = true;
  if (typeof v.healthKey === 'string' && v.healthKey) out.healthKey = v.healthKey;
  if (v.edited === true) out.edited = true;
  if (typeof v.note === 'string' && v.note) out.note = v.note;
  return out;
}

/** The cycle settings, or nothing. A mode this build does not know drops the
 *  whole block, which reads as "never set up" and offers setup again — safer
 *  than claiming phases under a promise the user never made. */
function cleanCycleSettings(v: unknown): AppState['settings']['cycle'] | undefined {
  if (!isPlainObject(v) || !CYCLE_MODES.includes(v.mode as CycleMode)) return undefined;
  const out: NonNullable<AppState['settings']['cycle']> = { enabled: v.enabled === true, mode: v.mode as CycleMode };
  if (typeof v.healthSync === 'boolean') out.healthSync = v.healthSync;
  if (typeof v.headsUp === 'boolean') out.headsUp = v.headsUp;
  if (typeof v.setupOn === 'string' && DATE_KEY_RE.test(v.setupOn)) out.setupOn = v.setupOn;
  if (typeof v.typicalLength === 'number' && Number.isInteger(v.typicalLength) && v.typicalLength >= 15 && v.typicalLength <= 60) out.typicalLength = v.typicalLength;
  return out;
}

/** Overnight temperatures (°C). A reading outside what a living body reports
 *  overnight is a unit mix-up, not a fever, and is dropped. */
function cleanBodyTemp(v: unknown): BodyTempMap | undefined {
  if (!isPlainObject(v)) return undefined;
  const ok = (x: unknown): x is number => typeof x === 'number' && isFinite(x) && x > 30 && x < 43;
  const out: BodyTempMap = {};
  for (const [dk, day] of Object.entries(v)) {
    if (!DATE_KEY_RE.test(dk) || !isPlainObject(day)) continue;
    const rec: { wrist?: number; bbt?: number; skin?: number } = {};
    if (ok(day.wrist)) rec.wrist = day.wrist;
    if (ok(day.bbt)) rec.bbt = day.bbt;
    if (typeof day.skin === 'number' && isFinite(day.skin) && Math.abs(day.skin) < 5) rec.skin = day.skin;
    if (Object.keys(rec).length) out[dk] = rec;
  }
  return Object.keys(out).length ? out : undefined;
}

/* ---------- experiments ---------- */

const EXP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const EXP_OUTCOMES = ['rmssd', 'sleep', 'score', 'symptoms'] as const;
const EXP_NAME_MAX = 60;
const finite = (x: unknown): x is number => typeof x === 'number' && isFinite(x);

/** A frozen result, rebuilt field by field. A result this build cannot read
 *  is dropped whole: an experiment without one reads as unconcluded, which is
 *  never a claim, where a half-read verdict would be one. */
function cleanExperimentResult(v: unknown): ExperimentResult | undefined {
  if (!isPlainObject(v)) return undefined;
  if (!['positive', 'negative', 'none'].includes(v.verdict as string)) return undefined;
  if (typeof v.at !== 'string' || !DATE_KEY_RE.test(v.at) || typeof v.startDk !== 'string' || !DATE_KEY_RE.test(v.startDk)) return undefined;
  if (!finite(v.lag) || v.lag < 0 || v.lag > 3) return undefined;
  if (!Array.isArray(v.outcomes) || typeof v.states !== 'string' || !/^[01.]*$/.test(v.states) || !Array.isArray(v.rmssd)) return undefined;
  const outcomes: ExperimentOutcome[] = [];
  for (const o of v.outcomes) {
    if (!isPlainObject(o) || !EXP_OUTCOMES.includes(o.id as never)) return undefined;
    outcomes.push({
      id: o.id as ExperimentOutcome['id'],
      gap: finite(o.gap) ? o.gap : null,
      nWith: finite(o.nWith) ? o.nWith : 0,
      nWithout: finite(o.nWithout) ? o.nWithout : 0,
      p: finite(o.p) ? o.p : 1,
      q: finite(o.q) ? o.q : 1,
      survives: o.survives === true,
      effect: finite(o.effect) ? o.effect : 0,
      strength: finite(o.strength) ? Math.max(0, Math.min(1, o.strength)) : 0,
    });
  }
  const out: ExperimentResult = {
    verdict: v.verdict as ExperimentResult['verdict'],
    mixed: v.mixed === true,
    lag: Math.round(v.lag),
    at: v.at,
    startDk: v.startDk,
    exposed: finite(v.exposed) ? v.exposed : 0,
    without: finite(v.without) ? v.without : 0,
    unknown: finite(v.unknown) ? v.unknown : 0,
    days: finite(v.days) ? v.days : v.states.length,
    outcomes,
    rmssd: v.rmssd.map((x) => (finite(x) ? x : null)),
    states: v.states,
  };
  const c = v.context;
  if (isPlainObject(c) && typeof c.label === 'string' && c.label && finite(c.count) && finite(c.total)) {
    out.context = { label: c.label, count: c.count, total: c.total, med: c.med === true };
  }
  return out;
}

/** The experiments map. An experiment is a name and a start; anything else is
 *  optional and rebuilt field by field, so a field this build does not know
 *  is dropped rather than carried as junk. */
function cleanExperiments(v: unknown): Record<string, Experiment> | undefined {
  if (!isPlainObject(v)) return undefined;
  const out: Record<string, Experiment> = {};
  for (const [id, e] of Object.entries(v)) {
    if (!EXP_ID_RE.test(id) || !isPlainObject(e)) continue;
    const name = typeof e.name === 'string' ? e.name.trim().slice(0, EXP_NAME_MAX) : '';
    if (!name || typeof e.startDk !== 'string' || !DATE_KEY_RE.test(e.startDk)) continue;
    const status = (['running', 'concluded', 'ended'] as const).includes(e.status as never) ? e.status as Experiment['status'] : 'running';
    const exp: Experiment = { id, name, startDk: e.startDk, status };
    if (typeof e.endDk === 'string' && DATE_KEY_RE.test(e.endDk)) exp.endDk = e.endDk;
    if (typeof e.resultSeenDk === 'string' && DATE_KEY_RE.test(e.resultSeenDk)) exp.resultSeenDk = e.resultSeenDk;
    const result = cleanExperimentResult(e.result);
    if (result) exp.result = result;
    // A concluded experiment whose result did not survive has nothing to show:
    // it goes back to collecting rather than claiming a finished run.
    if (exp.status === 'concluded' && !exp.result) { exp.status = 'running'; delete exp.endDk; }
    if (Array.isArray(e.runs)) {
      const runs: ExperimentRun[] = [];
      for (const r of e.runs) {
        if (!isPlainObject(r) || typeof r.startDk !== 'string' || !DATE_KEY_RE.test(r.startDk) || typeof r.endDk !== 'string' || !DATE_KEY_RE.test(r.endDk)) continue;
        const rr: ExperimentRun = { startDk: r.startDk, endDk: r.endDk };
        const res = cleanExperimentResult(r.result);
        if (res) rr.result = res;
        runs.push(rr);
      }
      if (runs.length) exp.runs = runs;
    }
    out[id] = exp;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A day's checks: only `true` against an experiment that still exists. */
function cleanDayExperiments(v: unknown, known: Record<string, Experiment> | undefined): Record<string, true> | undefined {
  if (!isPlainObject(v) || !known) return undefined;
  const out: Record<string, true> = {};
  for (const [id, on] of Object.entries(v)) if (on === true && Object.prototype.hasOwnProperty.call(known, id)) out[id] = true;
  return Object.keys(out).length ? out : undefined;
}

/** A structurally-broken protocol crashes clean-day scoring; if any section is
 *  off-shape, drop the whole thing so the app falls back to its default. */
function cleanProtocol(v: unknown): Protocol | undefined {
  if (!isPlainObject(v)) return undefined;
  const listSection = (s: unknown) =>
    isPlainObject(s) && Array.isArray(s.types) && s.types.every((t) => typeof t === 'string');
  const numSection = (s: unknown, key: 'liters' | 'hours') =>
    isPlainObject(s) && typeof s[key] === 'number' && isFinite(s[key] as number);
  if (
    listSection(v.triggers) && listSection(v.meds) && listSection(v.activities) &&
    numSection(v.water, 'liters') && numSection(v.sleep, 'hours')
  ) {
    // Salt arrived later and is OPTIONAL: a protocol saved before it has none
    // and `resolveProtocol` fills the default. A malformed salt section drops
    // only itself, never the rest of somebody's protocol.
    const salt = v.salt;
    const saltOk = isPlainObject(salt) && typeof salt.enabled === 'boolean'
      && typeof salt.mg === 'number' && isFinite(salt.mg) && salt.mg > 0;
    if (salt !== undefined && !saltOk) {
      const rest = { ...v };
      delete rest.salt;
      return rest as unknown as Protocol;
    }
    return v as unknown as Protocol;
  }
  return undefined;
}

/** Custom type defs feed straight into forms (`def.fields.map`) — keep only
 *  defs with string label/icon and an array of plain-object fields. */
function cleanCustomTypes(v: unknown): AppState['customTypes'] {
  const out: AppState['customTypes'] = {};
  if (!isPlainObject(v)) return out;
  for (const section of TYPE_SECTIONS) {
    const defs = v[section];
    if (!isPlainObject(defs)) continue;
    const kept: Record<string, TypeDef> = {};
    for (const key of Object.keys(defs)) {
      const d = defs[key];
      if (key === '__proto__' || !isPlainObject(d)) continue;
      if (typeof d.label !== 'string' || typeof d.icon !== 'string' || !Array.isArray(d.fields)) continue;
      kept[key] = { ...d, fields: d.fields.filter(isPlainObject) } as unknown as TypeDef;
    }
    if (Object.keys(kept).length) out[section] = kept;
  }
  return out;
}

/** Barometer samples (lib/pressure): day key → hour → hPa. Anything that is not
 *  a valid day, a two-digit hour or a plausible reading is dropped, and an empty
 *  result is no field at all. */
function cleanPressure(v: unknown): PressureMap | undefined {
  if (!isPlainObject(v)) return undefined;
  const out: PressureMap = {};
  for (const [dk, day] of Object.entries(v)) {
    if (!DATE_KEY_RE.test(dk) || !isPlainObject(day)) continue;
    const hours: Record<string, number> = {};
    for (const [hh, hpa] of Object.entries(day)) if (/^\d\d$/.test(hh) && isPlausibleHpa(hpa)) hours[hh] = hpa;
    if (Object.keys(hours).length) out[dk] = hours;
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanHiddenTypes(v: unknown): AppState['hiddenTypes'] {
  const out: AppState['hiddenTypes'] = {};
  if (!isPlainObject(v)) return out;
  for (const section of TYPE_SECTIONS) {
    const list = v[section];
    if (Array.isArray(list)) out[section] = list.filter((t): t is string => typeof t === 'string');
  }
  return out;
}

/** Import guard: migrate() normalizes into THIS build's shape, so a file
 *  stamped with a newer schema version would have its unknown fields silently
 *  stripped. Refuse it up front instead — the load path never sees newer
 *  versions (iOS can't downgrade an app in place), so only imports check. */
export function assertImportVersion(s: unknown): void {
  if (!isPlainObject(s)) return;
  if (typeof s.version === 'number' && s.version > SCHEMA_VERSION) {
    throw new Error('This file is from a newer version of Autonomic. Update the app, then import again.');
  }
}

/** Normalize any parsed object into the current shape (import + load path). */
export function migrate(s: unknown): AppState {
  const base = defaultState();
  if (!isPlainObject(s)) return base;
  const src = s as Partial<AppState> & Record<string, unknown>;

  const rawSettings: Record<string, unknown> = isPlainObject(src.settings) ? src.settings : {};
  const theme: ThemeSetting =
    rawSettings.theme === 'light' || rawSettings.theme === 'dark' || rawSettings.theme === 'system'
      ? rawSettings.theme
      : 'system';
  const protocol = cleanProtocol(rawSettings.protocol);
  const settings: AppState['settings'] = { ...rawSettings, theme } as AppState['settings'];
  if (protocol) settings.protocol = protocol;
  else delete settings.protocol;
  if (settings.lastBleDeviceId !== undefined && typeof settings.lastBleDeviceId !== 'string') delete settings.lastBleDeviceId;
  if (settings.lastBleDeviceName !== undefined && typeof settings.lastBleDeviceName !== 'string') delete settings.lastBleDeviceName;
  if (settings.healthEnabled !== undefined) settings.healthEnabled = !!settings.healthEnabled;
  // RETIRED (1.40): symptoms ride the Apple Health connect ask and medications
  // are a picker, not a toggle (lib/health/index.ts). Deleted rather than left
  // alone, because `settings` is SPREAD from the stored object rather than
  // rebuilt field by field, so an untouched key would sit in the journal — and
  // in every export of it — for good, as a setting nothing reads.
  delete (settings as Record<string, unknown>).healthLogs;
  if (settings.units !== undefined && settings.units !== 'imperial' && settings.units !== 'metric') delete settings.units;
  if (settings.lastHrvSource !== undefined && !['polar', 'watch', 'garmin', 'camera'].includes(settings.lastHrvSource as string)) delete settings.lastHrvSource;
  // A reminder only ever schedules from a real HH:MM; anything else is dropped
  // rather than defaulted, so an odd import can't silently arm a notification.
  const rem = settings.reminder as unknown;
  if (rem !== undefined) {
    if (isPlainObject(rem) && typeof rem.time === 'string' && HHMM_RE.test(rem.time)) settings.reminder = { enabled: !!rem.enabled, time: rem.time };
    else delete settings.reminder;
  }
  // crashAlert keeps only the boolean + a valid day key; undefined stays
  // undefined (it means "never chosen" — see enableReminder's default-on).
  const ca = settings.crashAlert as unknown;
  if (ca !== undefined) {
    if (isPlainObject(ca)) {
      settings.crashAlert = { enabled: !!ca.enabled };
      if (typeof ca.lastFired === 'string' && DATE_KEY_RE.test(ca.lastFired)) settings.crashAlert.lastFired = ca.lastFired;
    } else delete settings.crashAlert;
  }
  // pacingAlerts keeps only real booleans for kinds this build knows. A kind
  // left out means "never chosen", which reads as on, so a junk value must be
  // dropped rather than coerced to false and silently switch an alert off.
  const pa = settings.pacingAlerts as unknown;
  if (pa !== undefined) {
    if (isPlainObject(pa)) {
      const clean: NonNullable<AppState['settings']['pacingAlerts']> = {};
      (['ahead', 'nearly', 'over', 'exertion', 'easy'] as const).forEach((k) => {
        if (typeof pa[k] === 'boolean') clean[k] = pa[k] as boolean;
      });
      settings.pacingAlerts = clean;
    } else delete settings.pacingAlerts;
  }
  if (settings.pacingAlertsEnabled !== undefined && typeof settings.pacingAlertsEnabled !== 'boolean') delete settings.pacingAlertsEnabled;
  if (settings.pressureEnabled !== undefined && typeof settings.pressureEnabled !== 'boolean') delete settings.pressureEnabled;
  const pal = settings.pressureAlert as unknown;
  if (pal !== undefined) {
    if (isPlainObject(pal)) {
      settings.pressureAlert = { enabled: !!pal.enabled };
      if (typeof pal.lastFired === 'string' && DATE_KEY_RE.test(pal.lastFired)) settings.pressureAlert.lastFired = pal.lastFired;
    } else delete settings.pressureAlert;
  }
  if (settings.cycle !== undefined) {
    const cyc = cleanCycleSettings(settings.cycle);
    if (cyc) settings.cycle = cyc;
    else delete settings.cycle;
  }

  const profile: Record<string, unknown> = isPlainObject(src.profile) ? src.profile : {};
  const meta: Record<string, unknown> = isPlainObject(src.meta) ? src.meta : {};

  // Day the protocol was first saved (feeds the "Getting started" milestone).
  // Keep only a valid day key; journals that saved a protocol before this stamp
  // existed backfill from their last-updated date so the milestone stays done.
  // Protocol history (optional, append-only). Keep only well-formed entries in
  // their recorded order; a journal with none (every journal from before it
  // existed) is seeded with ONE entry, today's protocol from today, so days
  // before today are judged as before-history (protocolForDay: no salt rule).
  const rawHistory = (rawSettings as Record<string, unknown>).protocolHistory;
  const history = Array.isArray(rawHistory)
    ? rawHistory.flatMap((h): ProtocolChange[] => {
      if (!isPlainObject(h) || typeof h.from !== 'string' || !DATE_KEY_RE.test(h.from)) return [];
      const pr = cleanProtocol(h.protocol);
      return pr ? [{ from: h.from, protocol: pr }] : [];
    })
    : [];
  settings.protocolHistory = history.length ? history : [{ from: todayKey(), protocol: resolveProtocol(settings.protocol) }];

  if (settings.protocolSetOn !== undefined && (typeof settings.protocolSetOn !== 'string' || !DATE_KEY_RE.test(settings.protocolSetOn))) delete settings.protocolSetOn;
  if (settings.protocol && !settings.protocolSetOn) {
    const lu = typeof meta.lastUpdated === 'string' ? meta.lastUpdated.slice(0, 10) : '';
    settings.protocolSetOn = DATE_KEY_RE.test(lu) ? lu : todayKey();
  }

  const pressure = cleanPressure(src.pressure);
  const bodyTemp = cleanBodyTemp(src.bodyTemp);
  const experiments = cleanExperiments(src.experiments);
  const out: AppState = {
    version: SCHEMA_VERSION,
    settings,
    profile: {
      ...(str(profile.name).trim() ? { name: str(profile.name).trim().slice(0, 80) } : {}),
      sex: str(profile.sex),
      birthday: str(profile.birthday),
      weight: str(profile.weight),
      height: str(profile.height),
      ...(profile.pacemaker === true ? { pacemaker: true } : {}),
      ...(profile.cpap === true ? { cpap: true } : {}),
      ...(validExertionBpm(profile.exertionBpm) != null ? { exertionBpm: validExertionBpm(profile.exertionBpm) } : {}),
    },
    customTypes: cleanCustomTypes(src.customTypes),
    hiddenTypes: cleanHiddenTypes(src.hiddenTypes),
    meta: {
      lastUpdated: typeof meta.lastUpdated === 'string' ? meta.lastUpdated : null,
      lastImport:
        isPlainObject(meta.lastImport) &&
        typeof meta.lastImport.name === 'string' &&
        typeof meta.lastImport.at === 'string'
          ? { name: meta.lastImport.name, at: meta.lastImport.at }
          : null,
      ...(typeof meta.onboarded === 'string' ? { onboarded: meta.onboarded } : {}),
      ...(typeof meta.healthHistoryImported === 'string'
        ? { healthHistoryImported: meta.healthHistoryImported }
        : {}),
    },
    days: {},
    ...(pressure ? { pressure } : {}),
    ...(bodyTemp ? { bodyTemp } : {}),
    ...(experiments ? { experiments } : {}),
  };

  // Retire catalog references to the removed upper/lower split. Hidden types
  // are only ever unused (deleteType guards on typeInUse), so a user who had
  // deleted both halves gets Strength hidden too; same-key built-in overrides
  // (renames) of the removed types are dropped with them.
  const hiddenActs = out.hiddenTypes?.activities;
  if (hiddenActs?.some((t) => STRENGTH_LEGACY[t])) {
    const both = hiddenActs.includes('upperBody') && hiddenActs.includes('lowerBody');
    const kept = hiddenActs.filter((t) => !STRENGTH_LEGACY[t]);
    if (both && !kept.includes('strength')) kept.push('strength');
    out.hiddenTypes = { ...out.hiddenTypes, activities: kept };
  }
  if (out.customTypes?.activities) {
    delete out.customTypes.activities.upperBody;
    delete out.customTypes.activities.lowerBody;
  }
  // A requirement whose type was deleted has no row left in the editor to
  // untick (lib/protocolTypes). `deleteType` drops it now; this repairs the
  // journals that were already stuck. The history needs no edit: the current
  // protocol is always a candidate for a past day, so this can only loosen.
  if (out.settings.protocol) out.settings.protocol = dropMissingTypes(out.settings.protocol, out);

  const days = isPlainObject(src.days) ? (src.days as Record<string, unknown>) : {};
  // One-time reframing: historically a day stored the bedtime entered that
  // evening (the night *after* its morning). The app now treats a day's sleep as
  // the night that *ended* that morning, so each day's bed becomes the previous
  // day's stored bed (wake and overnight HR stay put). Guarded by a meta flag so
  // it runs exactly once, and travels through export/import.
  const reframeSleep = !meta.sleepReframed;
  Object.keys(days).forEach((k) => {
    if (!DATE_KEY_RE.test(k)) return;
    const d = days[k];
    if (!isPlainObject(d)) return;
    let sleep = cleanSleep(d.sleep);
    if (reframeSleep) {
      const prev = days[addDays(k, -1)];
      const prevBed = isPlainObject(prev) && isPlainObject(prev.sleep) ? str(prev.sleep.bed) : '';
      sleep = { ...sleep, bed: prevBed };
    }
    const load = cleanLoad(d.load);
    const cycle = cleanCycle(d.cycle);
    const checks = cleanDayExperiments(d.experiments, experiments);
    out.days[k] = {
      sleep,
      readings: cleanEntries(d.readings),
      activities: cleanEntries(d.activities).map(mergeStrength),
      meds: cleanEntries(d.meds),
      symptoms: cleanEntries(d.symptoms),
      food: cleanFood(d.food),
      digestion: { movements: cleanMovements(isPlainObject(d.digestion) ? d.digestion.movements : undefined) },
      ...(typeof d.notes === 'string' && d.notes ? { notes: d.notes } : {}),
      ...(load ? { load } : {}),
      ...(cycle ? { cycle } : {}),
      ...(checks ? { experiments: checks } : {}),
    };
  });
  out.meta.sleepReframed = true;
  return out;
}
