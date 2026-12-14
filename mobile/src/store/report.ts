/**
 * The doctor reports' shell (the Autonomic Report, the Stand Test Report, the
 * Medication and Activity Report and the Symptom Report): build the page, print it to a PDF, keep it.
 *
 * `lib/report` decides what the page says and draws it as HTML; this file is
 * the impure half. It reads the journal, hands the HTML to expo-print (the
 * OS print engine, offline), and keeps the PDF in the app's own documents
 * folder under `Autonomic Reports/`, one file per day it was made
 * per kind (making a second one the same day replaces the first, since it
 * covers the same tests and days with newer data).
 *
 * It also owns the "Generating report" pill's state, as a tiny external store,
 * because the pill and the sheet that shows the result live in the root layout
 * while the tap that starts it lives in the Reports tab.
 *
 * Those PDFs are the user's health data in plain form, so "Clear all data"
 * deletes the folder (`deleteAllReports`), the rule CLAUDE.md sets for anything
 * computed FROM the journal.
 */
import * as FileSystem from 'expo-file-system/legacy';
import { getState, getWaveform } from './store';
import { pingPdfReport } from './ping';
import { getCycleModel } from '../lib/cycle/ambient';
import { REPORT_DAYS, buildReportModel } from '../lib/report/model';
import { fontFaceCss, renderReportHtml, withFonts } from '../lib/report/html';
import { buildStandReportModel, standTests } from '../lib/report/stand';
import { renderStandReportHtml } from '../lib/report/standHtml';
import { buildMedsReportModel } from '../lib/report/meds';
import { renderMedsReportHtml } from '../lib/report/medsHtml';
import { buildSymptomReportModel, hasSymptomsIn } from '../lib/report/symptoms';
import { renderSymptomReportHtml } from '../lib/report/symptomsHtml';
import { buildInsights, type InsightReport } from '../lib/insights';
import { getCachedInsights } from '../lib/insights/cache';
import { insightsAnchor } from '../lib/insights/anchorMemory';
import { findingMemory } from '../lib/insights/findingMemory';
import { pressureMemory } from '../lib/insights/pressureMemory';
import { profileCtx } from '../lib/scoring';
import { addDays, todayKey } from '../lib/dates';
import { getUnits } from '../lib/units';
import { healthAppName } from '../lib/health';
import { logError } from '../lib/diagnostics/errorLog';
import { noteCrumb } from '../lib/diagnostics/breadcrumbs';

export const REPORTS_DIR_NAME = 'Autonomic Reports';
const reportsDir = () => `${FileSystem.documentDirectory}${encodeURI(REPORTS_DIR_NAME)}/`;

/** The pill reads as a step, not a flicker: a report built in 80ms still
 *  shows "Generating report" long enough to be read. */
const MIN_PILL_MS = 900;

/** The doctor reports this store makes. */
export type ReportKind = 'visit' | 'stand' | 'meds' | 'symptoms';

/** Each kind's title, which is also the start of its file name. */
export const REPORT_TITLES: Record<ReportKind, string> = {
  visit: 'Autonomic Report',
  stand: 'Stand Test Report',
  meds: 'Meds & Activities',
  symptoms: 'Symptom Report',
};

/** The start of each kind's file name, where it differs from the title: a
 *  file in the Files app has no card around it to say it is a report. */
const FILE_STEMS: Partial<Record<ReportKind, string>> = { meds: 'Meds & Activities Report' };

export interface ReportFile {
  kind: ReportKind;
  /** "Autonomic Report", "Stand Test Report". */
  title: string;
  /** file:// URI of the stored PDF. */
  uri: string;
  /** The name it is stored and offered under ("Autonomic Report 2026-12-08.pdf"). */
  name: string;
  /** The day it was made (its last covered day). */
  dk: string;
  /** The page itself, for the preview card. Absent for a report listed from
   *  disk, which is previewed from the file. */
  html?: string;
}

export const reportFileName = (kind: ReportKind, dk: string) => `${FILE_STEMS[kind] ?? REPORT_TITLES[kind]} ${dk}.pdf`;
/** The page the PDF was printed from, kept beside it for the preview card:
 *  Android's WebView cannot draw a PDF, and the HTML is the same page. */
const pageNameFor = (pdfName: string) => pdfName.replace(/\.pdf$/, '.html');

/* ───────────────────────────── generating ───────────────────────────── */

type Phase = 'idle' | 'generating';
let phase: Phase = 'idle';
let result: ReportFile | null = null;
let failure: string | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export function subscribeReport(fn: () => void): () => void {
  subs.add(fn);
  return () => { subs.delete(fn); };
}
export const reportPhase = (): Phase => phase;

/** Bumped whenever the stored set changes other than by a new report (a
 *  delete), so a list of past reports knows to read the folder again. */
let version = 0;
export const reportsVersion = (): number => version;

/** The finished report, handed over ONCE to whoever opens the card. */
export function takeReportResult(): ReportFile | null {
  const r = result;
  result = null;
  return r;
}
/** Why the last run failed, handed over once. */
export function takeReportFailure(): string | null {
  const f = failure;
  failure = null;
  return f;
}

/** The page as HTML, from the journal as it stands. */
export function buildReportHtml(kind: ReportKind, endDk: string = todayKey()): string {
  const state = getState();
  if (kind === 'symptoms') {
    const model = buildSymptomReportModel({ state, endDk, units: getUnits(), healthName: healthAppName() });
    if (!model) throw new Error('no symptoms');
    return renderSymptomReportHtml(model);
  }
  if (kind === 'meds') {
    const model = buildMedsReportModel({
      state, endDk, units: getUnits(), healthName: healthAppName(), insights: insightsFor(endDk),
    });
    if (!model) throw new Error('no meds or activities');
    return renderMedsReportHtml(model);
  }
  if (kind === 'stand') {
    const model = buildStandReportModel({
      state, endDk, units: getUnits(),
      // The 1 Hz trace each strap or watch test keeps in the waveform sidecar.
      seriesOf: (id) => getWaveform(id)?.sampledHr,
    });
    if (!model) throw new Error('no stand tests');
    return renderStandReportHtml(model);
  }
  const model = buildReportModel({
    state,
    ctx: profileCtx(state.profile),
    endDk,
    cycle: getCycleModel(),
    healthName: healthAppName(),
    units: getUnits(),
  });
  return renderReportHtml(model);
}

/**
 * The Insights findings the meds report quotes: the screen's own cached build
 * when there is one, so the PDF says what the Insights tab says, otherwise a
 * fresh build with the same retention memory. READ-ONLY on that memory: a
 * printed page is not the Insights screen, and must not change what it keeps.
 * A failure costs the page its links, never the page.
 */
function insightsFor(dk: string): InsightReport | null {
  const state = getState();
  const anchor = insightsAnchor();
  try {
    const hit = getCachedInsights(state, dk, false, anchor);
    if (hit) return hit;
    const mem = findingMemory();
    return buildInsights(state, dk, {
      anchor,
      retain: { correlations: mem.correlationIds, change: mem.changeId },
      pressure: pressureMemory(),
    });
  } catch (e) {
    logError('report.insights', e);
    return null;
  }
}

/** Whether the journal holds a symptom for the Symptom Report. */
export const hasSymptoms = (dk: string = todayKey()): boolean => hasSymptomsIn(getState(), dk);

/** Whether the journal holds anything for the Medication and Activity Report. */
export function hasMedsOrActivities(dk: string = todayKey()): boolean {
  const days = getState().days || {};
  const from = addDays(dk, -(REPORT_DAYS - 1));
  return Object.keys(days).some((k) => k >= from && k <= dk && ((days[k]?.meds || []).length > 0 || (days[k]?.activities || []).length > 0));
}

/** Whether the journal holds a stand test to make a Stand Test Report from. */
export const hasStandTests = (): boolean => standTests(getState()).length > 0;

/**
 * Start a report. A second tap while one is generating is ignored: the pill
 * is already saying so.
 */
export function startReport(kind: ReportKind = 'visit'): void {
  if (phase === 'generating') return;
  phase = 'generating';
  result = null;
  failure = null;
  noteCrumb(`report:${kind}`);
  emit();
  const started = Date.now();
  // A frame for the pill to appear before the synchronous build runs.
  setTimeout(() => {
    void generate(kind).then(
      (file) => { result = file; pingPdfReport(kind); },
      (e) => {
        logError('report.generate', e);
        failure = 'The report could not be made. Please try again.';
      },
    ).finally(() => {
      const wait = Math.max(0, MIN_PILL_MS - (Date.now() - started));
      setTimeout(() => { phase = 'idle'; emit(); }, wait);
    });
  }, 60);
}

/** The two report faces as @font-face rules, read from their .woff2 assets
 *  the first time a report is made and kept for the session. Read here, never
 *  at module scope: the launch bundle carries only the asset references. The
 *  page is printed offline by the OS print engine, which cannot reach the
 *  app's assets, so the bytes still travel inside the page as base64. A font
 *  that cannot be read FAILS the report rather than printing without it, since
 *  a fallback face reflows every column the layout was measured for. */
let fontCss: Promise<string> | null = null;
function reportFontCss(): Promise<string> {
  if (!fontCss) {
    fontCss = (async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Asset } = require('expo-asset') as typeof import('expo-asset');
      const read = async (mod: number) => {
        const asset = await Asset.fromModule(mod).downloadAsync();
        const uri = asset.localUri ?? asset.uri;
        return FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
      };
      const [manrope, inconsolata] = await Promise.all([
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        read(require('../../assets/report/Manrope.woff2')),
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        read(require('../../assets/report/Inconsolata.woff2')),
      ]);
      return fontFaceCss(manrope, inconsolata);
    })();
    // A failed read is not remembered: the next tap tries again.
    fontCss.catch((e) => { fontCss = null; logError('report.fonts', e); });
  }
  return fontCss;
}

async function generate(kind: ReportKind): Promise<ReportFile> {
  // Loaded here, not at module scope: a binary built before expo-print was
  // added (an OTA reaching an older build) must fail this tap, not the launch.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Print = require('expo-print') as typeof import('expo-print');
  const dk = todayKey();
  const html = withFonts(buildReportHtml(kind, dk), await reportFontCss());
  // US Letter at 72 points per inch. The page sets its own margins (@page is
  // margin 0), so the engine adds none.
  const printed = await Print.printToFileAsync({
    html, width: 612, height: 792, margins: { left: 0, top: 0, right: 0, bottom: 0 },
  });

  const dir = reportsDir();
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
  const name = reportFileName(kind, dk);
  const dest = `${dir}${encodeURIComponent(name)}`;
  await FileSystem.deleteAsync(dest, { idempotent: true });
  await FileSystem.moveAsync({ from: printed.uri, to: dest });
  await FileSystem.writeAsStringAsync(`${dir}${encodeURIComponent(pageNameFor(name))}`, html).catch(() => {});
  return { kind, title: REPORT_TITLES[kind], uri: dest, name, dk, html };
}

/* ───────────────────────────── stored reports ───────────────────────────── */

const NAME_RE = /^(Autonomic Report|Stand Test Report|Meds & Activities Report|Medication and Activity Report|Symptom Report) (\d{4}-\d{2}-\d{2})\.pdf$/;
const KIND_OF: Record<string, ReportKind> = {
  'Autonomic Report': 'visit', 'Stand Test Report': 'stand',
  // The second spelling is the name the first builds of this report used.
  'Meds & Activities Report': 'meds', 'Medication and Activity Report': 'meds',
  'Symptom Report': 'symptoms',
};

/** Every stored report, newest first. */
export async function listReports(): Promise<ReportFile[]> {
  const dir = reportsDir();
  try {
    const info = await FileSystem.getInfoAsync(dir);
    if (!info.exists) return [];
    const names = await FileSystem.readDirectoryAsync(dir);
    return names
      .map((raw) => {
        const name = decodeURIComponent(raw);
        const m = NAME_RE.exec(name);
        return m ? { kind: KIND_OF[m[1]], title: REPORT_TITLES[KIND_OF[m[1]]], uri: `${dir}${encodeURIComponent(name)}`, name, dk: m[2] } : null;
      })
      .filter((r): r is ReportFile => !!r)
      // Newest first; on one day, in the order the tiles are laid out.
      .sort((a, b) => b.dk.localeCompare(a.dk) || a.name.localeCompare(b.name));
  } catch (e) {
    logError('report.list', e);
    return [];
  }
}

/** The stored page for a listed report, or null when it was not kept. */
export async function readReportPage(file: ReportFile): Promise<string | null> {
  if (file.html) return file.html;
  try {
    return await FileSystem.readAsStringAsync(`${reportsDir()}${encodeURIComponent(pageNameFor(file.name))}`);
  } catch {
    return null;
  }
}

export async function deleteReport(file: ReportFile): Promise<void> {
  await FileSystem.deleteAsync(file.uri, { idempotent: true });
  await FileSystem.deleteAsync(`${reportsDir()}${encodeURIComponent(pageNameFor(file.name))}`, { idempotent: true });
  version += 1;
  emit();
}

/** Clear all data: every stored PDF goes with the journal they were made from. */
export async function deleteAllReports(): Promise<void> {
  try {
    await FileSystem.deleteAsync(reportsDir(), { idempotent: true });
  } catch (e) {
    logError('report.clear', e);
  }
}
