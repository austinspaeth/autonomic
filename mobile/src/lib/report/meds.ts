/**
 * The Meds and Activities Report: what was taken and done over the last
 * `REPORT_DAYS`, lined up against RMSSD, SDNN and resting heart rate on one
 * date axis, then a detail page of tables.
 *
 * It is the one doctor report that runs to more than a page, so it is built
 * as PAGES: timeline pages (header, the three charts, as many item rows as
 * fit, the change list and the key) repeated until every medication and
 * activity has its row, then detail pages that split their tables where the
 * page runs out. Every timeline page repeats the charts, so a row on page two
 * still lines up with them.
 *
 * Rules, each pinned in the tests:
 * - A change is something STARTED, STOPPED or a DOSE CHANGE, and each has to
 *   be earned. Started means the journal was there to see the before (logged
 *   days in the month before the first dose); stopped means a run of doses
 *   followed by logged days that still record other medications, or it is
 *   "stopped logging"; a dose change means the dose held steady on both sides
 *   of the day it moved.
 * - Before and after figures are medians of the morning readings in the 14
 *   days either side, with at least `MIN_SIDE` readings each, or the cell is
 *   empty. They line up in time and nothing more, and the page says so: other
 *   changes inside the same window are named beside them.
 * - The Insights links are the engine's own findings for these items, never a
 *   second calculation, and they are labelled as correlations in words.
 * - Unknown is an empty cell or a gap, never a zero. A day with nothing
 *   logged at all is drawn as "not logged", never as "not taken".
 *
 * Pure: state, the insights report and a clock in, a model out.
 */
import { addDays, dateFromKey, fmtDuration } from '../dates';
import { isTrustedReading } from '../hrvQuality';
import { hasAnyData } from '../export/csv';
import { BUILTIN, typesFor, type TypeKind } from '../typeResolve';
import type { InsightReport } from '../insights';
import type { AppState, DayRecord, Entry, TypeDef } from '../types';
import type { UnitSystem } from '../units';
import { FOOT_TAIL, LIVE_PT, REPORT_DAYS, charsPerLine, linesOf, md, mdy, median, num, patientLine } from './model';

/* ───────────────────────────── constants ───────────────────────────── */

/** Days either side of a change for its before and after medians. */
export const AROUND_DAYS = 14;
/** Readings each side needs before a median is printed. */
export const MIN_SIDE = 3;
/** The charts' smoothing: the median of the last this-many days. */
export const ROLL_DAYS = 7;
/** Days without a dose that split one run of a medication from the next. */
export const MED_GAP = 14;
/** The same for an activity, which is done less often than a pill is taken. */
export const ACT_GAP = 28;
/** Logged days in the month before a first dose that make it a "start": two
 *  weeks of the log watching it NOT be taken, or it is the log beginning. */
export const OBSERVED_BEFORE = 14;
/** Doses in a run before its end can be called a stop. */
export const STOP_MIN_DOSES = 5;
/** Sessions in a run before its start counts as an activity being started. */
export const ACT_START_MIN = 3;
/** Sessions in a run before its end can be called an activity stopped. */
export const ACT_STOP_MIN = 6;
/** A dose change needs this many dosed days on each side at this agreement. */
export const DOSE_SIDE_DAYS = 5;
export const DOSE_AGREE = 0.75;
/** At most this many Insights links on the detail page. */
export const LINKS_MAX = 14;


/* ───────────────────────────── model types ───────────────────────────── */

export type ChangeKind = 'started' | 'stopped' | 'raised' | 'lowered' | 'changed';

export interface MedsChange {
  /** 1-based, in date order: the number on the chart marker. */
  n: number;
  dk: string;
  /** Day index on the shared axis. */
  at: number;
  kind: ChangeKind;
  item: string;
  /** 'med' or 'activity'. */
  group: 'med' | 'activity';
  /** Dose before and after, for a dose change or a stop ("400 mg nightly"). */
  from: string;
  to: string;
  /** The list line: "Propranolol 10 mg twice daily started". */
  text: string;
}

export interface ChartSpec {
  label: string;
  unit: string;
  /** One value per day on the axis, null where no reading fell in the window. */
  points: (number | null)[];
  ticks: number[];
  lo: number;
  hi: number;
}

/** One run of days in a timeline bar, by state. */
export interface BarRun { x: number; w: number; kind: 'taken' | 'unlogged' }

export interface MedLine {
  kind: 'med';
  label: string;
  sub: string;
  /** Day ranges the medication was on (active spans), [from, to) in day indices. */
  spans: [number, number][];
  runs: BarRun[];
  /** Day index of each dose change: a tick, and the part before it dimmed. */
  doseAt: number[];
  /** "Started Oct 14" left of the start, "Stopped Nov 2" right of the stop. */
  notes: { text: string; at: number; side: 'before' | 'after' }[];
}

export interface ActivityLine {
  kind: 'activity';
  label: string;
  /** One mark per day, height 0..1 of the busiest day in any activity. */
  marks: { x: number; h: number }[];
  notes: { text: string; at: number; side: 'before' | 'after' }[];
}

export type TimelineItem =
  | { kind: 'head'; text: string }
  | MedLine
  | ActivityLine;

export interface MedTableRow {
  name: string; dose: string; since: string; stopped: string;
  taken: string; pct: string; missed: string;
}
export interface ChangeTableRow { n: number; date: string; name: string; change: string; from: string; to: string }
export interface AroundRow {
  date: string; name: string; verb: string;
  rmssd: Around | null; sdnn: Around | null; rhr: Around | null;
  others: string;
}
export interface Around { before: number; after: number; delta: number }
export interface LinkRow {
  /** The change number this item carries, if it changed in the period. */
  n: number | null;
  item: string;
  pattern: string;
  gap: string;
  medians: string;
  days: string;
  confidence: string;
}
export interface MorningRow { name: string; rAfter: string; rOther: string; hAfter: string; hOther: string; nAfter: string; nOther: string }
export interface ActivityTableRow { name: string; since: string; days: string; total: string; perDay: string; avgHr: string; maxHr: string }

/** A detail-page section. `rows` may be split across pages. */
export type DetailBlock =
  | { kind: 'meds'; rows: MedTableRow[] }
  | { kind: 'changes'; rows: ChangeTableRow[] }
  | { kind: 'around'; rows: AroundRow[] }
  | { kind: 'links'; rows: LinkRow[] }
  | { kind: 'morning'; rows: MorningRow[] }
  | { kind: 'activities'; rows: ActivityTableRow[] };

/** A detail section as placed on a page: `continued` when it carries on from
 *  the page before, `first` on the page it starts. */
export type DetailPart = DetailBlock & { continued: boolean; first: boolean };

/** A timeline page may finish with the first detail tables when the last
 *  rows leave room, so a short list never strands a half-empty page. */
export type MedsPage =
  | { kind: 'timeline'; items: TimelineItem[]; blocks: DetailPart[] }
  | { kind: 'detail'; blocks: DetailPart[] };

export interface MedsReportModel {
  periodText: string;
  preparedText: string;
  patient: string[];
  coverageText: string;
  /** Days on the shared axis, oldest first. */
  axis: { n: number; months: { at: number; text: string }[]; first: string; last: string };
  charts: ChartSpec[];
  changes: MedsChange[];
  pages: MedsPage[];
  sources: string[];
  methods: string[];
  endDk: string;
}

export interface MedsReportInput {
  state: AppState;
  endDk: string;
  units: UnitSystem;
  /** The Insights build for this journal, or null when there is none. */
  insights: InsightReport | null;
  healthName?: string;
}

/* ───────────────────────────── small helpers ───────────────────────────── */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function defOf(state: AppState, kind: TypeKind, visible: Record<string, TypeDef>, type: string): TypeDef | undefined {
  return visible[type] ?? state.customTypes?.[kind]?.[type] ?? BUILTIN[kind][type];
}

const byTime = (a: Entry, b: Entry) => String(a.time || '').localeCompare(String(b.time || ''));
const trusted = (d: DayRecord | undefined) => (d?.readings || []).filter(isTrustedReading).slice().sort(byTime);

/** The morning baseline reading the app scores the day from: the first. */
const firstBaseline = (d: DayRecord | undefined) => trusted(d).find((r) => r.type === 'hrv');
const dayRmssd = (d: DayRecord | undefined) => num(firstBaseline(d)?.rmssd);
const daySdnn = (d: DayRecord | undefined) => num(firstBaseline(d)?.sdnn);
/** A logged resting heart rate, or the first baseline's average HR, which is
 *  the app's own fallback for the same figure. */
const dayRhr = (d: DayRecord | undefined) => {
  const r = trusted(d).find((x) => x.type === 'restingHr');
  if (r) return num(r.hr);
  return num(firstBaseline(d)?.avgHr);
};

const sinceText = (dk: string, endDk: string) => {
  const d = dateFromKey(dk);
  return d.getFullYear() === dateFromKey(endDk).getFullYear() ? md(dk) : `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};

const freqWord = (count: number) => (count >= 3 ? `${count} times daily` : count === 2 ? 'twice daily' : 'daily');

/** A dose as people write it: "400mg" reads "400 mg"; a bare number takes the
 *  type's own unit when it declares one. */
function doseText(e: Entry, unit: string | undefined): string {
  const a = e.amount == null ? '' : String(e.amount).trim();
  if (!a) return '';
  if (unit && /^\d+(\.\d+)?$/.test(a)) return `${a} ${unit}`;
  return a.replace(/^(\d+(?:\.\d+)?)([a-zA-Z]+)$/, '$1 $2');
}

function modeOf<T>(xs: T[]): { value: T; share: number } | null {
  if (!xs.length) return null;
  const counts = new Map<T, number>();
  xs.forEach((x) => counts.set(x, (counts.get(x) || 0) + 1));
  const [value, c] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return { value, share: c / xs.length };
}

/** Nice axis ticks: three or four steps of 1, 2 or 5 times a power of ten. */
export function niceTicks(min: number, max: number): { ticks: number[]; lo: number; hi: number } {
  const span = Math.max(max - min, 1);
  const raw = span / 3;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) as number;
  const first = Math.floor(min / step) * step;
  const last = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = first; v <= last + step / 1000; v += step) ticks.push(Math.round(v * 1000) / 1000);
  return { ticks, lo: first - step / 2, hi: last + step / 2 };
}

/* ───────────────────────────── runs ───────────────────────────── */

/** Days a thing was logged on, split into runs wherever it went `gap` days
 *  without one. */
function runsOf(dks: string[], gap: number): string[][] {
  const out: string[][] = [];
  dks.forEach((k) => {
    const cur = out[out.length - 1];
    if (cur && k <= addDays(cur[cur.length - 1], gap)) cur.push(k);
    else out.push([k]);
  });
  return out;
}

const daysBetween = (a: string, b: string) =>
  Math.round((dateFromKey(b).getTime() - dateFromKey(a).getTime()) / 86400000);

/* ───────────────────────────── the build ───────────────────────────── */

export function buildMedsReportModel(input: MedsReportInput): MedsReportModel | null {
  const { state, endDk, units } = input;
  const days = (state.days || {}) as Record<string, DayRecord>;
  const startDk = addDays(endDk, -(REPORT_DAYS - 1));
  const keys: string[] = [];
  for (let k = startDk; k <= endDk; k = addDays(k, 1)) keys.push(k);
  const N = keys.length;
  const idx = (dk: string) => daysBetween(startDk, dk);
  const journal = Object.keys(days).filter((k) => hasAnyData(days[k])).sort();
  const loggedSet = new Set(journal);
  const logged = keys.filter((k) => loggedSet.has(k));

  const medTypes = typesFor(state, 'meds');
  const actTypes = typesFor(state, 'activities');
  const inWindow = (k: string) => k >= startDk && k <= endDk;

  // Every day each type was logged on, across the WHOLE journal: a run that
  // began before the window is not a start inside it.
  const medDays = new Map<string, string[]>();
  const actDays = new Map<string, string[]>();
  journal.forEach((k) => {
    new Set((days[k]?.meds || []).map((e) => e.type)).forEach((t) => {
      if (!medDays.has(t)) medDays.set(t, []);
      medDays.get(t)!.push(k);
    });
    new Set((days[k]?.activities || []).map((e) => e.type)).forEach((t) => {
      if (!actDays.has(t)) actDays.set(t, []);
      actDays.get(t)!.push(k);
    });
  });
  const medsShown = [...medDays.keys()].filter((t) => medDays.get(t)!.some(inWindow));
  const actsShown = [...actDays.keys()].filter((t) => actDays.get(t)!.some(inWindow));
  if (!medsShown.length && !actsShown.length) return null;

  /** Logged days in [a, b], inclusive. */
  const loggedIn = (a: string, b: string) => journal.filter((k) => k >= a && k <= b);
  const observedBefore = (dk: string) => loggedIn(addDays(dk, -30), addDays(dk, -1)).length >= OBSERVED_BEFORE;

  /* ---------- medications: runs, changes, rows ---------- */
  interface MedFacts {
    type: string; label: string; unit?: string;
    doses: Map<string, Entry[]>;
    runs: string[][];
    starts: string[]; stops: { dk: string; dose: string }[];
    doseChanges: { dk: string; from: string; to: string; kind: ChangeKind }[];
    dose: string;
    first: string; taken: number; onDays: number;
  }
  const sig = (entries: Entry[], unit?: string) => {
    const m = modeOf(entries.map((e) => doseText(e, unit)).filter(Boolean));
    return `${m ? m.value : ''}|${entries.length}`;
  };
  const sigText = (s: string) => {
    const [amt, c] = s.split('|');
    return [amt, freqWord(Number(c))].filter(Boolean).join(' ');
  };
  const sigTotal = (s: string): { n: number; unit: string } | null => {
    const [amt, c] = s.split('|');
    const m = /^(\d+(?:\.\d+)?)\s*(.*)$/.exec(amt || '1');
    if (!m) return null;
    return { n: Number(m[1]) * Number(c), unit: m[2].replace(/s$/, '').toLowerCase() };
  };

  const meds: MedFacts[] = medsShown.map((type) => {
    const def = defOf(state, 'meds', medTypes, type);
    const unit = (def?.fields || []).find((f) => f.key === 'amount')?.unit;
    const all = medDays.get(type)!;
    const doses = new Map(all.map((k) => [k, (days[k]?.meds || []).filter((e) => e.type === type).sort(byTime)]));
    const runs = runsOf(all, MED_GAP);
    const otherMedsOn = (k: string) => (days[k]?.meds || []).some((e) => e.type !== type);

    const starts: string[] = [];
    const stops: { dk: string; dose: string }[] = [];
    runs.forEach((run, i) => {
      const first = run[0], last = run[run.length - 1];
      if (inWindow(first) && first > startDk && observedBefore(first)) starts.push(first);
      // A stop needs a regimen before it and other medications still logged
      // after it, or "stopped" would really be "stopped logging".
      const next = runs[i + 1]?.[0];
      const afterEnd = next ? addDays(next, -1) : endDk;
      const after = loggedIn(addDays(last, 1), afterEnd);
      const stopDk = addDays(last, 1);
      if (run.length >= STOP_MIN_DOSES && inWindow(stopDk) && (next || last <= addDays(endDk, -7))
        && after.length >= 5 && after.filter(otherMedsOn).length >= after.length * 0.5) {
        const tail = run.slice(-DOSE_SIDE_DAYS * 2).map((k) => sig(doses.get(k)!, unit));
        stops.push({ dk: stopDk, dose: sigText(modeOf(tail)!.value) });
      }
    });

    // A dose change: the dose held on both sides of the day it moved.
    const doseChanges: MedFacts['doseChanges'] = [];
    runs.forEach((run) => {
      const sigs = run.map((k) => sig(doses.get(k)!, unit));
      let lastAt = '';
      for (let j = DOSE_SIDE_DAYS; j <= run.length - DOSE_SIDE_DAYS; j++) {
        const dk = run[j];
        if (!inWindow(dk) || (lastAt && dk <= addDays(lastAt, 28))) continue;
        if (sigs[j] === sigs[j - 1]) continue;
        const before = run.map((k, i) => (k >= addDays(dk, -28) && k < dk ? sigs[i] : null)).filter((s): s is string => s != null);
        const after = run.map((k, i) => (k >= dk && k <= addDays(dk, 28) ? sigs[i] : null)).filter((s): s is string => s != null);
        if (before.length < DOSE_SIDE_DAYS || after.length < DOSE_SIDE_DAYS) continue;
        const b = modeOf(before)!, a = modeOf(after)!;
        if (b.value === a.value || b.share < DOSE_AGREE || a.share < DOSE_AGREE) continue;
        if (b.value !== sigs[j - 1] || a.value !== sigs[j]) continue;
        const tb = sigTotal(b.value), ta = sigTotal(a.value);
        const kind: ChangeKind = tb && ta && tb.unit === ta.unit && tb.n !== ta.n ? (ta.n > tb.n ? 'raised' : 'lowered') : 'changed';
        doseChanges.push({ dk, from: sigText(b.value), to: sigText(a.value), kind });
        lastAt = dk;
      }
    });

    // The dose as it stands at the end of the period (or at the stop).
    const winDays = all.filter(inWindow);
    const lastRun = runs.filter((r) => r.some(inWindow)).pop()!;
    const recent = lastRun.filter(inWindow).slice(-21);
    const recentSig = modeOf(recent.map((k) => sig(doses.get(k)!, unit)))!.value;
    const [amt] = recentSig.split('|');

    // Days taken out of days logged while on it, in the window.
    let onDays = 0;
    runs.forEach((run) => {
      const a = run[0] < startDk ? startDk : run[0];
      const stopped = stops.some((s) => s.dk === addDays(run[run.length - 1], 1));
      const b = stopped ? run[run.length - 1] : (runs[runs.indexOf(run) + 1] ? run[run.length - 1] : endDk);
      if (b < startDk || a > endDk) return;
      onDays += loggedIn(a, b < endDk ? b : endDk).length;
    });

    return {
      type, label: def?.label ?? type, unit, doses, runs, starts, stops, doseChanges,
      dose: amt,
      first: all[0], taken: winDays.length, onDays: Math.max(onDays, winDays.length),
    };
  });

  /* ---------- activities ---------- */
  interface ActFacts {
    type: string; label: string; runs: string[][]; starts: string[]; stops: string[];
    sessions: Map<string, Entry[]>; first: string; dks: string[];
  }
  const acts: ActFacts[] = actsShown.map((type) => {
    const def = defOf(state, 'activities', actTypes, type);
    const all = actDays.get(type)!;
    const sessions = new Map(all.map((k) => [k, (days[k]?.activities || []).filter((e) => e.type === type)]));
    const runs = runsOf(all, ACT_GAP);
    const starts: string[] = [];
    const stops: string[] = [];
    runs.forEach((run, i) => {
      const first = run[0], last = run[run.length - 1];
      if (run.length >= ACT_START_MIN && inWindow(first) && first > startDk && observedBefore(first)) starts.push(first);
      const next = runs[i + 1]?.[0];
      const stopDk = addDays(last, 1);
      if (run.length >= ACT_STOP_MIN && inWindow(stopDk) && (next || last <= addDays(endDk, -ACT_GAP))
        && loggedIn(stopDk, next ? addDays(next, -1) : endDk).length >= 10) stops.push(stopDk);
    });
    return { type, label: def?.label ?? type, runs, starts, stops, sessions, first: all[0], dks: all.filter(inWindow) };
  });

  /* ---------- the change list, numbered by date ---------- */
  const changes: MedsChange[] = [];
  meds.forEach((m) => {
    m.starts.forEach((dk) => {
      const run = m.runs.find((r) => r[0] === dk)!;
      const to = sigText(modeOf(run.slice(0, 21).map((k) => sig(m.doses.get(k)!, m.unit)))!.value);
      changes.push({ n: 0, dk, at: idx(dk), kind: 'started', item: m.label, group: 'med', from: '', to, text: `${m.label}${to ? ` ${to}` : ''} started` });
    });
    m.stops.forEach((s) => changes.push({ n: 0, dk: s.dk, at: idx(s.dk), kind: 'stopped', item: m.label, group: 'med', from: s.dose, to: '', text: `${m.label} stopped` }));
    m.doseChanges.forEach((c) => changes.push({
      n: 0, dk: c.dk, at: idx(c.dk), kind: c.kind, item: m.label, group: 'med', from: c.from, to: c.to,
      text: `${m.label} ${c.kind} from ${c.from} to ${c.to}`,
    }));
  });
  acts.forEach((a) => {
    a.starts.forEach((dk) => changes.push({ n: 0, dk, at: idx(dk), kind: 'started', item: a.label, group: 'activity', from: '', to: '', text: `${a.label} started` }));
    a.stops.forEach((dk) => changes.push({ n: 0, dk, at: idx(dk), kind: 'stopped', item: a.label, group: 'activity', from: '', to: '', text: `${a.label} stopped` }));
  });
  changes.sort((a, b) => a.dk.localeCompare(b.dk) || a.item.localeCompare(b.item));
  changes.forEach((c, i) => { c.n = i + 1; });
  // A thing already being taken when the log began has no known start: it
  // was taken BY that day, which is all the page may say.
  const journalStart = journal[0];
  const sinceCell = (first: string) => (first <= addDays(journalStart, 6) && !observedBefore(first)
    ? `By ${sinceText(journalStart, endDk)}`
    : sinceText(first, endDk));
  const changedItems = new Map<string, number>();
  changes.forEach((c) => { if (!changedItems.has(c.item)) changedItems.set(c.item, c.n); });

  /* ---------- daily series and the charts ---------- */
  const daily = (pick: (d: DayRecord | undefined) => number | null) => (dk: string) => pick(days[dk]);
  const rm = daily(dayRmssd), sd = daily(daySdnn), hr = daily(dayRhr);
  const rolling = (pick: (dk: string) => number | null) => keys.map((k) => {
    const vals: number[] = [];
    for (let j = 0; j < ROLL_DAYS; j++) { const v = pick(addDays(k, -j)); if (v != null) vals.push(v); }
    return vals.length ? median(vals) : null;
  });
  const chart = (label: string, unit: string, pick: (dk: string) => number | null): ChartSpec | null => {
    const points = rolling(pick);
    const vals = points.filter((v): v is number => v != null);
    if (!vals.length) return null;
    const t = niceTicks(Math.min(...vals), Math.max(...vals));
    return { label, unit, points: points.map((v) => (v == null ? null : Math.round(v * 10) / 10)), ...t };
  };
  const charts = [
    chart('RMSSD', `ms, ${ROLL_DAYS}-day median`, rm),
    chart('SDNN', `ms, ${ROLL_DAYS}-day median`, sd),
    chart('Resting HR', `bpm, ${ROLL_DAYS}-day median`, hr),
  ].filter((c): c is ChartSpec => !!c);

  /* ---------- timeline rows ---------- */
  const order = (label: string) => changedItems.get(label) ?? Infinity;
  const medLines: MedLine[] = meds
    .slice()
    .sort((a, b) => order(a.label) - order(b.label) || b.taken - a.taken || a.label.localeCompare(b.label))
    .map((m) => {
      const spans: [number, number][] = [];
      m.runs.forEach((run) => {
        const stopped = m.stops.some((s) => s.dk === addDays(run[run.length - 1], 1));
        const nextRun = m.runs[m.runs.indexOf(run) + 1];
        const a = run[0] < startDk ? startDk : run[0];
        const b = stopped || nextRun ? run[run.length - 1] : endDk;
        if (b < startDk || a > endDk) return;
        spans.push([idx(a), idx(b < endDk ? b : endDk) + 1]);
      });
      const runs: BarRun[] = [];
      spans.forEach(([a, b]) => {
        for (let i = a; i < b; i++) {
          const k = keys[i];
          const kind: BarRun['kind'] | null = m.doses.has(k) ? 'taken' : loggedSet.has(k) ? null : 'unlogged';
          const prev = runs[runs.length - 1];
          if (!kind) continue;
          if (prev && prev.kind === kind && prev.x + prev.w === i) prev.w++;
          else runs.push({ x: i, w: 1, kind });
        }
      });
      const notes: MedLine['notes'] = [];
      m.starts.forEach((dk) => notes.push({ text: `Started ${md(dk)}`, at: idx(dk), side: 'before' }));
      m.stops.forEach((s) => notes.push({ text: `Stopped ${md(s.dk)}`, at: idx(s.dk), side: 'after' }));
      // The schedule is inferred, never entered, so the row names the dose alone.
      const busy: [number, number][] = [...runs.map((u) => [u.x, u.x + u.w] as [number, number]), ...m.doseChanges.map((c) => [idx(c.dk), idx(c.dk)] as [number, number])];
      return { kind: 'med', label: m.label, sub: m.dose, spans, runs, doseAt: m.doseChanges.map((c) => idx(c.dk)), notes: placeNotes(notes, busy, N) };
    });

  const mins = (e: Entry) => num(e.duration) ?? num(e.minutes);
  const dayMins = (a: ActFacts, k: string) => {
    const xs = a.sessions.get(k)!.map(mins).filter((v): v is number => v != null && v > 0);
    return xs.length ? xs.reduce((s, v) => s + v, 0) : null;
  };
  const busiest = Math.max(1, ...acts.flatMap((a) => a.dks.map((k) => dayMins(a, k) ?? 0)));
  const actLines: ActivityLine[] = acts
    .slice()
    .sort((a, b) => order(a.label) - order(b.label) || b.dks.length - a.dks.length || a.label.localeCompare(b.label))
    .map((a) => {
      // A session with no duration still happened: a short mark, never none.
      const marks = a.dks.map((k) => ({ x: idx(k), h: Math.max(0.18, Math.min(1, (dayMins(a, k) ?? busiest * 0.35) / busiest)) }));
      const notes = [
        ...a.starts.map((dk) => ({ text: `From ${md(dk)}`, at: idx(dk), side: 'before' as const })),
        ...a.stops.map((dk) => ({ text: `Stopped ${md(dk)}`, at: idx(dk), side: 'after' as const })),
      ];
      return { kind: 'activity' as const, label: a.label, marks, notes: placeNotes(notes, marks.map((k) => [k.x, k.x + 1] as [number, number]), N) };
    });

  /* ---------- detail tables ---------- */
  const medRows: MedTableRow[] = meds
    .slice()
    .sort((a, b) => order(a.label) - order(b.label) || b.taken - a.taken || a.label.localeCompare(b.label))
    .map((m) => {
      const lastStop = m.stops[m.stops.length - 1];
      const stoppedNow = lastStop && !m.runs.some((r) => r[0] >= lastStop.dk);
      const den = m.onDays;
      return {
        name: m.label,
        dose: m.dose || '',
        since: sinceCell(m.runs.filter((r) => r.some(inWindow))[0][0]),
        stopped: stoppedNow ? md(lastStop.dk) : '',
        taken: `${m.taken} of ${den}`,
        pct: den ? `${Math.round((m.taken / den) * 100)}%` : '',
        missed: String(Math.max(0, den - m.taken)),
      };
    });

  const changeRows: ChangeTableRow[] = changes.map((c) => ({
    n: c.n, date: md(c.dk), name: c.item,
    change: c.kind[0].toUpperCase() + c.kind.slice(1), from: c.from, to: c.to,
  }));

  const around = (pick: (dk: string) => number | null, dk: string): Around | null => {
    const side = (a: number, b: number) => {
      const v: number[] = [];
      for (let j = a; j <= b; j++) {
        const k = addDays(dk, j);
        if (k > endDk) break;
        const x = pick(k);
        if (x != null) v.push(x);
      }
      return v;
    };
    const b = side(-AROUND_DAYS, -1), a = side(0, AROUND_DAYS - 1);
    if (b.length < MIN_SIDE || a.length < MIN_SIDE) return null;
    const mb = Math.round(median(b) as number), ma = Math.round(median(a) as number);
    return { before: mb, after: ma, delta: ma - mb };
  };
  const aroundRows: AroundRow[] = changes.map((c) => ({
    date: md(c.dk), name: c.item, verb: c.kind,
    rmssd: around(rm, c.dk), sdnn: around(sd, c.dk), rhr: around(hr, c.dk),
    others: othersText(changes.filter((o) => o !== c && Math.abs(daysBetween(c.dk, o.dk)) <= AROUND_DAYS).map((o) => md(o.dk))),
  }));

  // The Insights engine's own findings for these items. Never recomputed here.
  const idToLabel = new Map<string, string>();
  meds.forEach((m) => idToLabel.set(`med:${m.type}`, m.label));
  acts.forEach((a) => idToLabel.set(`activity:${a.type}`, a.label));
  const ins = input.insights;
  const pool = ins && !ins.demo && !ins.failed ? [...ins.correlations, ...ins.early] : [];
  const linkRows: LinkRow[] = pool
    .filter((c) => idToLabel.has(c.factorId))
    .map((c) => {
      const label = idToLabel.get(c.factorId)!;
      const dir = c.high > c.low ? 'higher' : 'lower';
      const days2 = c.note.replace(/^Next day · /, '').replace(' days with it, ', ' with, ');
      return {
        n: changedItems.get(label) ?? null,
        item: label,
        pattern: `${dir} ${c.lag ? 'next-day ' : ''}${c.metric}`,
        gap: c.deltaText,
        medians: c.detail,
        days: days2,
        confidence: c.tier === 'early' ? 'Early signal' : c.tier === 'unconfirmed' ? 'Unconfirmed' : c.confidence,
      };
    })
    .sort((a, b) => (a.n ?? Infinity) - (b.n ?? Infinity))
    .slice(0, LINKS_MAX);

  const morningRows: MorningRow[] = acts.map((a) => {
    // The morning after each day of it, against every other logged day since
    // it began that was not itself a morning after.
    const from = a.first < startDk ? startDk : a.first;
    const afterSet = new Set(a.dks.map((k) => addDays(k, 1)).filter((k) => k <= endDk));
    const others = keys.filter((k) => k >= from && loggedSet.has(k) && !afterSet.has(k));
    const vals = (pick: (dk: string) => number | null, ks: string[]) => ks.map(pick).filter((v): v is number => v != null);
    const cell = (xs: number[]) => (xs.length >= MIN_SIDE ? String(Math.round(median(xs) as number)) : '');
    const ra = vals(rm, [...afterSet]), ro = vals(rm, others);
    const ha = vals(hr, [...afterSet]), ho = vals(hr, others);
    return {
      name: a.label, rAfter: cell(ra), rOther: cell(ro), hAfter: cell(ha), hOther: cell(ho),
      nAfter: String(Math.max(ra.length, ha.length)), nOther: String(Math.max(ro.length, ho.length)),
    };
  }).filter((r) => r.rAfter || r.hAfter);

  const actRows: ActivityTableRow[] = acts
    .slice()
    .sort((a, b) => b.dks.length - a.dks.length || a.label.localeCompare(b.label))
    .map((a) => {
      const perDay = a.dks.map((k) => dayMins(a, k)).filter((v): v is number => v != null);
      const total = perDay.reduce((s, v) => s + v, 0);
      const sess = a.dks.flatMap((k) => a.sessions.get(k)!);
      const avg = sess.map((e) => num(e.avgHr)).filter((v): v is number => v != null);
      const max = sess.map((e) => num(e.maxHr)).filter((v): v is number => v != null);
      return {
        name: a.label,
        since: sinceCell(a.first),
        days: String(a.dks.length),
        total: total ? fmtDuration(total) : '',
        perDay: perDay.length ? fmtDuration(median(perDay) as number) : '',
        avgHr: avg.length ? String(Math.round(median(avg) as number)) : '',
        maxHr: max.length ? String(Math.max(...max)) : '',
      };
    });

  /* ---------- sources and methods ---------- */
  const src = new Set<string>();
  logged.forEach((k) => {
    trusted(days[k]).forEach((r) => {
      if (r.type !== 'hrv' && r.type !== 'restingHr') return;
      if (r.source === 'polar') src.add('Bluetooth heart rate strap');
      else if (r.source === 'camera') src.add('phone camera PPG');
      else if (r.source === 'watch' || r.watch) src.add('Apple Watch');
      else if (r.source === 'garmin') src.add('Garmin watch');
      if (r.imported && input.healthName) src.add(input.healthName);
    });
  });
  src.add('medications, doses and activities as logged by the patient');
  const methods = [
    charts.length ? `RMSSD and SDNN: the first resting HRV reading each morning. Charts: median of the last ${ROLL_DAYS} days, gaps bridged.` : '',
    changes.length ? 'Before and after figures and correlations in the data are associations only, not causes.' : '',
  ].filter(Boolean);

  const hrvN = logged.filter((k) => dayRmssd(days[k]) != null).length;
  const months: { at: number; text: string }[] = [];
  keys.forEach((k, i) => { if (i > 0 && dateFromKey(k).getDate() === 1) months.push({ at: i, text: md(k) }); });

  const base: Omit<MedsReportModel, 'pages'> = {
    periodText: `${md(startDk)} to ${mdy(endDk)}, ${REPORT_DAYS} days`,
    preparedText: mdy(endDk),
    patient: patientLine(state, endDk, units),
    coverageText: `${logged.length} of ${N} days logged${hrvN ? `, ${hrvN} HRV reading${hrvN === 1 ? '' : 's'}` : ''}`,
    axis: { n: N, months, first: md(startDk), last: md(endDk) },
    charts, changes, sources: [...src], methods, endDk,
  };

  const timeline: TimelineItem[] = [
    ...(medLines.length ? [{ kind: 'head' as const, text: 'Medications and supplements' }, ...medLines] : []),
    ...(actLines.length ? [{ kind: 'head' as const, text: 'Activities' }, ...actLines] : []),
  ];
  const detail: DetailBlock[] = [
    // The numbered changes come straight after the timeline: they are the
    // legend for its numbered lines, said once, never repeated per page.
    changeRows.length ? { kind: 'changes', rows: changeRows } : null,
    medRows.length ? { kind: 'meds', rows: medRows } : null,
    aroundRows.length ? { kind: 'around', rows: aroundRows } : null,
    linkRows.length ? { kind: 'links', rows: linkRows } : null,
    morningRows.length ? { kind: 'morning', rows: morningRows } : null,
    actRows.length ? { kind: 'activities', rows: actRows } : null,
  ].filter((b): b is DetailBlock => !!b);

  return { ...base, pages: paginate(base, timeline, detail) };
}

/** At most this many dates in an "Other changes" cell; the rest are counted.
 *  The cell is one line in a table that must stay inside the page. */
export const OTHERS_MAX = 3;
export function othersText(dates: string[]): string {
  const uniq = dates.filter((v, i, xs) => xs.indexOf(v) === i);
  if (!uniq.length) return 'none';
  const shown = uniq.slice(0, OTHERS_MAX).join(', ');
  return uniq.length > OTHERS_MAX ? `${shown} +${uniq.length - OTHERS_MAX} more` : shown;
}

/* ───────────────────────────── row labels and badges ───────────────────────────── */

/** Width of the date track in points: the live width less the label column. */
export const TRACK_PT = LIVE_PT - 1.45 * 72;
/** A note's character width at 8pt bold, erring wide, plus its white padding. */
const NOTE_CHAR_PT = 4.8;
const NOTE_PAD_PT = 4;
const NOTE_OFFSET_PT = 3;
/** Clear space kept between a note and anything else on its row. */
const NOTE_CLEAR_PT = 3;

/** A note's extent on the track, in points. */
export function noteExtent(t: { text: string; at: number; side: 'before' | 'after' }, n: number): [number, number] {
  const x = (t.at / n) * TRACK_PT;
  const w = t.text.length * NOTE_CHAR_PT + NOTE_PAD_PT;
  return t.side === 'before' ? [x - NOTE_OFFSET_PT - w, x - NOTE_OFFSET_PT] : [x + NOTE_OFFSET_PT, x + NOTE_OFFSET_PT + w];
}

/**
 * Keeps only the notes that fit: inside the track, clear of the row's own
 * marks (a note's white ground would hide them) and of every note already
 * placed. A note that cannot be placed is dropped, never squeezed in: the
 * numbered line and the change table still say when it happened.
 */
export function placeNotes<T extends { text: string; at: number; side: 'before' | 'after' }>(
  notes: T[], busy: [number, number][], n: number,
): T[] {
  const day = TRACK_PT / n;
  const taken: [number, number][] = busy.map(([a, b]) => [a * day, Math.max(b * day, a * day + 1)]);
  const hits = ([a, b]: [number, number]) => taken.some(([c, d]) => a < d + NOTE_CLEAR_PT && c < b + NOTE_CLEAR_PT);
  const out: T[] = [];
  notes.slice().sort((a, b) => a.at - b.at).forEach((t) => {
    const ext = noteExtent(t, n);
    if (ext[0] < 0 || ext[1] > TRACK_PT || hits(ext)) return;
    taken.push(ext);
    out.push(t);
  });
  return out;
}

/** A change badge is this wide, and two never sit closer than BADGE_STEP. */
export const BADGE_PT = 10;
const BADGE_STEP = 11;
export const BADGE_ROW_PT = 11;

/**
 * Where each change's numbered badge sits, as a percentage of the track and
 * a row. Badges are pushed apart where changes crowd, then pulled back from
 * the right edge, so every number stays on the page; a period too crowded for
 * one row alternates two. Each line still stands on its own day.
 */
export function badgeLayout(changes: Pick<MedsChange, 'at'>[], n: number): { left: number; row: number }[] {
  const half = BADGE_PT / 2;
  const fit = (xs: number[]): number[] | null => {
    const c = xs.slice();
    for (let i = 0; i < c.length; i++) c[i] = Math.max(c[i], half, i ? c[i - 1] + BADGE_STEP : -Infinity);
    for (let i = c.length - 1; i >= 0; i--) c[i] = Math.min(c[i], TRACK_PT - half, i < c.length - 1 ? c[i + 1] - BADGE_STEP : Infinity);
    return c.length && c[0] < half - 0.01 ? null : c;
  };
  const even = (k: number) => Array.from({ length: k }, (_, i) => (k > 1 ? half + (i * (TRACK_PT - BADGE_PT)) / (k - 1) : TRACK_PT / 2));
  const want = changes.map((c) => ((c.at + 0.5) / n) * TRACK_PT);
  const pct = (x: number) => (x / TRACK_PT) * 100;
  const one = fit(want);
  if (one) return one.map((x) => ({ left: pct(x), row: 0 }));
  const rows = [0, 1].map((r) => want.filter((_, i) => i % 2 === r));
  const placed = rows.map((xs) => fit(xs) ?? even(xs.length));
  return want.map((_, i) => ({ left: pct(placed[i % 2][Math.floor(i / 2)]), row: i % 2 }));
}

/** Rows of badges the marker strip needs. */
export const badgeRows = (m: Pick<MedsReportModel, 'changes' | 'axis'>) =>
  Math.max(1, ...badgeLayout(m.changes, m.axis.n).map((b) => b.row + 1));

/* ───────────────────────────── pagination ───────────────────────────── */

/*
 * Heights in points, from the comp's tokens, erring TALL: an overestimate
 * moves a row to the next page, an underestimate clips one (the page body is
 * `overflow: hidden`).
 */
// Measured in the print engine: header 54, footer chrome 22; a few points kept spare.
const PAGE_BASE = 792 - 72 - 57 /* header */ - 25 /* footer rule, logo, page line */;
export const footerHeight = (m: Pick<MedsReportModel, 'sources' | 'methods'>) =>
  linesOf([`Data capture: ${m.sources.join(', ')}.`, ...m.methods, FOOT_TAIL].join(' '), charsPerLine(LIVE_PT, 7)) * 9 + 2;
const GAP = 7;
export const CHART_H = 70;
export const CHART_GAP = 6;
export const MARK_PAD = 12;
export const ROW_H = 22;
export const HEAD_H = 20;
export const AXIS_H = 13;
const LABEL = 17;
const THEAD = 13;
const TROW = 12.6;

/** The charts block: its label, the marker strip and each chart. */
export const chartsHeight = (m: Pick<MedsReportModel, 'charts' | 'changes' | 'axis'>) =>
  LABEL + MARK_PAD + (badgeRows(m) - 1) * BADGE_ROW_PT + m.charts.length * CHART_H + Math.max(0, m.charts.length - 1) * CHART_GAP;

/** The key's entries, in order. Shared with the renderer so the height
 *  estimate packs exactly the entries that are drawn. */
export function keyEntries(m: Pick<MedsReportModel, 'charts'>, hasActs: boolean): { swatch: boolean; text: string }[] {
  return [
    { swatch: true, text: 'Taken' },
    { swatch: true, text: 'Day not logged' },
    { swatch: true, text: 'Gap: not taken' },
    { swatch: true, text: 'Started or stopped' },
    { swatch: true, text: 'Dose changed' },
    ...(m.charts.length ? [{ swatch: true, text: `Charts: ${ROLL_DAYS}-day median` }] : []),
    ...(hasActs ? [{ swatch: false, text: 'Activities: one mark per day, height is minutes' }] : []),
  ];
}
export const KEY_SWATCH = 14;
export const KEY_ITEM_GAP = 14;
const KEY_LINE = 13;
/** The key: one horizontal band sitting directly above the footer, its
 *  entries wrapping onto a second line only when they must. */
export function keyHeight(m: Pick<MedsReportModel, 'charts'>, hasActs: boolean): number {
  const charW = 8 * 0.56;
  let lines = 1;
  let x = 0;
  keyEntries(m, hasActs).forEach((e) => {
    const w = (e.swatch ? KEY_SWATCH + 4 : 0) + e.text.length * charW;
    if (x > 0 && x + KEY_ITEM_GAP + w > LIVE_PT) { lines++; x = w; } else x += (x > 0 ? KEY_ITEM_GAP : 0) + w;
  });
  return 5 /* rule + padding */ + lines * KEY_LINE;
}

const ITEM_H = (it: TimelineItem) => (it.kind === 'head' ? HEAD_H : ROW_H);

function detailRowH(b: DetailBlock): number {
  if (b.kind === 'around' || b.kind === 'links') return TROW + 0.6;
  return TROW;
}
/** A block's fixed part: label, column heads, and any note under it. */
function detailFixedH(b: DetailBlock): number {
  const note = b.kind === 'around' ? 24 : b.kind === 'links' ? 37 : 0;
  return LABEL + THEAD + note;
}

function paginate(m: Omit<MedsReportModel, 'pages'>, timeline: TimelineItem[], detail: DetailBlock[]): MedsPage[] {
  const body = PAGE_BASE - footerHeight(m);
  const pages: MedsPage[] = [];

  // Timeline pages: the charts and the key on each, rows in between. The
  // axis sits inside the charts block; one body gap before the key.
  const hasActs = timeline.some((t) => t.kind === 'activity');
  const fixed = chartsHeight(m) + AXIS_H + GAP + keyHeight(m, hasActs);
  const room = Math.max(ROW_H * 3, body - fixed);
  let i = 0;
  let lastUsed = 0;
  while (i < timeline.length) {
    const items: TimelineItem[] = [];
    let used = 0;
    // A continued list gets its heading again.
    if (timeline[i].kind !== 'head') {
      const head = [...timeline.slice(0, i)].reverse().find((t) => t.kind === 'head') as { kind: 'head'; text: string };
      items.push({ kind: 'head', text: `${head.text}, continued` });
      used += HEAD_H;
    }
    while (i < timeline.length && used + ITEM_H(timeline[i]) <= room) {
      // Never end a page on a heading with nothing under it.
      if (timeline[i].kind === 'head' && used + HEAD_H + ROW_H > room) break;
      items.push(timeline[i]);
      used += ITEM_H(timeline[i]);
      i++;
    }
    if (!items.some((t) => t.kind !== 'head')) { used += ITEM_H(timeline[i]); items.push(timeline[i]); i++; }
    pages.push({ kind: 'timeline', items, blocks: [] });
    lastUsed = fixed + used;
  }

  // Detail: blocks in order, a table split where the page runs out. The
  // first ones go under the last timeline page's key while it has room.
  const tail = pages[pages.length - 1];
  let cur: DetailPart[] = [];
  let host: { blocks: DetailPart[] } | null = tail && tail.kind === 'timeline' ? tail : null;
  let used = host ? lastUsed + GAP : 0;
  const flush = () => {
    if (host) host.blocks = cur;
    else if (cur.length) pages.push({ kind: 'detail', blocks: cur });
    host = null; cur = []; used = 0;
  };
  detail.forEach((block) => {
    let rows = block.rows.slice() as unknown[];
    let continued = false;
    while (rows.length) {
      const gap = cur.length || host ? GAP : 0;
      const fixedH = detailFixedH(block);
      const fit = Math.floor((body - used - gap - fixedH) / detailRowH(block));
      // Start a table on a new page rather than leave one or two rows behind.
      if (fit < Math.min(3, rows.length)) {
        if (cur.length || host) { flush(); continue; }
        // A fresh page that cannot hold even this takes what fits.
      }
      const take = Math.max(1, Math.min(rows.length, fit));
      cur.push({ ...block, rows: rows.slice(0, take), continued, first: !continued } as DetailPart);
      used += gap + fixedH + take * detailRowH(block);
      rows = rows.slice(take);
      if (rows.length) { flush(); continued = true; }
    }
  });
  flush();
  return pages;
}

/** Height of a detail page's blocks, for the tests' one-page check. */
export function detailPageHeight(blocks: DetailBlock[]): number {
  return blocks.reduce((h, b, i) => h + (i ? GAP : 0) + detailFixedH(b) + b.rows.length * detailRowH(b), 0);
}

/** Any page's estimated body height, by the same constants the pages were cut by. */
export function estimatePageHeight(m: MedsReportModel, page: MedsPage): number {
  if (page.kind === 'detail') return detailPageHeight(page.blocks);
  const rows = page.items.reduce((h, t) => h + ITEM_H(t), 0);
  const hasActs = m.pages.some((p) => p.kind === 'timeline' && p.items.some((t) => t.kind === 'activity'));
  const base = chartsHeight(m) + AXIS_H + GAP + keyHeight(m, hasActs) + rows;
  return page.blocks.length ? base + GAP + detailPageHeight(page.blocks) : base;
}
export const pageBodyHeight = (m: Pick<MedsReportModel, 'sources' | 'methods'>) => PAGE_BASE - footerHeight(m);
