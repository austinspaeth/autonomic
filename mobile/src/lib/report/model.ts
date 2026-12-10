/**
 * The Autonomic Report: the one-page PDF a patient hands their doctor.
 *
 * This module decides WHAT goes on the page; `html.ts` draws it. The layout is
 * the Claude Design comp "Visit Summary PDF" (Autonomic Report, one page), and
 * its spec board is the contract this file implements:
 *
 *   - Every module but the header and footer is optional, and an absent module
 *     is GONE: no "no data" rows, no empty headings. A half-width module whose
 *     partner is missing takes the full width.
 *   - It is ONE page. Drop and row limits are decided HERE, before rendering,
 *     from row counts (`fitToPage`); the page itself runs no script. The drop
 *     order is the spec's: Also tracked items go first (cycle, bowel, sleep,
 *     pacing), then the longest list shortens one row at a time down to its
 *     floor, and a shortened list ends with its "+ n more" line.
 *   - It reports measurements, never verdicts. No grades, no "normal", nothing
 *     coloured by how good it is. Changes are words and signs; the brand red is
 *     identity only. Unknown is an empty cell, never 0.
 *
 * Every figure goes through the app's own logic rather than a copy of it, for
 * the reason the CSV export does: `isTrustedReading` (a watch's one-minute
 * background HRV sample is absent here exactly as it is from the Journal),
 * `sleepGradeParts` for hours slept, `stagesForWindow` for awake minutes,
 * `summarizeGut` for the bowel line, `typesFor` so a
 * custom type keeps its own spelling.
 *
 * Pure: no React, no native, no store. The caller passes the state, the cycle
 * model and the few facts that live outside the journal.
 */
import { addDays, ageFromBirthday, dateFromKey } from '../dates';
import { summarizeGut } from '../digestion';
import { isTrustedReading } from '../hrvQuality';
import type { ScoreContext } from '../scoring';
import { sleepGradeParts, stagesForWindow, type DaysMap } from '../scoring/day';
import { findCycleInsight } from '../insights/cycle';
import type { CycleModel } from '../cycle/model';
import { hasAnyData } from '../export/csv';
import { BUILTIN, typesFor, type TypeKind } from '../typeResolve';
import { fmtHeight, fmtWeight, getUnits, waterNum, waterUnit, type UnitSystem } from '../units';
import { potsThresholdFor } from '../pots/live';
import type { AppState, DayRecord, Entry, TypeDef } from '../types';
import { SERIOUS, reportSymptomType } from './serious';

/** The window the report covers, ending on the day it is made. */
export const REPORT_DAYS = 90;
/** The trend column needs two full months of journal behind it. */
const TREND_MIN_SPAN = 60;
/** Each half of a trend needs this many values, or the change is noise. */
const TREND_MIN_POINTS = 5;

/** Row ceilings before any fitting (spec: "Rows" column). */
/** The serious symptoms (the Symptom Report's fixed list), in its order:
 *  the ones a clinician asks about first, however rarely they happened. */
const SERIOUS_ORDER = SERIOUS.map((s) => s.type);

const MAX = { findings: 5, also: 3, vitals: 8, stand: 10, symptoms: 12, meds: 12 } as const;
/** Floors a list may shorten to when the page is full (spec: drop order). */
const FLOOR = { findings: 3, stand: 4, symptoms: 3, meds: 5 } as const;

/* ───────────────────────────── the model ───────────────────────────── */

/** A run of text, bold or not. Sentences are built from these so the renderer
 *  can escape every piece and never has to parse markup out of a string. */
export interface Seg { t: string; b?: boolean }

export interface VitalRow { label: string; median: string; mean: string; range: string; n: number; trend: string }
export interface StandRow {
  date: string; lying: string; peak: string;
  /** The rise as shown ("+29"), and as a number for the bar. */
  rise: string; riseNum: number | null;
  bpLying: string; bp5: string; bp10: string;
}
export interface SymptomRow {
  label: string; days: number; of: number; change: string;
  /** A serious symptom (fainting, fall, chest pain, shortness of breath, near
   *  fainting): starred, listed first, never cut by the fit. */
  flag?: boolean;
}
export interface MedRow { label: string; dose: string; days: string; since: string; changed: boolean }

export interface ReportModel {
  /** Header lines. */
  periodText: string;
  preparedText: string;
  /** The patient line: the first part is set bold. Empty when nothing is filled in. */
  patient: string[];
  coverageText: string;
  findings: Seg[][];
  alsoTracked: { name: string; text: string }[];
  vitals: { rows: VitalRow[]; showTrend: boolean };
  /** `threshold` is the POTS-range rise for this patient's age (30, or 40
   *  for 12 to 19), which is where the reference line is drawn. */
  stand: { rows: StandRow[]; hasBp: boolean; more: number; threshold: number };
  symptoms: { rows: SymptomRow[]; priorText: string | null; more: number };
  meds: { rows: MedRow[]; more: number };
  /** "Data capture:" list for the footer. */
  sources: string[];
  /** How the measurements on the page were taken, for the footer: one
   *  sentence per method actually shown. */
  methods: string[];
  /** For the file name and the past-reports list. */
  startDk: string;
  endDk: string;
}

export interface ReportInput {
  state: AppState;
  ctx: ScoreContext;
  /** The last day the report covers (normally today). */
  endDk: string;
  /** The ambient cycle model, or null when tracking is off. */
  cycle: CycleModel | null;
  /** "Apple Health" or "Health Connect", for the capture list. */
  healthName: string;
  units?: UnitSystem;
}

/* ───────────────────────────── formatting ───────────────────────────── */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Oct 14". Fixed English month names: this is a document, and the layout is
 *  measured for them. */
export const md = (dk: string) => { const d = dateFromKey(dk); return `${MONTHS[d.getMonth()]} ${d.getDate()}`; };
export const mdy = (dk: string) => `${md(dk)}, ${dateFromKey(dk).getFullYear()}`;

/** The typographic minus, as the comp sets it. */
const MINUS = '−';
const signed = (v: number, fmt: (x: number) => string = (x) => String(x)) =>
  (v > 0 ? `+${fmt(v)}` : v < 0 ? `${MINUS}${fmt(-v)}` : fmt(0));

const hmLong = (h: number) => {
  const total = Math.round(h * 60);
  return `${Math.floor(total / 60)}h ${String(total % 60).padStart(2, '0')}m`;
};
const thousands = (v: number) => Math.round(v).toLocaleString('en-US');

export const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * A type's definition for an entry already in the journal. A fresh install
 * HIDES the built-in medication catalog from its pickers, but a hidden type an
 * entry still uses is still that type, and it keeps its built-in name here
 * rather than printing a registry key ("vitD3") on a page for a doctor.
 */
function defOf(state: AppState, kind: TypeKind, visible: Record<string, TypeDef>, type: string): TypeDef | undefined {
  return visible[type] ?? state.customTypes?.[kind]?.[type] ?? BUILTIN[kind][type];
}

const byTime = (a: Entry, b: Entry) => (String(a.time || '')).localeCompare(String(b.time || ''));
const shown = (d: DayRecord | undefined) => (d?.readings || []).filter(isTrustedReading).slice().sort(byTime);

/* ───────────────────────────── daily series ───────────────────────────── */

type Series = Map<string, number>;

/** One value per day, by the rule the app already uses for "the day's" reading. */
function seriesOf(days: DaysMap, keys: string[], pick: (d: DayRecord, dk: string) => number | null): Series {
  const out: Series = new Map();
  keys.forEach((k) => {
    const d = days[k];
    if (!d) return;
    const v = pick(d, k);
    if (v != null) out.set(k, v);
  });
  return out;
}

/** Last 30 days' median minus the 30 before, or null when either half is thin. */
function trendOf(s: Series, endDk: string): number | null {
  const recentFrom = addDays(endDk, -29);
  const priorFrom = addDays(endDk, -59);
  const recent: number[] = [], prior: number[] = [];
  s.forEach((v, k) => {
    if (k >= recentFrom && k <= endDk) recent.push(v);
    else if (k >= priorFrom && k < recentFrom) prior.push(v);
  });
  if (recent.length < TREND_MIN_POINTS || prior.length < TREND_MIN_POINTS) return null;
  return (median(recent) as number) - (median(prior) as number);
}

/**
 * The header's patient line, shared by every doctor report: the name when one
 * is set (the first part is set bold), then sex and age, height, weight and
 * the two devices that change how numbers read. Empty when nothing is filled.
 */
export function patientLine(state: AppState, endDk: string, units: UnitSystem): string[] {
  const prof = state.profile || ({} as AppState['profile']);
  const age = ageFromBirthday(prof?.birthday, dateFromKey(endDk));
  const sex = prof?.sex ? String(prof.sex) : '';
  const lead = [sex, age != null ? `${age} years` : ''].filter(Boolean).join(', ');
  const name = typeof prof?.name === 'string' ? prof.name.trim() : '';
  return [
    name,
    lead,
    fmtHeight(prof?.height, units),
    fmtWeight(prof?.weight, units),
    prof?.pacemaker ? 'Pacemaker' : '',
    prof?.cpap ? 'Uses CPAP' : '',
  ].filter(Boolean);
}

/* ───────────────────────────── the builder ───────────────────────────── */

export function buildReportModel(input: ReportInput): ReportModel {
  const { state, ctx, endDk, cycle, healthName } = input;
  const units = input.units ?? getUnits();
  const days = state.days as DaysMap;
  const startDk = addDays(endDk, -(REPORT_DAYS - 1));
  const windowKeys: string[] = [];
  for (let k = startDk; k <= endDk; k = addDays(k, 1)) windowKeys.push(k);
  const logged = windowKeys.filter((k) => hasAnyData(days[k]));
  const loggedN = logged.length;

  /* ---------- header ---------- */
  const age = ageFromBirthday(state.profile?.birthday, dateFromKey(endDk));
  const patient = patientLine(state, endDk, units);

  /* ---------- vitals ---------- */
  const firstOf = (d: DayRecord, type: string) => shown(d).find((r) => r.type === type);
  const rhr = seriesOf(days, logged, (d) => {
    const r = firstOf(d, 'restingHr');
    if (r) return num(r.hr);
    // The first baseline's average HR is the app's own resting-HR fallback.
    const b = firstOf(d, 'hrv');
    return b ? num(b.avgHr) : null;
  });
  const sys = seriesOf(days, logged, (d) => { const r = firstOf(d, 'bp'); return r && num(r.dia) != null ? num(r.sys) : null; });
  const dia = seriesOf(days, logged, (d) => { const r = firstOf(d, 'bp'); return r && num(r.sys) != null ? num(r.dia) : null; });
  const rmssd = seriesOf(days, logged, (d) => { const r = firstOf(d, 'hrv'); return r ? num(r.rmssd) : null; });
  const sdnn = seriesOf(days, logged, (d) => { const r = firstOf(d, 'hrv'); return r ? num(r.sdnn) : null; });
  const lowHr = seriesOf(days, logged, (d) => num(d.sleep?.hrLow));
  const sleepH = seriesOf(days, logged, (_d, k) => sleepGradeParts(days, k, ctx)?.hours ?? null);
  const steps = seriesOf(days, logged, (d) => { const s = num(d.load?.steps); return s && s > 0 ? s : null; });
  // A day with no water logged is unknown, never a day of drinking nothing.
  const fluids = seriesOf(days, logged, (d) => { const w = num(d.food?.water); return w && w > 0 ? w : null; });
  // Salt the same way, in mg of salt whatever the units setting.
  const salt = seriesOf(days, logged, (d) => { const s = num(d.food?.salt); return s && s > 0 ? s : null; });

  const journalKeys = Object.keys(days).filter((k) => hasAnyData(days[k])).sort();
  const firstEver = journalKeys[0];
  const showTrend = !!firstEver && firstEver <= addDays(endDk, -(TREND_MIN_SPAN - 1));

  const vitals: VitalRow[] = [];
  // `step` is the precision the change is shown at, so a change that rounds to
  // nothing reads as 0 rather than as "+0".
  const addVital = (label: string, s: Series, fmt: (v: number) => string, step: number) => {
    if (!s.size) return;
    const vals = [...s.values()];
    const t = showTrend ? trendOf(s, endDk) : null;
    vitals.push({
      label,
      median: fmt(median(vals) as number),
      mean: fmt(mean(vals) as number),
      range: `${fmt(Math.min(...vals))} to ${fmt(Math.max(...vals))}`,
      n: vals.length,
      trend: t == null ? '' : signed(Math.round(t / step) * step, fmt),
    });
  };
  const int = (v: number) => String(Math.round(v));
  addVital('Resting heart rate, bpm', rhr, int, 1);
  if (sys.size) {
    const sv = [...sys.values()], dv = [...dia.values()];
    const ts = showTrend ? trendOf(sys, endDk) : null;
    const td = showTrend ? trendOf(dia, endDk) : null;
    vitals.push({
      label: 'Blood pressure, mmHg',
      median: `${int(median(sv) as number)}/${int(median(dv) as number)}`,
      mean: `${int(mean(sv) as number)}/${int(mean(dv) as number)}`,
      range: `${int(Math.min(...sv))}/${int(Math.min(...dv))} to ${int(Math.max(...sv))}/${int(Math.max(...dv))}`,
      n: sv.length,
      trend: ts == null || td == null ? '' : `${signed(Math.round(ts))}/${signed(Math.round(td))}`,
    });
  }
  addVital('Baseline RMSSD, ms', rmssd, int, 1);
  addVital('Baseline SDNN, ms', sdnn, int, 1);
  addVital('Overnight lowest heart rate, bpm', lowHr, int, 1);
  addVital('Sleep duration', sleepH, hmLong, 1 / 60);
  // Fluids in the reader's units: litres to one place, or whole ounces.
  const water = (l: number) => (units === 'metric' ? waterNum(l, units, 1).toFixed(1) : String(waterNum(l, units)));
  addVital(`Fluid intake, ${waterUnit(units)}/day`, fluids, water, units === 'metric' ? 0.1 : 1);
  addVital('Salt intake, mg/day', salt, thousands, 10);
  addVital('Daily steps', steps, thousands, 10);

  /* ---------- stand tests ---------- */
  const tests: StandRow[] = [];
  let hasBp = false;
  [...windowKeys].reverse().forEach((k) => {
    shown(days[k]).filter((r) => r.type === 'standTest').reverse().forEach((r) => {
      const lying = num(r.baselineHr);
      const peak = num(r.peakHr);
      const delta = num(r.sustainedDelta) ?? num(r.peakDelta) ?? (lying != null && peak != null ? peak - lying : null);
      const rise = delta == null ? null : Math.abs(Math.round(delta));
      const marks = Array.isArray(r.standBp) ? (r.standBp as { min: number; sys: number; dia: number }[]) : [];
      const at = (m: number) => { const x = marks.find((b) => b.min === m); return x ? `${x.sys}/${x.dia}` : ''; };
      const bpLying = num(r.restSys) != null && num(r.restDia) != null ? `${r.restSys}/${r.restDia}` : '';
      const row: StandRow = {
        date: md(k), lying: lying == null ? '' : int(lying), peak: peak == null ? '' : int(peak),
        rise: rise == null ? '' : `+${rise}`, riseNum: rise,
        bpLying, bp5: at(5), bp10: at(10),
      };
      if (row.bpLying || row.bp5 || row.bp10) hasBp = true;
      if (row.lying || row.peak || row.rise) tests.push(row);
    });
  });

  /* ---------- symptoms ---------- */
  const symTypes = typesFor(state, 'symptoms');
  const priorEnd = addDays(startDk, -1);
  const priorStart = addDays(startDk, -REPORT_DAYS);
  const priorKeys: string[] = [];
  for (let k = priorStart; k <= priorEnd; k = addDays(k, 1)) if (hasAnyData(days[k])) priorKeys.push(k);
  // A comparison needs a prior period with enough logging to mean something.
  const comparePrior = priorKeys.length >= 14;
  const symSeen = new Set<string>();
  // A symptom the user made under a serious symptom's name counts as it.
  const symOf = (t: string) => reportSymptomType(state, t);
  logged.forEach((k) => (days[k]?.symptoms || []).forEach((e) => symSeen.add(symOf(e.type))));
  const symDays = (keys: string[], type: string) => keys.filter((k) => (days[k]?.symptoms || []).some((e) => symOf(e.type) === type)).length;
  const symptoms: SymptomRow[] = [...symSeen].map((type) => {
    const n = symDays(logged, type);
    const change = comparePrior ? n - symDays(priorKeys, type) : null;
    const rank = SERIOUS_ORDER.indexOf(type);
    return {
      label: defOf(state, 'symptoms', symTypes, type)?.label ?? type,
      days: n, of: loggedN,
      change: change == null ? '' : change === 0 ? 'same' : signed(change),
      rank: rank < 0 ? SERIOUS_ORDER.length : rank,
      ...(rank >= 0 ? { flag: true } : {}),
    };
  }).sort((a, b) => a.rank - b.rank || b.days - a.days || a.label.localeCompare(b.label))
    .map(({ rank: _rank, ...row }) => row);

  /* ---------- medications ---------- */
  const medTypes = typesFor(state, 'meds');
  const medSeen = new Set<string>();
  logged.forEach((k) => (days[k]?.meds || []).forEach((e) => medSeen.add(e.type)));
  const anyMedOn = (k: string, except: string) => (days[k]?.meds || []).some((e) => e.type !== except);
  // "Started" is only honest when the journal was there to see the before.
  const journalBefore = journalKeys.some((k) => k < startDk && k >= addDays(startDk, -30));
  const meds: (MedRow & { taken: number })[] = [...medSeen].map((type) => {
    const def = defOf(state, 'meds', medTypes, type);
    const taken = logged.filter((k) => (days[k]?.meds || []).some((e) => e.type === type));
    const first = taken[0], last = taken[taken.length - 1];
    const before = journalKeys.some((k) => k < startDk && k >= addDays(startDk, -30) && (days[k]?.meds || []).some((e) => e.type === type));

    // Stopped: no dose in the last week, a regimen before it, and other doses
    // still being logged after it, or "stopped" would really be "stopped logging".
    const after = logged.filter((k) => k > last);
    const stopped = last <= addDays(endDk, -7) && taken.length >= 5
      && after.length >= 5 && after.filter((k) => anyMedOn(k, type)).length >= after.length * 0.5;
    const started = !before && journalBefore && first > startDk;

    const spanKeys = logged.filter((k) => k >= (before ? startDk : first) && k <= (stopped ? last : endDk));
    const doses = taken.map((k) => (days[k]?.meds || []).filter((e) => e.type === type));
    const perDay = median(doses.map((d) => d.length)) || 1;
    // The dose field is free text that holds its own unit ("400 mg", "2
    // capsules"), so the most common text IS the dose. A bare number takes the
    // type's unit when it declares one.
    const unit = (def?.fields || []).find((f) => f.key === 'amount')?.unit;
    const amounts = doses.flat()
      .map((e) => (e.amount == null ? '' : String(e.amount).trim()))
      .filter(Boolean)
      .map((a) => (unit && /^\d+(\.\d+)?$/.test(a) ? `${a} ${unit}` : a.replace(/^(\d+(?:\.\d+)?)([a-zA-Z]+)$/, '$1 $2')));
    const mode = (() => {
      if (!amounts.length) return null;
      const counts = new Map<string, number>();
      amounts.forEach((a) => counts.set(a, (counts.get(a) || 0) + 1));
      return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    })();
    const regular = spanKeys.length && taken.length / spanKeys.length >= 0.8;
    const freq = !regular ? '' : perDay >= 3 ? `${Math.round(perDay)} times daily` : perDay >= 2 ? 'twice daily' : 'daily';
    const dose = [mode ?? '', freq].filter(Boolean).join(' ');

    let since: string;
    if (stopped) since = `Stopped ${md(addDays(last, 1))}`;
    else if (started) since = `Started ${md(first)}`;
    else if (before) since = `Before ${md(startDk)}`;
    else since = `Since ${md(first)}`;

    return {
      label: def?.label ?? type, dose, days: `${taken.length} of ${spanKeys.length}`,
      since, changed: stopped || started, taken: taken.length,
    };
  }).sort((a, b) => Number(b.changed) - Number(a.changed) || b.taken - a.taken || a.label.localeCompare(b.label));

  /* ---------- key findings ---------- */
  const findings: Seg[][] = [];
  const rises = tests.map((t) => t.riseNum).filter((v): v is number => v != null);
  if (rises.length === 1) {
    const t = tests.find((x) => x.riseNum != null)!;
    findings.push([
      { t: `One stand test on ${t.date}: standing heart rate rose ` }, { t: `${rises[0]} bpm`, b: true },
      { t: t.lying && t.peak ? ` (${t.lying} to ${t.peak}).` : '.' },
    ]);
  } else if (rises.length > 1) {
    // Newest first, as the table beside it reads.
    const recent = rises.slice(0, 3);
    findings.push([
      { t: 'Standing heart rate rose a ' }, { t: `median ${Math.round(median(rises) as number)} bpm`, b: true },
      { t: ` across ${rises.length} stand tests (range ${Math.min(...rises)} to ${Math.max(...rises)}).` },
      ...(rises.length > 3 ? [{ t: ` The three most recent rises were ${recent.slice(0, 2).join(', ')} and ${recent[2]} bpm.` }] : []),
    ]);
  }
  const trendSentence = (s: Series, unit: string) => {
    const t = showTrend ? trendOf(s, endDk) : null;
    if (t == null) return '';
    const r = Math.round(t);
    return r === 0 ? ' The last 30 days matched the 30 before.' : ` The last 30 days were ${Math.abs(r)} ${unit} ${r < 0 ? 'lower' : 'higher'} than the 30 before.`;
  };
  if (rhr.size >= 3) {
    findings.push([
      { t: 'Resting heart rate ' }, { t: `median ${Math.round(median([...rhr.values()]) as number)} bpm`, b: true },
      { t: ` over ${rhr.size} days.${trendSentence(rhr, 'bpm')}` },
    ]);
  }
  if (rmssd.size >= 3) {
    findings.push([
      { t: 'Baseline RMSSD ' }, { t: `median ${Math.round(median([...rmssd.values()]) as number)} ms`, b: true },
      { t: ` over ${rmssd.size} days.${trendSentence(rmssd, 'ms')}` },
    ]);
  }
  const changes = meds.filter((m) => m.changed).slice(0, 3);
  if (changes.length) {
    const segs: Seg[] = [];
    changes.forEach((m, i) => {
      if (i) segs.push({ t: ' ' });
      const isStop = m.since.startsWith('Stopped');
      segs.push({ t: m.label, b: true });
      segs.push({ t: `${!isStop && m.dose ? ` ${m.dose}` : ''} was ${isStop ? 'stopped' : 'started'} ${m.since.replace(/^(Stopped|Started) /, '')}.` });
    });
    findings.push(segs);
  }
  // The serious symptoms lead the symptom findings: they are the first thing
  // a clinician asks about, however rarely they happened.
  const faints = symptoms.filter((r) => r.flag);
  if (faints.length) {
    const segs: Seg[] = [];
    faints.forEach((r, i) => {
      if (i) segs.push({ t: i === faints.length - 1 ? ' and ' : ', ' });
      segs.push({ t: `${r.label} on ${r.days} ${r.days === 1 ? 'day' : 'days'}`, b: true });
    });
    segs.push({ t: ` of ${loggedN} logged.` });
    findings.push(segs);
  }
  const common = symptoms.filter((r) => !r.flag);
  if (common.length) {
    const top = common.reduce((a, r) => (r.days > a.days ? r : a));
    findings.push([
      { t: top.label, b: true },
      { t: ` was the most frequent symptom, reported on ${top.days} of ${loggedN} logged days.` },
    ]);
  }

  /* ---------- also tracked ---------- */
  const also: { key: 'sleep' | 'bowel' | 'cycle'; name: string; text: string }[] = [];
  if (sleepH.size >= 3) {
    const awake = logged.map((k) => stagesForWindow(days[k]?.sleep)?.awake).filter((v): v is number => v != null);
    const highs = logged.map((k) => num(days[k]?.sleep?.hrHigh)).filter((v): v is number => v != null);
    const parts = [`Median ${hmLong(median([...sleepH.values()]) as number)}.`];
    if (awake.length >= 3) parts.push(`Awake median ${Math.round(median(awake) as number)}m.`);
    if (lowHr.size >= 3 && highs.length >= 3) parts.push(`Overnight HR ${int(median([...lowHr.values()]) as number)} to ${int(median(highs) as number)} bpm.`);
    also.push({ key: 'sleep', name: 'Sleep', text: parts.join(' ') });
  }
  const gut = summarizeGut(days, windowKeys);
  if (gut && gut.trackedDays >= 7 && gut.movements) {
    also.push({
      key: 'bowel', name: 'Bowel',
      text: `Movement on ${gut.daysWithMovement} of ${gut.trackedDays} days. Formed (types 3 to 4) in ${gut.forms.formed} of ${gut.movements}.`,
    });
  }
  if (cycle && cycle.mode !== 'pregnant') {
    const bits: string[] = [];
    const ml = cycle.stats?.medianLength;
    if (ml != null && cycle.completeCycles >= 2) bits.push(`Median ${Math.round(ml)} days, n ${cycle.completeCycles}.`);
    const ins = findCycleInsight(cycle, days, ctx);
    const row = ins && ins.kind === 'ready' ? ins.rows.find((r) => r.id === 'baseline') : null;
    if (row && row.luteal != null && row.follicular != null) bits.push(`RMSSD luteal ${Math.round(row.luteal)} ms, follicular ${Math.round(row.follicular)} ms.`);
    if (bits.length) also.push({ key: 'cycle', name: 'Cycle', text: bits.join(' ') });
  }

  /* ---------- capture sources ---------- */
  const src = new Set<string>();
  logged.forEach((k) => {
    const d = days[k];
    shown(d).forEach((r) => {
      if (r.source === 'polar') src.add('Bluetooth heart rate strap');
      else if (r.source === 'camera') src.add('phone camera PPG');
      else if (r.source === 'watch' || r.watch) src.add('Apple Watch');
      else if (r.source === 'garmin') src.add('Garmin watch');
      if (r.imported) src.add(healthName);
      if (r.type === 'bp') src.add('home blood pressure cuff');
    });
    if (d?.sleep?.imported) src.add(`${healthName} sleep`);
    if ((d?.symptoms || []).length) src.add('self-reported symptoms');
  });

  /* ---------- methods, for the footer ---------- */
  const threshold = potsThresholdFor(age);
  const methods: string[] = [];
  if (rmssd.size || sdnn.size) {
    methods.push('HRV (RMSSD, SDNN) is a 5 minute resting reading taken in the morning, not a 24 hour Holter value.');
  }
  if (tests.length) {
    methods.push(`Stand test: heart rate at rest lying down, then standing for up to 10 minutes. Rise is the mean of the last standing minute minus the lying baseline, or the peak rise where not recorded. Reference line ${threshold} bpm${threshold === 40 ? ' (ages 12 to 19)' : ''}.`);
  }

  const model: ReportModel = {
    periodText: `${md(startDk)} to ${mdy(endDk)}, ${REPORT_DAYS} days`,
    preparedText: mdy(endDk),
    patient,
    coverageText: `${loggedN} of ${REPORT_DAYS} days logged`,
    findings: findings.slice(0, MAX.findings),
    alsoTracked: also.slice(0, MAX.also).map(({ name, text }) => ({ name, text })),
    vitals: { rows: vitals.slice(0, MAX.vitals), showTrend: showTrend && vitals.some((v) => v.trend) },
    stand: { rows: tests.slice(0, MAX.stand), hasBp, more: Math.max(0, tests.length - MAX.stand), threshold },
    symptoms: {
      rows: symptoms.slice(0, MAX.symptoms),
      priorText: comparePrior ? `Change vs ${md(priorStart)} to ${md(priorEnd)}` : null,
      more: Math.max(0, symptoms.length - MAX.symptoms),
    },
    meds: { rows: meds.slice(0, MAX.meds).map(({ taken: _t, ...m }) => m), more: Math.max(0, meds.length - MAX.meds) },
    sources: [...src],
    methods,
    startDk, endDk,
  };
  // Remember which Also-tracked key each row is, for the drop order.
  return fitToPage(model, also.slice(0, MAX.also).map((a) => a.key));
}

/* ───────────────────────────── fitting ───────────────────────────── */

/*
 * Heights in points, from the comp's tokens. The estimate errs TALL: an
 * overestimate costs a row that would have fitted, an underestimate a row the
 * page clips (the body is `overflow: hidden`, so it can never spill onto a
 * second sheet, but a clipped table is worse than a shortened one).
 */
const PAGE_BASE = 792 - 72 - 60 /* header */ - 27 /* footer rule, logo */;
/** The footer grows with the method notes, at 7pt on 9pt lines. */
const footerHeight = (m: ReportModel) =>
  linesOf([`Data capture: ${m.sources.join(', ')}.`, ...m.methods, FOOT_TAIL].join(' '), charsPerLine(LIVE_PT, 7)) * 9 + 2;
export const FOOT_TAIL = "Patient self-tracked with consumer devices. Not a diagnostic document. Generated on the patient's device by Autonomic. autonomic.care";
export const pageBody = (m: ReportModel) => PAGE_BASE - footerHeight(m);
const GAP = 7;
const LABEL = 17;
const THEAD = 13;
const ROW = 12.2;
const MORE = 12.5;
/** Characters per line at each width: Inconsolata at width 115 is 0.56 em. */
export const LIVE_PT = 8.5 * 72 - 0.55 * 2 * 72;
export const charsPerLine = (widthPt: number, sizePt: number) => Math.max(10, Math.floor(widthPt / (sizePt * 0.56)));
export const linesOf = (text: string, cpl: number) => {
  // Greedy word wrap, which is what the engine does.
  let lines = 1, col = 0;
  text.split(/\s+/).forEach((w) => {
    const need = col ? w.length + 1 : w.length;
    if (col + need > cpl && col) { lines++; col = w.length; } else col += need;
  });
  return lines;
};
const segText = (segs: Seg[]) => segs.map((s) => s.t).join('');

export function estimateHeight(m: ReportModel): number {
  const parts: number[] = [];
  const gutter = 18;
  const alsoOn = m.alsoTracked.length > 0;
  if (m.findings.length || alsoOn) {
    const fW = m.findings.length && alsoOn ? (LIVE_PT - gutter) * 7 / 12 : LIVE_PT;
    const aW = m.findings.length ? (LIVE_PT - gutter) * 5 / 12 : LIVE_PT;
    const fCpl = charsPerLine(fW - 15, 9);
    const fH = m.findings.length ? LABEL + m.findings.reduce((s, f) => s + linesOf(segText(f), fCpl) * 12 + 2.5, 0) : 0;
    const aCpl = charsPerLine(aW - 50, 8.5);
    const aH = alsoOn ? LABEL + m.alsoTracked.reduce((s, a) => s + linesOf(a.text, aCpl) * 12 + 3.5, 0) : 0;
    parts.push(Math.max(fH, aH));
  }
  if (m.vitals.rows.length) parts.push(LABEL + THEAD + m.vitals.rows.length * ROW);
  if (m.stand.rows.length) parts.push(LABEL + THEAD + m.stand.rows.length * ROW + (m.stand.more ? MORE : 0));
  const symH = m.symptoms.rows.length ? LABEL + THEAD + m.symptoms.rows.length * ROW + (m.symptoms.more ? MORE : 0) : 0;
  const medH = m.meds.rows.length ? LABEL + THEAD + m.meds.rows.length * ROW + (m.meds.more ? MORE : 0) : 0;
  if (symH || medH) parts.push(Math.max(symH, medH));
  return parts.reduce((s, h) => s + h, 0) + Math.max(0, parts.length - 1) * GAP;
}

/** The spec's drop order, applied until the page holds everything left. */
export function fitToPage(model: ReportModel, alsoKeys: string[] = []): ReportModel {
  const m: ReportModel = {
    ...model,
    findings: [...model.findings],
    alsoTracked: [...model.alsoTracked],
    stand: { ...model.stand, rows: [...model.stand.rows] },
    symptoms: { ...model.symptoms, rows: [...model.symptoms.rows] },
    meds: { ...model.meds, rows: [...model.meds.rows] },
  };
  const keys = [...alsoKeys];
  const ALSO_DROP = ['cycle', 'bowel', 'sleep'];

  // 1. Also tracked, one item at a time.
  for (const drop of ALSO_DROP) {
    if (estimateHeight(m) <= pageBody(m)) return m;
    const i = keys.indexOf(drop);
    if (i >= 0) { keys.splice(i, 1); m.alsoTracked.splice(i, 1); }
  }

  // 2. The longest list shortens first, one row at a time, to its floor.
  for (let guard = 0; guard < 60 && estimateHeight(m) > pageBody(m); guard++) {
    const lists = [
      { len: m.symptoms.rows.length, floor: FLOOR.symptoms, cut: () => { m.symptoms.rows.pop(); m.symptoms.more++; } },
      { len: m.meds.rows.length, floor: FLOOR.meds, cut: () => { m.meds.rows.pop(); m.meds.more++; } },
      { len: m.stand.rows.length, floor: FLOOR.stand, cut: () => { m.stand.rows.pop(); m.stand.more++; } },
      { len: m.findings.length, floor: FLOOR.findings, cut: () => { m.findings.pop(); } },
    ].filter((l) => l.len > l.floor).sort((a, b) => b.len - a.len);
    if (!lists.length) break;
    lists[0].cut();
  }
  return m;
}
