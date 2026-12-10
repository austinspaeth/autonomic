/**
 * The Stand Test Report drawn as one self-contained HTML page, for the OS
 * print engine (the same path, fonts and rules as the Autonomic Report in
 * `html.ts`, whose CSS, header and footer it shares).
 *
 * The chart is the comp's: one SVG path per test over a fixed time axis (two
 * minutes lying, ten standing, a point every 10 s), drawn as rise above that
 * test's own lying heart rate, with the age's reference as a dashed line.
 * Recency is the only thing shade says: the latest test is heavy ink and each
 * older one a lighter grey, oldest lightest, and the two ends are labelled in
 * words at the right so no colour key is needed. No script, no library.
 *
 * Pure: a model in, a string out.
 */
import { CSS, PAGE_W_PX, esc, footerHtml, headerHtml } from './html';
import { BIN_SEC, LYING_SHOWN_SEC, PLOT_H, STAND_SHOWN_SEC, type StandCurve, type StandReportModel } from './stand';

const INK = '#231F28';
const DIM = '#6B6371';
const RULE = '#DDD8D6';
const MINUS = '−';

/** Shade 0 (oldest drawn) to just under 1, as a grey between these two. The
 *  latest test is not on this ramp: it is the ink line. */
const LIGHT = [0xc6, 0xc0, 0xbf];
const DARK = [0x6b, 0x63, 0x71];
export function shadeColor(shade: number): string {
  const t = Math.max(0, Math.min(1, shade));
  const c = LIGHT.map((l, i) => Math.round(l + (DARK[i] - l) * t));
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

const VB_W = 120;
const BINS = (LYING_SHOWN_SEC + STAND_SHOWN_SEC) / BIN_SEC;
const STAND_X = (LYING_SHOWN_SEC / (LYING_SHOWN_SEC + STAND_SHOWN_SEC)) * VB_W;
const r2 = (v: number) => Math.round(v * 100) / 100;
const axisNum = (v: number) => (v > 0 ? `+${v}` : v < 0 ? `${MINUS}${-v}` : '0');

/** A curve as a path, broken wherever a window held no sample. */
function curvePath(points: (number | null)[], yMax: number): string {
  let d = '';
  let pen = false;
  points.forEach((v, i) => {
    if (v == null) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${r2((i / BINS) * VB_W)},${r2(yMax - v)}`;
    pen = true;
  });
  return d;
}

const lastPoint = (c: StandCurve) => {
  for (let i = c.points.length - 1; i >= 0; i--) if (c.points[i] != null) return c.points[i] as number;
  return null;
};

function legend(m: StandReportModel): string {
  const chart = m.chart!;
  const many = chart.curves.length > 1;
  // Three short strokes, darkest first: the ramp the lines are drawn on.
  const ramp = [0.85, 0.45, 0].map((s) =>
    `<span style="width:6pt; border-top:1.2pt solid ${shadeColor(s)};"></span>`).join('');
  const items = [
    `<span style="display:flex; align-items:center; gap:4pt;"><span style="width:16pt; border-top:1.8pt solid ${INK};"></span>Latest</span>`,
    many ? `<span style="display:flex; align-items:center; gap:4pt;"><span style="display:flex; gap:1pt;">${ramp}</span>Earlier, lighter by age</span>` : '',
    `<span style="display:flex; align-items:center; gap:4pt;"><span style="width:16pt; border-top:0.9pt dashed ${INK};"></span>${m.threshold} bpm reference</span>`,
  ].filter(Boolean).join('');
  return `<div style="display:flex; justify-content:flex-end; gap:14pt; white-space:nowrap; font-size:8pt; line-height:10pt; color:${DIM}; margin-bottom:9pt;">${items}</div>`;
}

/** What the chart left out, said under it. Empty when it drew every test. */
function chartNote(m: StandReportModel): string {
  const chart = m.chart!;
  const notes: string[] = [];
  if (chart.omitted) notes.push(`${chart.curves.length} most recent drawn.`);
  if (chart.noCurve) notes.push(`${chart.noCurve} without a heart rate trace ${chart.noCurve === 1 ? 'is' : 'are'} in the table only.`);
  return notes.length ? `<div class="vs-more" style="margin-top:3pt;">${esc(notes.join(' '))}</div>` : '';
}

function chartBlock(m: StandReportModel): string {
  const chart = m.chart;
  if (!chart) return '';
  const { curves, yMin, yMax } = chart;
  const H = yMax - yMin;
  const pct = (v: number) => r2(((yMax - v) / H) * 100);

  const grid: string[] = [];
  for (let v = yMin; v <= yMax; v += 10) {
    if (v === 0 || v === m.threshold) continue;
    grid.push(`<line x1="0" x2="${VB_W}" y1="${yMax - v}" y2="${yMax - v}" stroke="${RULE}" stroke-width="0.5" vector-effect="non-scaling-stroke"/>`);
  }
  grid.push(`<line x1="0" x2="${VB_W}" y1="${yMax}" y2="${yMax}" stroke="#CFC9C6" stroke-width="0.75" vector-effect="non-scaling-stroke"/>`);
  grid.push(`<line x1="${r2(STAND_X)}" x2="${r2(STAND_X)}" y1="0" y2="${H}" stroke="${INK}" stroke-width="0.6" vector-effect="non-scaling-stroke"/>`);

  const paths = curves.map((c) => {
    const d = curvePath(c.points, yMax);
    if (!d) return '';
    return c.latest
      ? `<path d="${d}" fill="none" stroke="${INK}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
      : `<path d="${d}" fill="none" stroke="${shadeColor(c.shade)}" stroke-width="0.75" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
  }).join('');
  // The reference goes over the curves, so it reads wherever they cross it.
  const ref = `<line x1="0" x2="${VB_W}" y1="${yMax - m.threshold}" y2="${yMax - m.threshold}" stroke="${INK}" stroke-width="0.9" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>`;

  const yLabels: string[] = [];
  for (let v = yMin; v <= yMax; v += 10) {
    yLabels.push(`<span class="vs-ax" style="left:-24pt; width:20pt; text-align:right; top:${pct(v)}%; transform:translateY(-50%);">${axisNum(v)}</span>`);
  }

  // The two ends, named at the right where each line finishes. Pushed apart
  // when they would print on top of each other.
  const latest = curves[curves.length - 1];
  const oldest = curves.length > 1 ? curves[0] : null;
  const yPt = (v: number) => ((yMax - v) / H) * PLOT_H;
  const lv = lastPoint(latest);
  const ov = oldest ? lastPoint(oldest) : null;
  let ly = lv == null ? null : yPt(lv);
  let oy = ov == null ? null : yPt(ov);
  const MIN_GAP = 11;
  if (ly != null && oy != null && Math.abs(ly - oy) < MIN_GAP) {
    const mid = (ly + oy) / 2;
    const up = ly <= oy;
    ly = mid + (up ? -MIN_GAP / 2 : MIN_GAP / 2);
    oy = mid + (up ? MIN_GAP / 2 : -MIN_GAP / 2);
  }
  const clampPt = (v: number) => Math.max(5, Math.min(PLOT_H - 5, v));
  const ends: string[] = [];
  if (ly != null) ends.push(`<span class="vs-ax" style="left:100%; top:${r2(clampPt(ly))}pt; transform:translate(4pt,-50%); color:${INK}; font-weight:700;">${esc(latest.date)}, latest</span>`);
  if (oldest && oy != null) ends.push(`<span class="vs-ax" style="left:100%; top:${r2(clampPt(oy))}pt; transform:translate(4pt,-50%); color:${DIM};">${esc(oldest.date)}, earliest</span>`);

  const span = LYING_SHOWN_SEC + STAND_SHOWN_SEC;
  const xAt = (sec: number) => r2((sec / span) * 100);
  const xLabels = [
    `<span class="vs-ax" style="left:0;">Lying</span>`,
    `<span class="vs-ax" style="left:${xAt(LYING_SHOWN_SEC)}%; transform:translateX(-50%); color:${INK}; font-weight:700;">Stand</span>`,
    ...[2, 4, 6, 8].map((min) => `<span class="vs-ax" style="left:${xAt(LYING_SHOWN_SEC + min * 60)}%; transform:translateX(-50%);">${min} min</span>`),
    `<span class="vs-ax" style="left:100%; transform:translateX(-100%);">10 min</span>`,
  ].join('');

  return `<div><div class="vs-lab">Every test, overlaid<span>Rise above each test's own lying heart rate, bpm</span></div>${legend(m)}
<div style="margin-right:80pt;"><div style="margin-left:24pt;">
<div style="position:relative; height:${PLOT_H}pt;"><svg aria-hidden="true" viewBox="0 0 ${VB_W} ${H}" preserveAspectRatio="none" style="position:absolute; inset:0; width:100%; height:100%; overflow:visible;">${grid.join('')}${paths}${ref}</svg>${yLabels.join('')}${ends.join('')}</div>
<div style="position:relative; height:10pt; margin-top:2pt;">${xLabels}</div>
</div></div>${chartNote(m)}</div>`;
}

function kpiBlock(m: StandReportModel): string {
  return `<div style="display:flex; gap:9pt; border-bottom:0.5pt solid ${RULE}; padding-bottom:6pt;">${m.kpis
    .map((k, i) => `<div style="flex:1; min-width:0;${i ? ` border-left:0.5pt solid ${RULE}; padding-left:9pt;` : ''}"><div style="font-size:8pt; line-height:10pt; color:${DIM};">${esc(k.label)}</div><div style="font-size:17pt; line-height:20pt; font-weight:700;">${esc(k.value)}</div><div style="font-size:8pt; line-height:10pt; color:${DIM};">${esc(k.sub)}</div></div>`)
    .join('')}</div>`;
}

const riseBar = (rise: number | null, threshold: number) => {
  const max = threshold + 20;
  return `<svg aria-hidden="true" viewBox="0 0 ${max} 10" preserveAspectRatio="none" style="display:block; width:100%; height:11.5pt;">${
    rise == null || rise <= 0 ? '' : `<rect x="0" y="2.6" width="${Math.min(max, rise)}" height="4.8" fill="#8C8590"/>`
  }<line x1="${threshold}" x2="${threshold}" y1="0" y2="10" stroke="${INK}" stroke-width="0.75" vector-effect="non-scaling-stroke"/></svg>`;
};

function tableBlock(m: StandReportModel): string {
  const { rows, hasBp, more } = m.table;
  const thr = m.threshold;
  const linePct = r2((thr / (thr + 20)) * 100);
  const group = `border-bottom:0.5pt solid #CFC9C6; text-align:center;`;
  const head1 = `<tr><th></th><th></th><th colspan="7" style="${group}">Heart rate, bpm</th><th></th><th></th>${hasBp ? `<th colspan="3" style="${group}">Blood pressure, mmHg</th>` : ''}</tr>`;
  const head2 = `<tr><th>Date</th><th>Time</th><th>Lying</th><th>1 min</th><th>3 min</th><th>5 min</th><th>10 min</th><th>Peak</th><th>Rise</th><th style="width:${hasBp ? 16 : 26}%; padding-left:8pt;"><div style="position:relative; height:10pt;"><span style="position:absolute; left:${linePct}%; transform:translateX(-50%);">+${thr}</span></div></th><th>Over +${thr}</th>${hasBp ? '<th>Lying</th><th>5 min</th><th>10 min</th>' : ''}</tr>`;
  const body = rows.map((r) => `<tr><td class="l">${esc(r.date)}${r.early ? '*' : ''}</td><td class="n vs-s">${esc(r.time)}</td><td class="n">${esc(r.lying)}</td>${r.marks.map((v) => `<td class="n">${esc(v)}</td>`).join('')}<td class="n">${esc(r.peak)}</td><td class="vs-b">${esc(r.rise)}</td><td style="padding-left:8pt;">${riseBar(r.riseNum, thr)}</td><td class="n">${esc(r.over)}</td>${hasBp ? r.bp.map((v) => `<td class="n">${esc(v)}</td>`).join('') : ''}</tr>`).join('');
  return `<div><div class="vs-lab">Every test<span>Most recent first. Over +${thr}: time standing at ${thr} bpm or more above lying</span></div>
<table class="vs-t"><thead>${head1}${head2}</thead><tbody>${body}</tbody></table>${more ? `<div class="vs-more">+ ${more} earlier test${more === 1 ? '' : 's'}</div>` : ''}<div class="vs-more">${esc(m.protocol)}</div></div>`;
}

const STAND_CSS = `.vs-ax { position:absolute; font-size:8pt; line-height:10pt; color:${DIM}; white-space:nowrap; }`;

export function renderStandReportHtml(m: StandReportModel): string {
  const body = [kpiBlock(m), chartBlock(m), tableBlock(m)].filter(Boolean).join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=${PAGE_W_PX}, initial-scale=1, user-scalable=no">
<title>Stand Test Report</title>
<style>${CSS}${STAND_CSS}</style></head>
<body><div class="vs-page">${headerHtml({
    title: 'Stand Test Report', periodText: m.periodText, preparedText: m.preparedText,
    patient: m.patient, rightLabel: 'Tests', rightText: m.testsText,
  })}<div class="vs-body">${body}</div>${footerHtml(m.sources, m.methods)}</div></body></html>`;
}
