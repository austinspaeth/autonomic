/**
 * The Stand Test Report: every stand test on one page, for the clinician
 * working up orthostatic intolerance.
 *
 * This module decides WHAT the page says; `standHtml.ts` draws it. The layout
 * is the Claude Design comp "Stand Test Report" (one page, S3 "Every curve
 * overlaid"), in the Autonomic Report's type and rules:
 *
 *   - Every test is drawn as its RISE above its own lying heart rate, so all
 *     tests share one axis and the age's reference (30 bpm, 40 at 12 to 19)
 *     is one dashed line.
 *   - Recency is shade: the latest test is the heavy ink line and each older
 *     one is lighter than the one after it. Greys only, so it survives a
 *     photocopy or a fax, and the two ends are labelled in words.
 *   - The chart holds the `CHART_MAX` most recent tests with a curve; past
 *     that the lines merge into a band. The table lists every test the page
 *     has room for, newest first, and says how many earlier ones it left out.
 *   - A hand-entered test has four readings, not a trace, so it is a table
 *     row and never a curve (the same rule `pots/manual.ts` sets for the app).
 *   - Measurements, never verdicts. Unknown is an empty cell, never 0.
 *
 * Pure: the caller passes the journal and a reader for each test's stored
 * heart-rate series (the waveform sidecar).
 */
import { ageFromBirthday, dateFromKey } from '../dates';
import { potsThresholdFor, type HrPoint } from '../pots/live';
import type { ManualStandReading } from '../pots/manual';
import { isTrustedReading } from '../hrvQuality';
import type { UnitSystem } from '../units';
import type { AppState, Entry } from '../types';
import { charsPerLine, FOOT_TAIL, linesOf, LIVE_PT, md, mdy, median, num, patientLine } from './model';

/** Most tests the chart draws. Past this the grey lines merge into a band. */
export const CHART_MAX = 12;
/** The chart's time axis, in seconds around the moment of standing. */
export const LYING_SHOWN_SEC = 120;
export const STAND_SHOWN_SEC = 600;
/** One chart point per this many seconds, each the mean of its window. */
export const BIN_SEC = 10;
/** The table's standing marks, in minutes. */
export const MARKS_MIN = [1, 3, 5, 10] as const;
/** The longest gap between two samples still counted as watched time. */
const MAX_SAMPLE_GAP_SEC = 15;

const MINUS = '−';

export interface StandCurve {
  /** 0 = oldest drawn, 1 = latest: the renderer turns it into a grey. */
  shade: number;
  latest: boolean;
  /** Rise above lying, one per `BIN_SEC` from LYING_SHOWN_SEC before standing;
   *  null where no sample fell in the window. */
  points: (number | null)[];
  date: string;
}

export interface StandTableRow {
  date: string;
  time: string;
  /** Ended before the full ten minutes standing. */
  early: boolean;
  lying: string;
  marks: string[];
  peak: string;
  rise: string;
  riseNum: number | null;
  over: string;
  bp: string[];
}

export interface StandKpi { label: string; value: string; sub: string }

export interface StandReportModel {
  periodText: string;
  preparedText: string;
  patient: string[];
  testsText: string;
  threshold: number;
  kpis: StandKpi[];
  chart: {
    curves: StandCurve[];
    /** Tests with a curve that were left off the chart. */
    omitted: number;
    /** Tests with no curve (hand entered, or a series that was not kept). */
    noCurve: number;
    yMin: number;
    yMax: number;
  } | null;
  table: { rows: StandTableRow[]; hasBp: boolean; more: number };
  protocol: string;
  sources: string[];
  methods: string[];
  endDk: string;
}

export interface StandReportInput {
  state: AppState;
  endDk: string;
  units: UnitSystem;
  /** The stored heart-rate series of a test, by entry id. */
  seriesOf: (id: string) => HrPoint[] | null | undefined;
}

interface Test {
  dk: string;
  e: Entry;
  lying: number | null;
  peak: number | null;
  rise: number | null;
  series: HrPoint[] | null;
  standAt: number | null;
}

/** "7:50a", the comp's clock. */
function clock(time: unknown): string {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(time || ''));
  if (!m) return '';
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]}${h < 12 ? 'a' : 'p'}`;
}

const signedInt = (v: number) => (v > 0 ? `+${v}` : v < 0 ? `${MINUS}${-v}` : '0');

/** "9m 10s", to the nearest 10 seconds, or "none". */
function dur(sec: number): string {
  const s = Math.round(sec / 10) * 10;
  if (s <= 0) return 'none';
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/** Every stand test in the journal, newest first. */
export function standTests(state: AppState): { dk: string; e: Entry }[] {
  const out: { dk: string; e: Entry }[] = [];
  Object.keys(state.days || {}).forEach((dk) => {
    (state.days[dk]?.readings || []).forEach((e) => {
      if (e.type === 'standTest' && isTrustedReading(e)) out.push({ dk, e });
    });
  });
  return out.sort((a, b) => (b.dk + String(b.e.time || '')).localeCompare(a.dk + String(a.e.time || '')));
}

/** Mean heart rate over the samples with `from <= t <= to`, or null. */
function meanIn(series: HrPoint[], from: number, to: number): number | null {
  let sum = 0, n = 0;
  for (const s of series) if (s.t >= from && s.t <= to) { sum += s.bpm; n++; }
  return n ? sum / n : null;
}

/** The test's curve: rise above lying in `BIN_SEC` windows around the stand. */
export function riseCurve(series: HrPoint[], standAt: number, lying: number): (number | null)[] {
  const bins = (LYING_SHOWN_SEC + STAND_SHOWN_SEC) / BIN_SEC + 1;
  const sum = new Array<number>(bins).fill(0);
  const cnt = new Array<number>(bins).fill(0);
  const t0 = standAt - LYING_SHOWN_SEC;
  for (const s of series) {
    const i = Math.round((s.t - t0) / BIN_SEC);
    if (i < 0 || i >= bins) continue;
    sum[i] += s.bpm;
    cnt[i]++;
  }
  return sum.map((v, i) => (cnt[i] ? Math.round((v / cnt[i] - lying) * 10) / 10 : null));
}

/** Seconds standing at `threshold` or more above lying, from the series. */
export function timeOver(series: HrPoint[], standAt: number, lying: number, threshold: number): number {
  const standing = series.filter((s) => s.t > standAt).sort((a, b) => a.t - b.t);
  let total = 0;
  for (let i = 0; i + 1 < standing.length; i++) {
    const dt = standing[i + 1].t - standing[i].t;
    if (dt > 0 && dt <= MAX_SAMPLE_GAP_SEC && standing[i].bpm - lying >= threshold) total += dt;
  }
  return total;
}

/* ───────────────────────────── the builder ───────────────────────────── */

export function buildStandReportModel(input: StandReportInput): StandReportModel | null {
  const { state, endDk, units, seriesOf } = input;
  const found = standTests(state).filter((t) => t.dk <= endDk);
  if (!found.length) return null;
  const age = ageFromBirthday(state.profile?.birthday, dateFromKey(endDk));
  const threshold = potsThresholdFor(age);

  const tests: Test[] = found.map(({ dk, e }) => {
    const lying = num(e.baselineHr);
    const peak = num(e.peakHr);
    const delta = num(e.sustainedDelta) ?? num(e.peakDelta) ?? (lying != null && peak != null ? peak - lying : null);
    const raw = e.source === 'manual' ? null : seriesOf(e.id);
    const series = Array.isArray(raw) && raw.length > 1 ? raw : null;
    return { dk, e, lying, peak, rise: delta == null ? null : Math.round(delta), series, standAt: num(e.standAt) };
  });

  /* ---------- the summary strip ---------- */
  const n = tests.length;
  const first = tests[n - 1], latest = tests[0];
  const lyings = tests.map((t) => t.lying).filter((v): v is number => v != null);
  const peaks = tests.map((t) => t.peak).filter((v): v is number => v != null);
  const rises = tests.map((t) => t.rise).filter((v): v is number => v != null);
  const med = (xs: number[]) => (xs.length ? String(Math.round(median(xs) as number)) : '');
  const many = n > 1;
  const kpis: StandKpi[] = [
    { label: 'Tests', value: String(n), sub: many ? `${md(first.dk)} to ${md(latest.dk)}` : md(latest.dk) },
    { label: 'Lying HR', value: med(lyings), sub: many ? 'bpm, median' : 'bpm' },
    { label: 'Peak standing HR', value: med(peaks), sub: many ? 'bpm, median' : 'bpm' },
    {
      label: 'Rise',
      value: rises.length ? signedInt(Math.round(median(rises) as number)) : '',
      sub: many && rises.length > 1 ? `bpm, median. Range ${Math.min(...rises)} to ${Math.max(...rises)}` : 'bpm',
    },
    { label: 'Latest rise', value: latest.rise == null ? '' : signedInt(latest.rise), sub: `bpm, ${md(latest.dk)}` },
  ];

  /* ---------- the chart ---------- */
  const drawable = tests.filter((t) => t.series && t.standAt != null && t.lying != null);
  const drawn = drawable.slice(0, CHART_MAX);
  let chart: StandReportModel['chart'] = null;
  if (drawn.length) {
    // Oldest first, so the latest is painted last and sits on top.
    const curves: StandCurve[] = drawn.slice().reverse().map((t, i, all) => ({
      shade: all.length > 1 ? i / (all.length - 1) : 1,
      latest: i === all.length - 1,
      points: riseCurve(t.series as HrPoint[], t.standAt as number, t.lying as number),
      date: md(t.dk),
    }));
    const vals = curves.flatMap((c) => c.points).filter((v): v is number => v != null);
    const lo = Math.min(...vals), hi = Math.max(...vals);
    chart = {
      curves,
      omitted: drawable.length - drawn.length,
      noCurve: n - drawable.length,
      yMin: Math.min(-10, Math.floor(lo / 10) * 10),
      yMax: Math.max(threshold + 30, Math.ceil(hi / 10) * 10),
    };
  }

  /* ---------- the table ---------- */
  let hasBp = false;
  const rows: StandTableRow[] = tests.map((t) => {
    const e = t.e;
    const manual = Array.isArray(e.standReadings) ? (e.standReadings as ManualStandReading[]) : [];
    const bpMarks = Array.isArray(e.standBp) ? (e.standBp as { min: number; sys: number; dia: number }[]) : [];
    const markHr = (m: number): number | null => {
      const typed = manual.find((r) => r.min === m);
      if (typed) return typed.hr;
      if (!t.series || t.standAt == null) return null;
      const at = t.standAt + m * 60;
      return meanIn(t.series, at - BIN_SEC, at);
    };
    const bpAt = (m: number) => {
      const x = bpMarks.find((b) => b.min === m) ?? manual.find((r) => r.min === m && r.sys != null && r.dia != null);
      return x && x.sys != null && x.dia != null ? `${x.sys}/${x.dia}` : '';
    };
    const bp = [
      num(e.restSys) != null && num(e.restDia) != null ? `${e.restSys}/${e.restDia}` : '',
      bpAt(5),
      bpAt(10),
    ];
    if (bp.some(Boolean)) hasBp = true;
    const over = t.series && t.standAt != null && t.lying != null
      ? dur(timeOver(t.series, t.standAt, t.lying, threshold))
      : '';
    return {
      date: md(t.dk),
      time: clock(e.time),
      early: e.endedEarly === true,
      lying: t.lying == null ? '' : String(Math.round(t.lying)),
      marks: MARKS_MIN.map((m) => { const v = markHr(m); return v == null ? '' : String(Math.round(v)); }),
      peak: t.peak == null ? '' : String(Math.round(t.peak)),
      rise: t.rise == null ? '' : signedInt(t.rise),
      riseNum: t.rise,
      over,
      bp,
    };
  });

  /* ---------- words ---------- */
  const src = new Set<string>();
  tests.forEach(({ e }) => {
    if (e.source === 'polar') src.add('chest strap heart rate');
    else if (e.source === 'watch') src.add('Apple Watch heart rate');
    else if (e.source === 'manual') src.add('heart rate entered by hand');
  });
  if (hasBp) src.add('home blood pressure cuff');

  const protocolParts = [
    'Protocol: 5 min lying, then 10 min standing still.',
    'Lying HR is the mean of the last 2 min lying. Minute columns are 10\u00a0s averages.',
  ];
  if (rows.some((r) => r.early)) protocolParts.push('* Ended before 10 min.');
  if (tests.some((t) => t.e.source === 'manual')) protocolParts.push('Hand-entered tests have readings at 1, 3, 5 and 10 min and no curve.');

  const methods = [
    `Rise is the mean of the last standing minute minus lying HR, or the peak rise where not recorded. Reference line ${threshold} bpm${threshold === 40 ? ' (ages 12 to 19)' : ''}.`,
  ];

  const early = rows.filter((r) => r.early).length;
  const model: StandReportModel = {
    periodText: `${dateFromKey(first.dk).getFullYear() === dateFromKey(endDk).getFullYear() ? md(first.dk) : mdy(first.dk)} to ${mdy(endDk)}, every test`,
    preparedText: mdy(endDk),
    patient: patientLine(state, endDk, units),
    testsText: `${n} recorded${early ? `, ${early} ended early` : ''}`,
    threshold,
    kpis,
    chart,
    table: { rows, hasBp, more: 0 },
    protocol: protocolParts.join(' '),
    sources: [...src],
    methods,
    endDk,
  };
  return fitStandToPage(model);
}

/* ───────────────────────────── fitting ───────────────────────────── */

/*
 * Heights in points, from the comp's tokens, erring TALL: an overestimate
 * costs a row that would have fitted, an underestimate a row the page clips.
 */
const PAGE_BASE = 792 - 72 - 60 /* header */ - 27 /* footer rule, logo */;
const GAP = 7;
const LABEL = 17;
const THEAD = 13;
const ROW = 12.2;
const MORE = 12.5;
/** The summary strip: label, figure, up to two lines under it, the rule. */
const KPI_H = 10 + 20 + 20 + 7;
/** Chart module: label, legend, plot, time axis. */
export const PLOT_H = 150;
const CHART_H = LABEL + 19 + PLOT_H + 14;
/** The line under the chart naming what it left out, when there is one. */
const chartNoteH = (m: StandReportModel) => (m.chart && (m.chart.omitted || m.chart.noCurve) ? 15 : 0);

const footerH = (m: StandReportModel) =>
  linesOf([`Data capture: ${m.sources.join(', ')}.`, ...m.methods, FOOT_TAIL].join(' '), charsPerLine(LIVE_PT, 7)) * 9 + 2;

export function standPageBody(m: StandReportModel): number {
  return PAGE_BASE - footerH(m);
}

export function estimateStandHeight(m: StandReportModel): number {
  const protocol = linesOf(m.protocol, charsPerLine(LIVE_PT, 8)) * 11.5 + 1;
  const table = LABEL + THEAD * 2 + m.table.rows.length * ROW + (m.table.more ? MORE : 0) + protocol;
  const parts = [KPI_H, m.chart ? CHART_H + chartNoteH(m) : 0, table].filter(Boolean);
  return parts.reduce((s, h) => s + h, 0) + (parts.length - 1) * GAP;
}

/** The table gives up its oldest rows until the page holds everything. */
export function fitStandToPage(model: StandReportModel): StandReportModel {
  const m: StandReportModel = { ...model, table: { ...model.table, rows: [...model.table.rows] } };
  while (m.table.rows.length > 1 && estimateStandHeight(m) > standPageBody(m)) {
    m.table.rows.pop();
    m.table.more++;
  }
  return m;
}
