/**
 * The Autonomic Report drawn as one self-contained HTML page, for the OS print
 * engine to turn into a PDF (expo-print: WKWebView on iOS, WebView on Android).
 *
 * The markup and every token are the Claude Design comp's ("Visit Summary
 * PDF", Autonomic Report, one page): Letter at real size, Inconsolata at width
 * 115 for everything but the title, Manrope 800 for the title and wordmark,
 * hairline rules, and exactly two graphics, both one SVG rect per row. Its
 * template rules hold here too:
 *
 *   - One file, offline: fonts are embedded base64, bars and the mark are
 *     inline SVG, nothing is fetched. The fonts are NOT in this module: they
 *     are two .woff2 assets (assets/report/) that the shell reads only when a
 *     report is made, and `withFonts` puts into `FONTS_SLOT`. Inlined here
 *     they were 137 KB of string in the launch bundle, loaded on every start
 *     and every background wake-up to print a page people make rarely.
 *   - No scripts. What fits was decided by `fitToPage` before this ran.
 *   - Print-safe fills: every bar and track is an SVG rect, never a CSS
 *     background a print engine may drop.
 *   - Meaning without colour: changes are bold words and signs, the reference
 *     line is labelled, and the brand red (#E03127) carries no information.
 *   - Unknown is an empty cell, never 0.
 *
 * Pure: a string in, a string out.
 */
import { FOOT_TAIL, type ReportModel, type Seg } from './model';

/** The page at CSS pixels (96 per inch): the preview scales from this. */
export const PAGE_W_PX = 816;
export const PAGE_H_PX = 1056;

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const segs = (xs: Seg[]) => xs.map((s) => (s.b ? `<b>${esc(s.t)}</b>` : esc(s.t))).join('');

/** The Autonomic mark (logo.svg), the same path `BrandMark` draws in the app.
 *  Copied rather than imported because that component module pulls in
 *  react-native-svg, and this file has to stay pure. */
const BRAND_D = 'M293.47,286.32c-4.46,4.22-10.3,6.66-16.35,5.93-3.48-.42-7.26-1.31-9.97-3.53-6.53-5.36-9.98-11.85-12.82-19.66l-6-16.52c-.7-1.92-2.25-5.38-4.84-4.46-1.75.62-3.73,3.12-4.77,4.6l-5.63,7.99-8.79,11.7c-6.3,8.39-19.54,18.71-29.89,17.9l-6.48-.51c-4.3-.34-8.27-3.21-11.33-5.88-4.21-3.67-6.39-7.98-8.81-12.83l-4.65-9.3c-1.86-.98-4.91-.41-6.58.79l-11.95,8.61c-11.19,8.06-20.99,12.9-35,14.63l-6.23.77-5.72.73-50.4-.09-15.68-.47-20.32-.53c-2.75-.07-5.85-.24-8.17-1.27-3.37-1.5-3.85-5.08-2.13-7.9,1.21-2,3.01-3.46,5.6-3.46h13.32s4.57.6,4.57.6l55.95-.21,14.35-1.23c5.96-.51,11.84-1.12,17.4-2.99l4.92-1.65c11.1-3.73,24.06-16.18,34.12-21.26,9.88-4.99,20.87-2.07,25.91,6.9l2.34,4.16,5.51,10.59c2.24,4.3,7.95,4.99,12.13,2.7,3.35-1.83,6.32-3.88,8.78-6.75l5.99-7.01,3.95-5.09,12.8-19.17,2.97-3.97,6.79-6.82,4.56-2.18c5.89-.5,8.8-.13,13.21,3.5,8.2,6.75,12.49,25.08,15.25,36.25,1.65,6.66,5.03,14.66,10.94,11.97,4.15-1.89,7.02-5.33,9.62-8.93,1.04-1.44,1.98-2.59,1.72-4.52l-.97-7.06-.52-20.66-.02-15.07.34-20.7.7-10.1.48-14.85,1.01-13.58.93-13.45.44-7.08.81-6.52.48-7.94.46-5.02,1.1-9.46.87-6.06.5-5.32.99-6.07.98-6,.91-6.06,1.12-7.9.99-5.45.97-4.47,1.6-7.2,3.86-15.93,4.45-13.28c2.78-8.29,7.98-18.87,15.74-22.18,6.82-2.91,13.44.51,17.2,6.76,4.18,6.95,5.75,14.56,6.84,22.61l.74,5.46.96,7.09c.33,2.47.93,4.86.7,7.51l.78,6.13.09,40.23c-1.6,3.22-.27,6.95-1.11,10.94-.38,1.81-.51,3.32-.69,5.19l-.67,7.02-.86,8.01c-1.34,12.47-4.03,24.36-6.98,36.41l-1.99,8.13-8.3,28.62-1.62,5-2.25,6.61-5.84,16.21c-3.42,9.48-7.34,18.46-12.08,27.49,1.16,4.87.89,9.58,1.39,14.43l.89,8.58,1.25,10.11c.76,6.11,2.72,11.62,5.35,17.09.35.73,2.22,1.51,2.97,1.36,3.63-.71,9.23-17.56,11.32-24.06l6.22-19.27,5.97-17.98,5.54-14.95,4.3-10.81,4.55-9.88,6.71-11.28c3.05-5.13,7.8-8.51,13.27-11.33,3.31-1.71,7.88-2.26,11.65-1.7,6.23.92,10.87,4.71,14.24,9.71,2.36,3.5,4.65,6.91,6.17,10.81l1.94,4.98,1.81,4.64,8.79,23.3c1.77,4.69,4.09,8.59,6.75,12.81,6.76,10.74,17.04,17.91,29.79,19.74l5.84,1.14,8.4.27,12.02.02,20.52-.19,8.8-.86,27.18-.12,3.03-.55,65.39.02,4.04.57,21.32.18c2.42.02,5.42,1.81,6.8,3.64.71.94.79,3.86.16,4.87-.89,1.42-2.77,2.9-4.38,3.69l-74.53.21-11.11.57-15.21.37-3.97.38-6.05.28-10.98.54-14.54.9-16.98,1.06-18.39.04-7.07-.76-5.76-.69c-9.49-1.13-18.19-4.82-25.74-11.03-3.25-2.67-6.83-5.62-9.1-9.07l-7.4-11.25-2.05-3.94-7.48-17.02c-3.37-7.65-7.91-26.07-15.83-26.17-8.6-.11-17.85,28.2-21.04,38.31l-5.52,17.47-10.52,33.47c-3.48,11.07-7.3,21.61-12.57,31.87l-3.44,6.07c-2.12,3.74-5.09,6.55-8.54,9-12.68,8.97-23.82-10.25-28.29-22.86-4.12-11.94-7.02-23.82-9.05-36.26l-.73-1.19c-.17-.27-.83.21-1.44.6ZM315.85,206.67l5.3-15.42,4.79-15.32,4.93-15.94,5.86-22.99,1.07-4.89.88-4.51,1.19-6.4.94-5.06.92-5.14,1.02-5.96.88-6.57.79-9.5.5-5.52.09-13-.13-17.49-.75-8.93-.97-7.5-.95-5.55-1.04-4.78-2.48-9.47c-2.84,5.64-4.55,11.49-5.89,17.67l-2.03,9.33-.94,5.18-.92,5.57-.75,5.04-1.01,7.97-1.26,11.96-.87,6.1-.44,6.26-.78,7.19-.65,4.65-.54,9.73c-.13,2.28-.51,4.25-.72,6.6l-.69,7.5-.79,12.97-1.04,13.05-.77,10.45-.9,12.05-1.03,14.41-.39,6.09-.44,10.18Z';

/** Where the two @font-face rules go. Every report's <style> opens with CSS,
 *  so every page carries exactly one slot. */
export const FONTS_SLOT = '/*@report-fonts*/';

/** The two faces as @font-face rules, from base64 woff2 (Manrope with its
 *  weight axis for the title and wordmark, Inconsolata with weight and width
 *  for everything else; latin-subset variable fonts, SIL Open Font License). */
export function fontFaceCss(manropeB64: string, inconsolataB64: string): string {
  return `@font-face { font-family:'Manrope'; font-style:normal; font-weight:200 800; src:url(data:font/woff2;base64,${manropeB64}) format('woff2'); }
@font-face { font-family:'Inconsolata'; font-style:normal; font-weight:200 900; font-stretch:50% 200%; src:url(data:font/woff2;base64,${inconsolataB64}) format('woff2'); }`;
}

/** A rendered page with its fonts in place. A page with no slot (or one
 *  already filled) is returned unchanged. */
export function withFonts(html: string, faces: string): string {
  return html.replace(FONTS_SLOT, () => faces);
}

export const CSS = `
${FONTS_SLOT}
@page { size: 8.5in 11in; margin: 0; }
html, body { margin:0; padding:0; background:#fff; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
* { box-sizing:border-box; }
.vs-page { width:8.5in; height:11in; padding:0.5in 0.55in; background:#fff; color:#231F28; font-family:'Inconsolata',ui-monospace,Menlo,monospace; font-stretch:115%; font-variation-settings:'wdth' 115; font-size:8.5pt; line-height:12pt; font-weight:400; font-variant-numeric:tabular-nums lining-nums; display:flex; flex-direction:column; overflow:hidden; }
.vs-body { flex:1 1 0; min-height:0; display:flex; flex-direction:column; gap:7pt; overflow:hidden; }
.vs-body > * { flex:none; }
.vs-row { display:flex; gap:0.25in; align-items:flex-start; }
.vs-lab { display:flex; justify-content:space-between; align-items:baseline; gap:8pt; font-size:8pt; line-height:11pt; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; border-bottom:0.75pt solid #231F28; padding-bottom:2pt; margin-bottom:3pt; }
.vs-lab span { font-weight:400; letter-spacing:0; text-transform:none; color:#6B6371; text-align:right; }
.vs-t { width:100%; border-collapse:collapse; }
.vs-t th { font-size:8pt; line-height:10pt; font-weight:500; color:#6B6371; text-align:right; padding:1pt 0 1.5pt 6pt; border-bottom:0.5pt solid #DDD8D6; white-space:nowrap; }
.vs-t td { font-size:8.5pt; line-height:11.5pt; font-weight:500; text-align:right; padding:0 0 0 6pt; border-bottom:0.5pt solid #DDD8D6; white-space:nowrap; vertical-align:middle; }
.vs-t th:first-child, .vs-t td:first-child { text-align:left; padding-left:0; }
.vs-t .l { text-align:left; }
.vs-t .n { font-weight:400; }
.vs-t td.vs-b { font-weight:700; }
.vs-t td.wrap { white-space:normal; }
.vs-s { color:#6B6371; font-weight:500; }
.vs-b { font-weight:700; }
.vs-more { font-size:8pt; line-height:11.5pt; color:#6B6371; padding-top:1pt; }
.vs-f { display:flex; gap:6pt; font-size:9pt; line-height:12pt; font-weight:500; margin-bottom:2.5pt; }
.vs-f b { font-weight:700; }
.vs-fn { flex:none; width:9pt; font-weight:800; color:#6B6371; }
.vs-o { display:flex; gap:6pt; font-size:8.5pt; line-height:12pt; border-bottom:0.5pt solid #DDD8D6; padding:1pt 0 2pt; }
.vs-o b { flex:none; width:7ch; font-weight:700; }
.vs-foot { flex:none; margin-top:6pt; padding-top:4pt; border-top:0.5pt solid #CFC9C6; display:flex; flex-direction:column; align-items:stretch; gap:4pt; font-size:7pt; line-height:9pt; color:#6B6371; }
.vs-title { font-family:Manrope,system-ui,sans-serif; font-variation-settings:normal; font-stretch:100%; font-size:21pt; line-height:23pt; font-weight:800; letter-spacing:-0.02em; }
`;

/** What every doctor report's header says. */
export interface HeaderText {
  title: string;
  periodText: string;
  preparedText: string;
  patient: string[];
  /** The figure at the right of the patient line ("Coverage", "Tests"). */
  rightLabel: string;
  rightText: string;
}

export function headerHtml(h: HeaderText): string {
  const demo = h.patient.length
    ? `<span class="vs-b">${esc(h.patient[0])}</span>${h.patient.length > 1 ? ` &nbsp;<span class="vs-s">${h.patient.slice(1).map(esc).join(' &nbsp;·&nbsp; ')}</span>` : ''}`
    : '';
  return `
<div style="flex:none; margin-bottom:9pt;">
  <div style="display:flex; justify-content:space-between; align-items:flex-end; gap:16pt;">
    <div class="vs-title">${esc(h.title)}</div>
    <div style="text-align:right; font-size:8.5pt; line-height:12pt;">
      <div><span class="vs-s">Period</span> &nbsp;<span class="vs-b">${esc(h.periodText)}</span></div>
      <div><span class="vs-s">Prepared</span> &nbsp;<span style="font-weight:600;">${esc(h.preparedText)}</span></div>
    </div>
  </div>
  <div style="height:0; margin:6pt 0 5pt; border-top:0.75pt solid #231F28;"></div>
  <div style="display:flex; justify-content:space-between; gap:16pt; font-size:8.5pt; line-height:12pt;">
    <span>${demo}</span>
    <span style="white-space:nowrap;"><span class="vs-s">${esc(h.rightLabel)}</span> &nbsp;<span style="font-weight:600;">${esc(h.rightText)}</span></span>
  </div>
</div>`;
}

function findingsBlock(m: ReportModel): string {
  if (!m.findings.length) return '';
  return `<div><div class="vs-lab">Key findings</div>${m.findings
    .map((f, i) => `<div class="vs-f"><span class="vs-fn">${i + 1}</span><span>${segs(f)}</span></div>`).join('')}</div>`;
}

function alsoBlock(m: ReportModel): string {
  if (!m.alsoTracked.length) return '';
  return `<div><div class="vs-lab">Also tracked</div>${m.alsoTracked
    .map((a) => `<div class="vs-o"><b>${esc(a.name)}</b><span>${esc(a.text)}</span></div>`).join('')}</div>`;
}

/** Two modules side by side at a given split, or whichever exists at full width. */
function pair(a: string, b: string, fa: number, fb: number): string {
  if (a && b) return `<div class="vs-row"><div style="flex:${fa} 1 0; min-width:0;">${a}</div><div style="flex:${fb} 1 0; min-width:0;">${b}</div></div>`;
  return a || b;
}

function vitalsBlock(m: ReportModel): string {
  const { rows, showTrend } = m.vitals;
  if (!rows.length) return '';
  const note = `n: days with a value${showTrend ? '. 1 month trend: last 30 days vs the 30 before' : ''}`;
  return `<div><div class="vs-lab">Vitals and autonomic measures<span>${esc(note)}</span></div>
<table class="vs-t"><thead><tr><th>Measure</th><th>Median</th><th>Average</th><th>Range</th><th>n</th>${showTrend ? '<th>1 month trend</th>' : ''}</tr></thead><tbody>${rows
    .map((r) => `<tr><td class="l">${esc(r.label)}</td><td class="vs-b">${esc(r.median)}</td><td class="n">${esc(r.mean)}</td><td class="n">${esc(r.range)}</td><td class="n">${r.n}</td>${showTrend ? `<td class="n">${esc(r.trend)}</td>` : ''}</tr>`)
    .join('')}</tbody></table></div>`;
}

/** The rise bar: 0 to 50 bpm, with the 30 bpm reference as a labelled line. */
/** The bar's scale runs 20 bpm past the reference line, so the line sits at
 *  60% for the adult 30 bpm (the comp's position) and at 67% for 40. */
const riseBar = (rise: number | null, threshold: number) => {
  const max = threshold + 20;
  return `<svg aria-hidden="true" viewBox="0 0 ${max} 10" preserveAspectRatio="none" style="display:block; width:100%; height:11.5pt;">${
    rise == null ? '' : `<rect x="0" y="2.6" width="${Math.min(max, Math.max(0, rise))}" height="4.8" fill="#8C8590"/>`
  }<line x1="${threshold}" x2="${threshold}" y1="0" y2="10" stroke="#231F28" stroke-width="0.75" vector-effect="non-scaling-stroke"/></svg>`;
};

function standBlock(m: ReportModel): string {
  const { rows, hasBp, more, threshold } = m.stand;
  const linePct = Math.round((threshold / (threshold + 20)) * 1000) / 10;
  if (!rows.length) return '';
  const note = `Most recent first. Peak rise where no sustained rise was recorded. HR in bpm${hasBp ? ', BP in mmHg' : ''}`;
  const barW = hasBp ? '26%' : '40%';
  return `<div><div class="vs-lab">Orthostatic (stand test) results<span>${esc(note)}</span></div>
<table class="vs-t"><thead><tr><th>Test date</th><th>Lying HR</th><th>Peak standing HR</th><th>Sustained rise</th><th style="width:${barW}; padding-left:10pt;"><div style="position:relative; height:10pt;"><span style="position:absolute; left:${linePct}%; transform:translateX(-50%);">${threshold} bpm reference</span></div></th>${hasBp ? '<th>BP lying</th><th>BP 5 min</th><th>BP 10 min</th>' : ''}</tr></thead><tbody>${rows
    .map((r) => `<tr><td class="l">${esc(r.date)}</td><td class="n">${esc(r.lying)}</td><td class="n">${esc(r.peak)}</td><td class="vs-b">${esc(r.rise)}</td><td style="padding-left:10pt;">${riseBar(r.riseNum, threshold)}</td>${hasBp ? `<td class="n">${esc(r.bpLying)}</td><td class="n">${esc(r.bp5)}</td><td class="n">${esc(r.bp10)}</td>` : ''}</tr>`)
    .join('')}</tbody></table>${more ? `<div class="vs-more">+ ${more} earlier</div>` : ''}</div>`;
}

/** The star beside fainting and near fainting, drawn (the mono face has no
 *  star glyph, and a fallback font would set it at its own size). */
const STAR = '<svg aria-label="flagged" viewBox="0 0 10 10" style="display:inline-block; width:7pt; height:7pt; vertical-align:-0.5pt;"><path fill="#231F28" d="M5 0.4 6.35 3.55 9.75 3.85 7.15 6.1 7.95 9.45 5 7.65 2.05 9.45 2.85 6.1 0.25 3.85 3.65 3.55Z"/></svg>';

const shareBar = (days: number, of: number) => {
  const w = of ? Math.round((days / of) * 1000) / 10 : 0;
  return `<svg aria-hidden="true" viewBox="0 0 100 10" preserveAspectRatio="none" style="display:block; width:100%; height:11.5pt;"><rect x="0" y="2.6" width="100" height="4.8" fill="#F1EEEC"/><rect x="0" y="2.6" width="${w}" height="4.8" fill="#8C8590"/></svg>`;
};

function symptomsBlock(m: ReportModel): string {
  const { rows, priorText, more } = m.symptoms;
  if (!rows.length) return '';
  const change = !!priorText;
  const flagged = rows.some((r) => r.flag);
  const notes = [flagged ? `${STAR} Serious symptom` : '', priorText ? esc(priorText) : ''].filter(Boolean).join(' &nbsp;·&nbsp; ');
  return `<div><div class="vs-lab">Symptoms${notes ? `<span>${notes}</span>` : ''}</div>
<table class="vs-t"><thead><tr><th>Symptom</th><th>Days</th><th style="width:30%;"></th>${change ? '<th>Change</th>' : ''}</tr></thead><tbody>${rows
    .map((r) => `<tr><td class="l">${r.flag ? `<span class="vs-b">${esc(r.label)}</span>&nbsp;${STAR}` : esc(r.label)}</td><td class="vs-b">${r.days} of ${r.of}</td><td style="padding-left:8pt;">${shareBar(r.days, r.of)}</td>${change ? `<td class="n">${esc(r.change)}</td>` : ''}</tr>`)
    .join('')}</tbody></table>${more ? `<div class="vs-more">+ ${more} other${more === 1 ? '' : 's'}</div>` : ''}</div>`;
}

function medsBlock(m: ReportModel): string {
  const { rows, more } = m.meds;
  if (!rows.length) return '';
  const anyChange = rows.some((r) => r.changed);
  return `<div><div class="vs-lab">Medications and supplements${anyChange ? '<span>Changes in bold</span>' : ''}</div>
<table class="vs-t"><thead><tr><th>Name</th><th style="text-align:left;">Dose</th><th>Taken / logged</th><th>Since</th></tr></thead><tbody>${rows
    .map((r) => `<tr><td class="l">${esc(r.label)}</td><td class="l n">${esc(r.dose)}</td><td class="n">${esc(r.days)}</td><td class="${r.changed ? 'vs-b' : 'n vs-s'}">${esc(r.since)}</td></tr>`)
    .join('')}</tbody></table>${more ? `<div class="vs-more">+ ${more} more</div>` : ''}</div>`;
}

/** The footer every doctor report ends on: what captured the data, how each
 *  measurement on the page was taken, the disclaimer, and the mark. */
/** `pageText` ("Page 1 of 3") sits at the left of the logo line on a report
 *  that runs to more than one page. */
export function footerHtml(sources: string[], methods: string[], pageText?: string): string {
  const capture = sources.length ? `Data capture: ${sources.map(esc).join(', ')}. ` : '';
  const how = methods.map((t) => `${esc(t)} `).join('');
  const logo = `<span style="flex:none; align-self:flex-end; display:flex; align-items:center; gap:4pt;"><svg role="img" aria-label="Autonomic" width="16.8pt" height="9pt" viewBox="0 0 651.59 348.34" style="display:block; flex:none;"><path fill="#E03127" d="${BRAND_D}"/></svg><span style="font-family:Manrope,system-ui,sans-serif; font-variation-settings:normal; font-stretch:100%; font-size:9pt; line-height:10pt; font-weight:800; color:#231F28;">Autonomic</span></span>`;
  const line = pageText
    ? `<span style="flex:none; display:flex; justify-content:space-between; align-items:center;"><span>${esc(pageText)}</span>${logo}</span>`
    : logo;
  return `<div class="vs-foot"><span style="display:block; width:100%;">${capture}${how}${esc(FOOT_TAIL)}</span>${line}</div>`;
}

/** How many printed pages a report's HTML holds. */
export const countPages = (html: string): number => (html.match(/class="vs-page"/g) || []).length;

/** The unscaled height of `pages` pages stacked `gap` px apart. */
export const pageStackPx = (pages: number, gap = 0): number => pages * PAGE_H_PX + Math.max(0, pages - 1) * gap;

/**
 * The same page scaled (CSS `zoom`) to fit a preview card `zoom` times its
 * real width. The PDF is always printed from the unscaled page; the preview is
 * this string, so it is the same page in the same engine and cannot disagree.
 */
/**
 * The page scaled to the preview's width. A TRANSFORM, never CSS `zoom`: zoom
 * shrinks the computed font size, and iOS's web view then enforces its
 * minimum font size on 3pt text, so the words grew back while the layout
 * stayed small and every table overlapped itself. A transform scales the
 * finished layout as a picture, which is what a preview of a PDF is. Text
 * autosizing is switched off for the same reason.
 */
export function withZoom(html: string, zoom: number, opts: { gapPx?: number; gapColor?: string } = {}): string {
  // Every page, stacked with a gap between them (in SCREEN pixels, so it is
  // the same gap at any zoom). The print engine ignores none of this: it is
  // only ever applied to the preview's copy.
  const pages = Math.max(1, countPages(html));
  const gap = (opts.gapPx ?? 0) / (zoom || 1);
  const css = `html, body { -webkit-text-size-adjust:100%; text-size-adjust:100%; overflow:hidden; }`
    + (opts.gapColor ? ` html, body { background:${opts.gapColor}; }` : '')
    + ` .vs-page + .vs-page { margin-top:${gap}px; }`
    + ` body { width:${PAGE_W_PX}px; height:${pageStackPx(pages, gap)}px; transform:scale(${zoom}); transform-origin:0 0; }`;
  return html
    .replace('<head>', '<head><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">')
    .replace('</style>', `${css}</style>`);
}

export function renderReportHtml(m: ReportModel): string {
  const body = [
    pair(findingsBlock(m), alsoBlock(m), 7, 5),
    vitalsBlock(m),
    standBlock(m),
    pair(symptomsBlock(m), medsBlock(m), 9, 15),
  ].filter(Boolean).join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=${PAGE_W_PX}, initial-scale=1, user-scalable=no">
<title>Autonomic Report</title>
<style>${CSS}</style></head>
<body><div class="vs-page">${headerHtml({
    title: 'Autonomic Report', periodText: m.periodText, preparedText: m.preparedText,
    patient: m.patient, rightLabel: 'Coverage', rightText: m.coverageText,
  })}<div class="vs-body">${body}</div>${footerHtml(m.sources, m.methods)}</div></body></html>`;
}
