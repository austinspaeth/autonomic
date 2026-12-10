/**
 * The Symptom Report drawn as HTML pages for the OS print engine, on the
 * other reports' CSS, header and footer (the Claude Design comp "Symptom
 * Report").
 *
 * A box of the serious symptoms, then one strip per symptom with the same
 * mark on every day it was logged (WHEN), then one table row per symptom with
 * its days, the days at each worst grade, the 30-day change and when it was
 * last logged (HOW BAD). A report with more symptoms than a page holds carries
 * on onto the next with a "continued" label. No script, no library.
 *
 * Pure: a model in, a string out.
 */
import { CSS, esc, footerHtml, headerHtml } from './html';
import type { SeriousBox, SymptomBlock, SymptomLine, SymptomPage, SymptomReportModel } from './symptoms';

const INK = '#231F28';
const DIM = '#6B6371';
const RULE = '#DDD8D6';
const SOFT = '#CFC9C6';
const TICK = '#8C8590';

const EXTRA_CSS = `
.vs-page + .vs-page { break-before:page; page-break-before:always; }
.vs-ax { position:absolute; font-size:8pt; line-height:10pt; color:${DIM}; white-space:nowrap; }
.sr-group td { text-align:left !important; padding:6pt 0 2pt !important; font-size:8pt; line-height:10pt; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${DIM}; border-bottom:0.5pt solid ${SOFT}; }
.sr-name { max-width:1.45in; overflow:hidden; text-overflow:ellipsis; }
`;

const pct = (at: number, n: number) => `${((at / n) * 100).toFixed(3)}%`;
const blank = (v: number) => (v ? String(v) : '');

function boxHtml(items: SeriousBox[]): string {
  const cells = items.map((s, i) => `<div style="flex:1; min-width:0;${i ? ` border-left:0.5pt solid ${RULE}; padding-left:8pt;` : ''}">
    <div style="font-size:8pt; line-height:10pt; color:${DIM}; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(s.name)}</div>
    <div style="font-size:16pt; line-height:19pt; font-weight:700;">${s.days}</div>
    <div style="font-size:8pt; line-height:10pt; color:${DIM}; white-space:nowrap;">${s.last ? `Last ${esc(s.last)}` : 'None logged'}</div>
  </div>`).join('');
  return `<div style="display:flex; gap:8pt; border:0.75pt solid ${INK}; padding:6pt 8pt;">${cells}</div>`;
}

/** One symptom's strip: a mark on each day it was logged, a small grey tick
 *  on each day nothing was logged, and a rule at each month. */
function stripSvg(m: SymptomReportModel, line: SymptomLine): string {
  const n = m.axis.n;
  const rules = m.axis.months
    .map((mo) => `<line x1="${mo.i}" x2="${mo.i}" y1="0" y2="10" stroke="${RULE}" stroke-width="0.5" vector-effect="non-scaling-stroke"/>`).join('');
  const base = `<line x1="0" x2="${n}" y1="10" y2="10" stroke="${SOFT}" stroke-width="0.5" vector-effect="non-scaling-stroke"/>`;
  const ticks = m.unlogged.map((i) => `<rect x="${i + 0.3}" y="9.2" width="0.4" height="0.8" fill="${TICK}"/>`).join('');
  const marks = line.marks.map((i) => `<rect x="${i + 0.12}" y="0" width="0.76" height="10" fill="${INK}"/>`).join('');
  return `<svg aria-hidden="true" viewBox="0 0 ${n} 10" preserveAspectRatio="none" style="display:block; width:100%; height:10pt;">${rules}${base}${ticks}${marks}</svg>`;
}

function axisRow(m: SymptomReportModel): string {
  const n = m.axis.n;
  // Month labels near either end would collide with the first and last date.
  const months = m.axis.months
    .filter((mo) => mo.i / n > 0.08 && mo.i / n < 0.9)
    .map((mo) => `<span class="vs-ax" style="left:${pct(mo.i, n)}; transform:translateX(-50%);">${esc(mo.label)}</span>`).join('');
  return `<tr><td style="border:none;"></td><td style="border:none; padding-left:10pt;"><div style="position:relative; height:10pt;">
    <span class="vs-ax" style="left:0;">${esc(m.axis.first)}</span>${months}<span class="vs-ax" style="right:0;">${esc(m.axis.last)}</span>
  </div></td></tr>`;
}

function stripsHtml(m: SymptomReportModel, b: Extract<SymptomBlock, { kind: 'strips' }>): string {
  const rows = b.rows.map((l) => `<tr><td class="l sr-name" style="width:1.45in;"><b>${esc(l.name)}</b></td><td style="padding-left:10pt;">${stripSvg(m, l)}</td></tr>`).join('');
  const legend = b.last
    ? `<div style="display:flex; flex-wrap:wrap; gap:4pt 12pt; font-size:8pt; line-height:10pt; color:${DIM}; align-items:flex-end; margin-top:2pt;">
        <span><span style="display:inline-block; width:3pt; height:9pt; background:${INK}; vertical-align:bottom;"></span> a day the symptom was logged</span>
        <span><span style="display:inline-block; width:3pt; height:1pt; background:${TICK}; vertical-align:bottom;"></span> day not logged</span>
      </div>`
    : '';
  return `<div><div class="vs-lab">When each symptom happened${b.continued ? ', continued' : ''}</div>
    <table class="vs-t"><thead><tr><th>Symptom</th><th style="text-align:left; padding-left:10pt;">${esc(m.axis.first)} to ${esc(m.axis.last)}</th></tr></thead>
    <tbody>${rows}${axisRow(m)}</tbody></table>${legend}</div>`;
}

function tableHtml(m: SymptomReportModel, b: Extract<SymptomBlock, { kind: 'table' }>): string {
  const cols = m.anyUnrated ? 8 : 7;
  const group = (t: string) => `<tr class="sr-group"><td colspan="${cols}">${t}</td></tr>`;
  const row = (l: SymptomLine) => `<tr>
    <td class="l sr-name"><b>${esc(l.name)}</b></td>
    <td class="vs-b">${l.days}<span class="vs-s" style="font-weight:400;"> of ${m.logged}</span></td>
    <td class="n">${blank(l.mild)}</td><td class="n">${blank(l.moderate)}</td><td class="vs-b">${blank(l.severe)}</td>
    ${m.anyUnrated ? `<td class="n">${blank(l.unrated)}</td>` : ''}
    <td class="n">${esc(l.change)}</td><td class="n">${esc(l.last)}</td>
  </tr>`;
  let body = '';
  let inSerious: boolean | null = null;
  b.rows.forEach((l) => {
    if (l.serious !== inSerious) { body += group(l.serious ? 'Serious symptoms' : 'Other symptoms'); inSerious = l.serious; }
    body += row(l);
  });
  const sub = b.continued ? '' : `<span>Days with the symptom out of days logged. Mild, moderate and severe: days at that worst grade</span>`;
  return `<div><div class="vs-lab">All symptoms${b.continued ? ', continued' : ''}${sub}</div>
    <table class="vs-t"><thead><tr><th>Symptom</th><th>Days</th><th>Mild</th><th>Moderate</th><th>Severe</th>${m.anyUnrated ? '<th>Not rated</th>' : ''}<th>Last 30 vs prior 30</th><th>Last logged</th></tr></thead>
    <tbody>${body}</tbody></table></div>`;
}

function blockHtml(m: SymptomReportModel, b: SymptomBlock): string {
  if (b.kind === 'box') return boxHtml(m.serious);
  if (b.kind === 'strips') return stripsHtml(m, b);
  return tableHtml(m, b);
}

export function renderSymptomReportHtml(m: SymptomReportModel): string {
  const total = m.pages.length;
  const page = (p: SymptomPage, i: number) => {
    const header = headerHtml({
      title: 'Symptom Report',
      periodText: m.periodText,
      preparedText: m.preparedText,
      patient: m.patient,
      rightLabel: 'Coverage',
      rightText: m.coverageText,
    });
    const body = `<div class="vs-body">${p.blocks.map((b) => blockHtml(m, b)).join('')}</div>`;
    return `<div class="vs-page">${header}${body}${footerHtml(m.sources, m.methods, total > 1 ? `Page ${i + 1} of ${total}` : undefined)}</div>`;
  };
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Symptom Report</title><style>${CSS}${EXTRA_CSS}</style></head><body>${m.pages.map(page).join('')}</body></html>`;
}
