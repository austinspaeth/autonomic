/**
 * The Symptom Report: what the page says, decided before anything is drawn.
 * Pure (no store, no native), so every rule below is under test.
 *
 * Rules, each from the design's own spec:
 * - SERIOUS symptoms are a fixed list in a fixed order (`SERIOUS`) and always
 *   come first: in a box at the top whether or not any were logged (a doctor
 *   reading "Fainting 0" learns something), then first in the strips and the
 *   table whenever they were logged. Everything else follows by days logged.
 * - Counts are DAYS, not entries: three entries in one day count once, and
 *   the denominator is days LOGGED, so a day with nothing in the journal is
 *   unknown, never symptom-free.
 * - Severity is the WORST grade given that day (`severityOf`), and a day with
 *   no grade is "Not rated", never Mild.
 * - "Last 30 vs prior 30" is a count of days in each window, blank when
 *   either window holds too few logged days to compare. It is timing only.
 * - Nothing is called better or worse.
 */
import { addDays, dateFromKey } from '../dates';
import { hasAnyData } from '../export/csv';
import { BUILTIN, typesFor } from '../typeResolve';
import { severityOf, type Severity } from '../symptomSeverity';
import type { AppState, DayRecord, TypeDef } from '../types';
import type { UnitSystem } from '../units';
import { SERIOUS, SERIOUS_TYPES, reportSymptomType } from './serious';
import { FOOT_TAIL, LIVE_PT, REPORT_DAYS, charsPerLine, linesOf, md, mdy, patientLine } from './model';

export { SERIOUS, reportSymptomType };

/** Each of the two 30-day windows needs this many logged days to compare. */
export const WINDOW_DAYS = 30;
export const WINDOW_MIN_LOGGED = 10;

const MINUS = '−';
const signed = (v: number) => (v > 0 ? `+${v}` : v < 0 ? `${MINUS}${-v}` : '0');

export interface SeriousBox { name: string; days: number; last: string | null }

export interface SymptomLine {
  type: string;
  name: string;
  serious: boolean;
  /** Day indexes (0 = first day of the window) the symptom was logged on. */
  marks: number[];
  days: number;
  /** Days at each worst grade, then days with no grade at all. */
  mild: number; moderate: number; severe: number; unrated: number;
  /** Signed text ("+2", "−4", "0"), or '' when it cannot be compared. */
  change: string;
  last: string;
}

export type SymptomBlock =
  | { kind: 'box' }
  | { kind: 'strips'; rows: SymptomLine[]; continued: boolean; last: boolean }
  | { kind: 'table'; rows: SymptomLine[]; continued: boolean };

export interface SymptomPage { blocks: SymptomBlock[] }

export interface SymptomReportModel {
  periodText: string;
  preparedText: string;
  patient: string[];
  coverageText: string;
  axis: { n: number; months: { i: number; label: string }[]; first: string; last: string };
  /** Day indexes with nothing logged: the strips' small grey ticks. */
  unlogged: number[];
  logged: number;
  serious: SeriousBox[];
  lines: SymptomLine[];
  /** Whether any line has a day with no grade (the table's Not rated column). */
  anyUnrated: boolean;
  pages: SymptomPage[];
  sources: string[];
  methods: string[];
}

export interface SymptomReportInput {
  state: AppState;
  endDk: string;
  units: UnitSystem;
  /** "Apple Health" / "Health Connect", named when any symptom came from it. */
  healthName?: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const RANK: Record<Severity, number> = { Mild: 0, Moderate: 1, Severe: 2 };

/** Whether the journal holds a symptom in the report's window. */
export function hasSymptomsIn(state: AppState, endDk: string): boolean {
  const from = addDays(endDk, -(REPORT_DAYS - 1));
  return Object.keys(state.days || {}).some((k) => k >= from && k <= endDk && (state.days[k]?.symptoms || []).length > 0);
}

export function buildSymptomReportModel(input: SymptomReportInput): SymptomReportModel | null {
  const { state, endDk, units } = input;
  const days = (state.days || {}) as Record<string, DayRecord>;
  const startDk = addDays(endDk, -(REPORT_DAYS - 1));
  const keys: string[] = [];
  for (let k = startDk; k <= endDk; k = addDays(k, 1)) keys.push(k);
  const N = keys.length;
  const isLogged = keys.map((k) => hasAnyData(days[k]));
  const logged = isLogged.filter(Boolean).length;

  const visible = typesFor(state, 'symptoms');
  const defOf = (type: string): TypeDef | undefined =>
    visible[type] ?? state.customTypes?.symptoms?.[type] ?? BUILTIN.symptoms[type];

  // Per type, per day: whether it was logged, and the worst grade that day.
  interface Acc { days: Set<number>; worst: Map<number, Severity> }
  const acc = new Map<string, Acc>();
  let entries = 0;
  let imported = false;
  keys.forEach((k, i) => {
    (days[k]?.symptoms || []).forEach((e) => {
      if (!e.type) return;
      entries++;
      if (e.imported) imported = true;
      const type = reportSymptomType(state, e.type);
      if (!acc.has(type)) acc.set(type, { days: new Set(), worst: new Map() });
      const a = acc.get(type)!;
      a.days.add(i);
      const s = severityOf(e);
      if (s && (!a.worst.has(i) || RANK[s] > RANK[a.worst.get(i)!])) a.worst.set(i, s);
    });
  });
  if (!acc.size) return null;

  // The two 30-day windows, ending on the report's last day.
  const recentFrom = N - WINDOW_DAYS;
  const priorFrom = N - 2 * WINDOW_DAYS;
  const loggedIn = (a: number, b: number) => isLogged.slice(Math.max(0, a), b).filter(Boolean).length;
  const comparable = priorFrom >= 0
    && loggedIn(recentFrom, N) >= WINDOW_MIN_LOGGED
    && loggedIn(priorFrom, recentFrom) >= WINDOW_MIN_LOGGED;

  const lineOf = (type: string, a: Acc): SymptomLine => {
    const marks = [...a.days].sort((x, y) => x - y);
    const count = (s: Severity) => [...a.worst.values()].filter((v) => v === s).length;
    const mild = count('Mild'); const moderate = count('Moderate'); const severe = count('Severe');
    const recent = marks.filter((i) => i >= recentFrom).length;
    const prior = marks.filter((i) => i >= priorFrom && i < recentFrom).length;
    const seriousName = SERIOUS.find((s) => s.type === type)?.name;
    return {
      type,
      name: seriousName ?? defOf(type)?.label ?? type,
      serious: !!seriousName,
      marks,
      days: marks.length,
      mild, moderate, severe,
      unrated: marks.length - mild - moderate - severe,
      change: comparable ? signed(recent - prior) : '',
      last: md(keys[marks[marks.length - 1]]),
    };
  };

  const all = [...acc.entries()].map(([t, a]) => lineOf(t, a));
  const serious = SERIOUS.map((s) => all.find((l) => l.type === s.type)).filter((l): l is SymptomLine => !!l);
  const others = all
    .filter((l) => !SERIOUS_TYPES.has(l.type))
    .sort((a, b) => b.days - a.days || a.name.localeCompare(b.name));
  const lines = [...serious, ...others];

  const months: { i: number; label: string }[] = [];
  keys.forEach((k, i) => {
    const d = dateFromKey(k);
    if (d.getDate() === 1) months.push({ i, label: `${MONTHS[d.getMonth()]} 1` });
  });

  const sources = ['symptoms as logged by the patient, each with an optional severity (mild, moderate, severe)'];
  if (imported && input.healthName) sources.push(`symptoms logged in ${input.healthName}`);
  const methods = [
    'Counts are days with the symptom out of days logged: three entries in one day count once, and a day with nothing logged is unknown, not symptom-free.',
    'Severity is the worst grade given that day.',
    'Last 30 vs prior 30 compares those days and shows timing only.',
    'Fainting, fall, chest pain, shortness of breath and near fainting are always listed first.',
  ];

  const base: Omit<SymptomReportModel, 'pages'> = {
    periodText: `${md(startDk)} to ${mdy(endDk)}, ${REPORT_DAYS} days`,
    preparedText: mdy(endDk),
    patient: patientLine(state, endDk, units),
    coverageText: `${logged} of ${N} days logged, ${entries} symptom ${entries === 1 ? 'entry' : 'entries'}`,
    axis: { n: N, months, first: md(startDk), last: md(endDk) },
    unlogged: isLogged.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0),
    logged,
    serious: SERIOUS.map((s) => {
      const l = all.find((x) => x.type === s.type);
      return { name: s.name, days: l?.days ?? 0, last: l ? l.last : null };
    }),
    lines,
    anyUnrated: lines.some((l) => l.unrated > 0),
    sources,
    methods,
  };
  return { ...base, pages: paginate(base) };
}

/* ───────────────────────────── pagination ─────────────────────────────
 *
 * The page body is `overflow: hidden`, so every page is fitted before it is
 * drawn, from heights that err TALL: an overestimate moves a row to the next
 * page, an underestimate clips one. Measured in the print engine.
 */
const PAGE_BASE = 792 - 72 - 57 /* header */ - 25 /* footer rule, logo, page line */;
const GAP = 7;
export const BOX_H = 56;
const LABEL = 17;
const THEAD = 13;
const STRIP_ROW = 13;
const AXIS = 12;
const LEGEND = 14;
const TROW = 12.6;
const GROUP_ROW = 20;
/** A part is never split off with fewer rows than this. */
const MIN_PART = 3;

export const footerHeight = (m: Pick<SymptomReportModel, 'sources' | 'methods'>) =>
  linesOf([`Data capture: ${m.sources.join(', ')}.`, ...m.methods, FOOT_TAIL].join(' '), charsPerLine(LIVE_PT, 7)) * 9 + 2;
export const pageBodyHeight = (m: Pick<SymptomReportModel, 'sources' | 'methods'>) => PAGE_BASE - footerHeight(m);

/** Group heads ("Serious symptoms", "Other symptoms") a run of table rows needs. */
function groupHeads(rows: SymptomLine[]): number {
  const s = rows.some((r) => r.serious) ? 1 : 0;
  const o = rows.some((r) => !r.serious) ? 1 : 0;
  return s + o;
}

export function blockHeight(b: SymptomBlock): number {
  if (b.kind === 'box') return BOX_H;
  if (b.kind === 'strips') return LABEL + THEAD + b.rows.length * STRIP_ROW + AXIS + (b.last ? LEGEND : 0);
  return LABEL + THEAD + groupHeads(b.rows) * GROUP_ROW + b.rows.length * TROW;
}

export function estimatePageHeight(page: SymptomPage): number {
  return page.blocks.reduce((h, b, i) => h + blockHeight(b) + (i ? GAP : 0), 0);
}

function paginate(m: Omit<SymptomReportModel, 'pages'>): SymptomPage[] {
  const body = pageBodyHeight(m);
  const pages: SymptomPage[] = [{ blocks: [{ kind: 'box' }] }];
  let used = BOX_H;
  const room = () => body - used - GAP;
  const newPage = () => { pages.push({ blocks: [] }); used = -GAP; };

  // Lay a list of rows down as one or more parts of the same block.
  const place = (rows: SymptomLine[], make: (rows: SymptomLine[], continued: boolean, last: boolean) => SymptomBlock) => {
    let i = 0;
    let continued = false;
    while (i < rows.length) {
      // As many rows as fit here; if fewer than MIN_PART would (and more are
      // left than that), the block starts on a fresh page instead.
      let n = 0;
      while (i + n < rows.length && blockHeight(make(rows.slice(i, i + n + 1), continued, i + n + 1 === rows.length)) <= room()) n++;
      const left = rows.length - i;
      if (n < Math.min(MIN_PART, left) && pages[pages.length - 1].blocks.length) { newPage(); continue; }
      n = Math.max(1, n);
      const part = make(rows.slice(i, i + n), continued, i + n === rows.length);
      pages[pages.length - 1].blocks.push(part);
      used += GAP + blockHeight(part);
      i += n;
      continued = true;
    }
  };

  place(m.lines, (rows, continued, last) => ({ kind: 'strips', rows, continued, last }));
  place(m.lines, (rows, continued) => ({ kind: 'table', rows, continued }));
  return pages;
}

