/**
 * The Meds and Activities Report drawn as HTML pages for the OS print engine,
 * on the Autonomic Report's CSS, header and footer.
 *
 * Every timeline page is one shared date axis: the three charts, then a bar
 * per medication (taken, a day with nothing logged, or a logged day without
 * it) and a mark per activity day, with each change drawn as a numbered line
 * through all of them (dashed for a start or stop, dotted for a dose change).
 * The charts are repeated on every timeline page so a row on page two still
 * lines up with them. Detail pages carry the tables. No script, no library.
 *
 * Pure: a model in, a string out.
 */
import { CSS, esc, footerHtml, headerHtml } from './html';
import type {
  ActivityLine, AroundRow, ChartSpec, DetailBlock, DetailPart, MedLine, MedsChange, MedsPage, MedsReportModel, TimelineItem,
} from './meds';
import { AROUND_DAYS, CHART_GAP, CHART_H, MIN_SIDE, ROLL_DAYS } from './meds';
import { md } from './model';

const INK = '#231F28';
const DIM = '#6B6371';
const RULE = '#DDD8D6';
const SOFT = '#CFC9C6';
const MINUS = '−';
const LABEL_W = '1.45in';

const pct = (at: number, n: number) => `${((at / n) * 100).toFixed(3)}%`;
const r2 = (v: number) => Math.round(v * 100) / 100;
const signed = (v: number) => (v > 0 ? `+${v}` : v < 0 ? `${MINUS}${-v}` : '0');
const dashOf = (c: MedsChange) => (c.kind === 'started' || c.kind === 'stopped' ? 'dashed' : 'dotted');

const EXTRA_CSS = `
.vs-page + .vs-page { break-before:page; page-break-before:always; }
.vs-ax { position:absolute; font-size:8pt; line-height:10pt; color:${DIM}; white-space:nowrap; }
.mr-badge { display:inline-block; flex:none; width:10pt; height:10pt; background:${INK}; color:#fff; font-size:7.5pt; line-height:10pt; font-weight:700; text-align:center; }
.mr-sub { font-size:8pt; line-height:10pt; color:${DIM}; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.mr-name { font-size:8.5pt; line-height:11pt; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.mr-head { font-size:8pt; line-height:10pt; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${DIM}; padding:7pt 0 2pt; border-bottom:0.5pt solid ${SOFT}; }
.mr-note { font-size:8pt; line-height:11pt; color:${DIM}; padding-top:3pt; }
.mr-corr { font-size:8.5pt; line-height:11pt; border-left:1.5pt solid ${INK}; padding:2pt 0 2pt 7pt; margin:1pt 0 4pt; }
.vs-t td.ell { max-width:1.35in; overflow:hidden; text-overflow:ellipsis; }
`;

/* ───────────────────────────── timeline ───────────────────────────── */

/** The month rules every row carries, so a date reads straight down. */
function monthRules(m: MedsReportModel): string {
  return m.axis.months
    .map((mo) => `<span style="position:absolute; top:0; bottom:0; left:${pct(mo.at, m.axis.n)}; border-left:0.5pt solid ${RULE};"></span>`)
    .join('');
}

function chartRow(m: MedsReportModel, c: ChartSpec): string {
  const N = m.axis.n;
  const y = (v: number) => r2(((c.hi - v) / (c.hi - c.lo)) * 100);
  const ticks = c.ticks.filter((t) => t > c.lo && t < c.hi);
  const axis = ticks.map((t) => `<span class="vs-ax" style="right:8pt; top:${y(t)}%; transform:translateY(-50%);">${t}</span>`).join('');
  const grid = ticks.map((t) => `<line x1="0" x2="${N}" y1="${y(t)}" y2="${y(t)}" stroke="${RULE}" stroke-width="0.5" vector-effect="non-scaling-stroke"/>`).join('');
  // Days with no reading are bridged: one line through the days that have one.
  const pts = c.points.map((v, i) => (v == null ? null : `${r2(i + 0.5)},${y(v)}`)).filter(Boolean).join(' ');
  const line = pts.includes(' ')
    ? `<polyline points="${pts}" fill="none" stroke="${INK}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
    : pts ? `<circle cx="${pts.split(',')[0]}" cy="${pts.split(',')[1]}" r="0.6" fill="${INK}"/>` : '';
  return `<div style="display:flex; align-items:stretch; height:${CHART_H}pt;">
  <div style="flex:none; width:${LABEL_W}; padding-right:8pt; min-width:0;"><div style="position:relative; height:100%;">
    <div class="mr-name">${esc(c.label)}</div><div class="mr-sub">${esc(c.unit)}</div>${axis}
  </div></div>
  <div style="flex:1; min-width:0; position:relative;">${monthRules(m)}
    <svg aria-hidden="true" viewBox="0 0 ${N} 100" preserveAspectRatio="none" style="position:absolute; inset:0; width:100%; height:100%; overflow:visible;">${grid}${line}</svg>
  </div>
</div>`;
}

function noteSpans(notes: MedLine['notes'], n: number, top: string): string {
  return notes
    .filter((t) => (t.side === 'before' ? t.at / n > 0.17 : t.at / n < 0.8))
    .map((t) => {
      const pos = t.side === 'before'
        ? `right:calc(100% - ${pct(t.at, n)} + 3pt);`
        : `left:calc(${pct(t.at, n)} + 3pt);`;
      return `<span class="vs-ax" style="${pos} top:${top}; transform:translateY(-50%); color:${INK}; font-weight:700; background:#fff; padding:0 2pt;">${esc(t.text)}</span>`;
    })
    .join('');
}

function medRow(m: MedsReportModel, r: MedLine): string {
  const N = m.axis.n;
  const track = r.spans
    .map(([a, b]) => `<line x1="${a}" x2="${b}" y1="0" y2="0" stroke="${SOFT}" stroke-width="0.5" vector-effect="non-scaling-stroke"/><line x1="${a}" x2="${b}" y1="10" y2="10" stroke="${SOFT}" stroke-width="0.5" vector-effect="non-scaling-stroke"/>`)
    .join('');
  const runs = r.runs.map((u) => `<rect x="${u.x}" y="0" width="${u.w}" height="10" fill="${u.kind === 'taken' ? INK : SOFT}"/>`).join('');
  // A dose change: a tick through the bar, and the old dose drawn lighter.
  const dose = r.doseAt.map((at) => {
    const span = r.spans.find(([a, b]) => at >= a && at < b);
    const from = span ? span[0] : 0;
    return `<rect x="${from}" y="2.5" width="${at - from}" height="5" fill="#fff" fill-opacity="0.55"/><rect x="${at - 0.25}" y="-3" width="0.5" height="16" fill="${INK}"/>`;
  }).join('');
  return `<div style="display:flex; align-items:stretch; height:22pt; border-bottom:0.5pt solid ${RULE};">
  <div style="flex:none; width:${LABEL_W}; padding-right:8pt; min-width:0;"><div class="mr-name">${esc(r.label)}</div><div class="mr-sub">${esc(r.sub)}</div></div>
  <div style="flex:1; min-width:0; position:relative;">${monthRules(m)}
    <svg aria-hidden="true" viewBox="0 0 ${N} 10" preserveAspectRatio="none" style="position:absolute; left:0; right:0; top:50%; width:100%; height:6pt; transform:translateY(-50%); overflow:visible;">${track}${runs}${dose}</svg>
    ${noteSpans(r.notes, N, '50%')}
  </div>
</div>`;
}

function activityRow(m: MedsReportModel, r: ActivityLine): string {
  const N = m.axis.n;
  const marks = r.marks
    .map((k) => `<rect x="${r2(k.x + 0.2)}" y="${r2(10 - k.h * 10)}" width="0.6" height="${r2(k.h * 10)}" fill="${INK}"/>`)
    .join('');
  return `<div style="display:flex; align-items:stretch; height:22pt; border-bottom:0.5pt solid ${RULE};">
  <div style="flex:none; width:${LABEL_W}; padding-right:8pt; min-width:0;"><div class="mr-name" style="padding-top:5pt;">${esc(r.label)}</div></div>
  <div style="flex:1; min-width:0; position:relative;">${monthRules(m)}
    <svg aria-hidden="true" viewBox="0 0 ${N} 10" preserveAspectRatio="none" style="position:absolute; left:0; right:0; bottom:4pt; width:100%; height:13pt;"><line x1="0" x2="${N}" y1="10" y2="10" stroke="${SOFT}" stroke-width="0.5" vector-effect="non-scaling-stroke"/>${marks}</svg>
    ${noteSpans(r.notes, N, 'calc(100% - 10pt)')}
  </div>
</div>`;
}

function axisRow(m: MedsReportModel): string {
  const N = m.axis.n;
  // A month label too near either end would collide with the end dates.
  const months = m.axis.months
    .filter((mo) => mo.at / N > 0.08 && mo.at / N < 0.88)
    .map((mo) => `<span class="vs-ax" style="left:${pct(mo.at, N)}; transform:translateX(-50%);">${esc(mo.text)}</span>`)
    .join('');
  return `<div style="display:flex; align-items:stretch; height:13pt;">
  <div style="flex:none; width:${LABEL_W};"></div>
  <div style="flex:1; min-width:0; position:relative;"><div style="position:relative; height:10pt; margin-top:2pt;">
    <span class="vs-ax" style="left:0;">${esc(m.axis.first)}</span>${months}<span class="vs-ax" style="right:0;">${esc(m.axis.last)}</span>
  </div></div>
</div>`;
}

/** Each change as a numbered line through every chart and row. Badges that
 *  would overlap are nudged apart; the line stays on its day. */
function markers(m: MedsReportModel): string {
  const N = m.axis.n;
  let lastBadge = -Infinity;
  return m.changes.map((c) => {
    const at = (c.at / N) * 100;
    const badge = Math.max(at, lastBadge + 2.6);
    lastBadge = badge;
    return `<span style="position:absolute; top:0; bottom:0; left:${at.toFixed(3)}%; border-left:0.75pt ${dashOf(c)} ${INK};"></span>`
      + `<span class="mr-badge" style="position:absolute; top:-1pt; left:${badge.toFixed(3)}%; transform:translateX(-50%);">${c.n}</span>`;
  }).join('');
}

function bottomBlock(m: MedsReportModel, page: TimelineItem[]): string {
  const list = m.changes.length
    ? m.changes.map((c) => `<div style="display:flex; gap:6pt; align-items:baseline;"><span class="mr-badge">${c.n}</span><span><b>${esc(md(c.dk))}</b> &nbsp;${esc(c.text)}</span></div>`).join('')
    : `<div class="vs-s">Nothing was started, stopped or changed in dose in this period.</div>`;
  const hasActs = page.some((t) => t.kind === 'activity');
  const sw = (style: string, text: string) => `<span style="display:inline-flex; align-items:center; gap:4pt;"><span style="${style}"></span>${text}</span>`;
  const key = [
    sw(`width:14pt; height:5pt; background:${INK};`, 'Taken'),
    sw(`width:14pt; height:5pt; background:${SOFT};`, 'Day not logged'),
    sw(`width:14pt; height:5pt; border-top:0.5pt solid ${SOFT}; border-bottom:0.5pt solid ${SOFT};`, 'Gap: not taken'),
    sw(`width:0; height:10pt; border-left:0.75pt dashed ${INK};`, 'Started or stopped'),
    sw(`width:0; height:10pt; border-left:0.75pt dotted ${INK};`, 'Dose changed'),
    m.charts.length ? sw(`width:14pt; border-top:1.8pt solid ${INK};`, `Charts: ${ROLL_DAYS}-day median`) : '',
    hasActs ? '<span>Activities: one mark per day, height is minutes</span>' : '',
  ].join('');
  return `<div style="display:flex; gap:0.3in; align-items:flex-start;">
  <div style="flex:1; min-width:0;"><div class="vs-lab">Changes in this period</div><div style="display:flex; flex-direction:column; gap:2pt; font-size:8.5pt; line-height:11pt;">${list}</div></div>
  <div style="flex:1; min-width:0;"><div class="vs-lab">Key</div><div style="display:flex; flex-wrap:wrap; gap:4pt 14pt; font-size:8pt; line-height:10pt; color:${DIM};">${key}</div></div>
</div>`;
}

function timelinePage(m: MedsReportModel, items: TimelineItem[], blocks: DetailPart[]): string {
  const rows = items.map((it) => (it.kind === 'head'
    ? `<div class="mr-head">${esc(it.text)}</div>`
    : it.kind === 'med' ? medRow(m, it) : activityRow(m, it))).join('');
  const charts = m.charts.map((c) => chartRow(m, c)).join(`<div style="height:${CHART_GAP}pt;"></div>`);
  const title = m.charts.length ? 'Heart rate, HRV and what was taken' : 'What was taken and done';
  return `<div class="vs-body">
<div>
  <div class="vs-lab">${title}<span>One shared date axis.${m.changes.length ? ' Numbered lines mark changes' : ''}</span></div>
  <div style="position:relative; padding-top:12pt;">
    ${charts}${rows}${axisRow(m)}
    <div aria-hidden="true" style="position:absolute; top:0; bottom:13pt; left:${LABEL_W}; right:0; pointer-events:none;">${markers(m)}</div>
  </div>
</div>
${bottomBlock(m, items)}
${blocks.map(detailBlock).join('')}
</div>`;
}

/* ───────────────────────────── detail ───────────────────────────── */

const LABELS: Record<DetailBlock['kind'], [string, string]> = {
  meds: ['Medications and supplements', 'Days taken of days logged while on it'],
  changes: ['Changes', 'Everything started, stopped or changed in the period'],
  around: ['Around each change', `Median of the ${AROUND_DAYS} days before, then the ${AROUND_DAYS} days after`],
  links: ['Linked in Insights', 'Correlations found in the whole journal'],
  morning: ['The morning after', 'Medians since each activity began. Other days: logged days without it'],
  activities: ['Activities', 'Heart rate in bpm, as logged with each session'],
};

const badge = (n: number | null) => (n == null ? '' : `<span class="mr-badge">${n}</span>`);

function aroundCell(a: AroundRow['rmssd']): string {
  if (!a) return '';
  return `${a.before} to ${a.after} <b>${signed(a.delta)}</b>`;
}

function tableFor(b: DetailBlock): string {
  const th = (cells: [string, string?][]) => `<tr>${cells.map(([t, c]) => `<th${c ? ` class="${c}"` : ''}>${t}</th>`).join('')}</tr>`;
  switch (b.kind) {
    case 'meds':
      return `<table class="vs-t">${th([['Name'], ['Dose', 'l'], ['Schedule', 'l'], ['Since'], ['Stopped'], ['Days taken'], ['Taken'], ['Missed']])}${b.rows.map((r) => `<tr><td class="vs-b ell">${esc(r.name)}</td><td class="l n">${esc(r.dose)}</td><td class="l n">${esc(r.schedule)}</td><td class="n">${esc(r.since)}</td><td class="n">${esc(r.stopped)}</td><td class="vs-b">${esc(r.taken)}</td><td class="n">${esc(r.pct)}</td><td class="n">${esc(r.missed)}</td></tr>`).join('')}</table>`;
    case 'changes':
      return `<table class="vs-t">${th([['Date'], ['Name', 'l'], ['Change', 'l'], ['From', 'l'], ['To', 'l']])}${b.rows.map((r) => `<tr><td class="n">${esc(r.date)}</td><td class="l vs-b">${esc(r.name)}</td><td class="l n">${esc(r.change)}</td><td class="l n">${esc(r.from)}</td><td class="l n">${esc(r.to)}</td></tr>`).join('')}</table>`;
    case 'around':
      return `<table class="vs-t">${th([['Date'], ['Change', 'l'], ['RMSSD, ms'], ['SDNN, ms'], ['Rest HR, bpm'], [`Other changes within ${AROUND_DAYS} days`, 'l']])}${b.rows.map((r) => `<tr><td class="n">${esc(r.date)}</td><td class="l"><b>${esc(r.name)}</b> <span class="vs-s">${esc(r.verb)}</span></td><td class="n">${aroundCell(r.rmssd)}</td><td class="n">${aroundCell(r.sdnn)}</td><td class="n">${aroundCell(r.rhr)}</td><td class="l n">${esc(r.others)}</td></tr>`).join('')}</table>`;
    case 'links':
      return `<table class="vs-t">${th([['', ''], ['Item', 'l'], ['Days with it show', 'l'], ['Difference'], ['With vs without'], ['Days'], ['Strength']])}${b.rows.map((r) => `<tr><td style="width:12pt;">${badge(r.n)}</td><td class="l vs-b ell">${esc(r.item)}</td><td class="l n">${esc(r.pattern)}</td><td class="vs-b">${esc(r.gap)}</td><td class="n">${esc(r.medians)}</td><td class="n">${esc(r.days)}</td><td class="n">${esc(r.confidence)}</td></tr>`).join('')}</table>`;
    case 'morning':
      return `<table class="vs-t">${th([['Activity'], ['RMSSD after'], ['RMSSD other'], ['Rest HR after'], ['Rest HR other'], ['n after'], ['n other']])}${b.rows.map((r) => `<tr><td class="vs-b ell">${esc(r.name)}</td><td class="vs-b">${esc(r.rAfter)}</td><td class="n">${esc(r.rOther)}</td><td class="vs-b">${esc(r.hAfter)}</td><td class="n">${esc(r.hOther)}</td><td class="n">${esc(r.nAfter)}</td><td class="n">${esc(r.nOther)}</td></tr>`).join('')}</table>`;
    case 'activities':
      return `<table class="vs-t">${th([['Activity'], ['Since'], ['Days'], ['Total time'], ['Median per day'], ['Avg HR'], ['Max HR']])}${b.rows.map((r) => `<tr><td class="vs-b ell">${esc(r.name)}</td><td class="n">${esc(r.since)}</td><td class="vs-b">${esc(r.days)}</td><td class="n">${esc(r.total)}</td><td class="n">${esc(r.perDay)}</td><td class="n">${esc(r.avgHr)}</td><td class="n">${esc(r.maxHr)}</td></tr>`).join('')}</table>`;
  }
}

/** What each correlation section says about itself, in words, every time. */
function noteFor(b: DetailPart): { before: string; after: string } {
  if (b.kind === 'around' && b.first) {
    return {
      before: '',
      after: `<div class="mr-note">Correlation only. These medians line up in time and nothing more: when other changes fall inside the same ${AROUND_DAYS} days, their effects cannot be told apart. A blank cell had fewer than ${MIN_SIDE} readings on a side.</div>`,
    };
  }
  if (b.kind === 'links' && b.first) {
    return {
      before: `<div class="mr-corr"><b>Correlations, not causes.</b> Each line is a pattern the app found between days with an item and a measurement. It shows the two went together in this patient's log. It cannot show that the item caused the difference.</div>`,
      after: '',
    };
  }
  return { before: '', after: '' };
}

function detailBlock(b: DetailPart): string {
  {
    const [title, base] = LABELS[b.kind];
    // "By Aug 10" needs its one line of explanation, and only where it appears.
    const by = (b.kind === 'meds' || b.kind === 'activities') && (b.rows as { since: string }[]).some((r) => r.since.startsWith('By '));
    const sub = b.continued ? '' : by ? `${b.kind === 'meds' ? 'Taken of days logged on it' : base}. By: under way when the log began` : base;
    const note = noteFor(b);
    return `<div><div class="vs-lab">${esc(title)}${b.continued ? ', continued' : ''}<span>${esc(sub)}</span></div>${note.before}${tableFor(b)}${note.after}</div>`;
  }
}

const detailPage = (blocks: DetailPart[]) => `<div class="vs-body">${blocks.map(detailBlock).join('')}</div>`;

/* ───────────────────────────── document ───────────────────────────── */

export function renderMedsReportHtml(m: MedsReportModel): string {
  const total = m.pages.length;
  const page = (p: MedsPage, i: number) => {
    const detail = p.kind === 'detail';
    const header = headerHtml({
      title: 'Medication and Activity Report',
      periodText: m.periodText,
      preparedText: m.preparedText,
      patient: m.patient,
      rightLabel: detail ? 'Detail' : 'Coverage',
      rightText: detail ? 'Medications, changes and activities' : m.coverageText,
    });
    const body = detail ? detailPage(p.blocks) : timelinePage(m, p.items, p.blocks);
    return `<div class="vs-page">${header}${body}${footerHtml(m.sources, m.methods, total > 1 ? `Page ${i + 1} of ${total}` : undefined)}</div>`;
  };
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Medication and Activity Report</title><style>${CSS}${EXTRA_CSS}</style></head><body>${m.pages.map(page).join('')}</body></html>`;
}
