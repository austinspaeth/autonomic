import { addDays } from '../../dates';
import { defaultState } from '../../migrate';
import type { InsightReport } from '../../insights';
import type { AppState, Entry } from '../../types';
import {
  CHART_H, BADGE_PT, othersText, TRACK_PT, badgeLayout, noteExtent, placeNotes, buildMedsReportModel, estimatePageHeight, niceTicks, pageBodyHeight,
  type MedsReportModel,
} from '../meds';
import { renderMedsReportHtml } from '../medsHtml';
import { PAGE_H_PX, countPages, withZoom } from '../html';

const END = '2026-12-07';

/** A deterministic PRNG, so the fixture is the same journal every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

interface MedSpec { type: string; label?: string; amount: string; times?: string[]; from?: string; to?: string; take?: number; every?: number; doseFrom?: { dk: string; amount?: string; times?: string[] } }

/** A journal like the comp's: 120 days, fourteen medications, four activities. */
function fixture(opts: { meds?: MedSpec[]; noHrv?: boolean; days?: number } = {}): AppState {
  const s = defaultState();
  s.profile = { ...(s.profile || {}), name: 'Emily Doe', sex: 'Female', birthday: '1992-04-02' } as AppState['profile'];
  const custom: Record<string, { label: string; icon: string; fields: [] }> = {};
  const r = rng(7);
  const meds: MedSpec[] = opts.meds ?? [
    { type: 'propranolol', label: 'Propranolol', amount: '10 mg', times: ['08:00', '20:00'], from: '2026-10-14', take: 0.95 },
    { type: 'fludro', label: 'Fludrocortisone', amount: '0.1 mg', take: 0.99 },
    { type: 'cetirizine', label: 'Cetirizine', amount: '10 mg', take: 0.86 },
    { type: 'magGlycinate', amount: '400 mg', times: ['21:30'], to: '2026-11-01', take: 0.91 },
    { type: 'electrolytes', label: 'Electrolytes', amount: '1 serving', take: 0.9, doseFrom: { dk: '2026-09-28', amount: '2 servings' } },
    { type: 'vitD3', amount: '2000 IU', take: 0.77 },
    { type: 'famotidine', label: 'Famotidine', amount: '20 mg', times: ['08:00', '20:00'], take: 0.87 },
    { type: 'montelukast', label: 'Montelukast', amount: '10 mg', times: ['21:00'], take: 0.99 },
    { type: 'ldn', label: 'Low dose naltrexone', amount: '4.5 mg', times: ['22:00'], take: 0.96 },
    { type: 'quercetin', amount: '500 mg', times: ['08:00', '20:00'], take: 0.77 },
    { type: 'melatonin', amount: '3 mg', times: ['22:30'], take: 0.81 },
    { type: 'coq10', amount: '200 mg', take: 0.83 },
    { type: 'omega3', amount: '1 g', take: 0.86 },
    { type: 'iron', label: 'Iron bisglycinate', amount: '25 mg', every: 2, take: 0.95 },
  ];
  meds.forEach((m) => { if (m.label) custom[m.type] = { label: m.label, icon: 'pill', fields: [] }; });
  s.customTypes = { ...(s.customTypes || {}), meds: custom } as AppState['customTypes'];
  s.customTypes!.activities = {
    walking: { label: 'Walking', icon: 'walk', fields: [] },
    bike: { label: 'Recumbent bike', icon: 'bike', fields: [] },
    pt: { label: 'Physical therapy', icon: 'target', fields: [] },
    stretching: { label: 'Stretching', icon: 'wind', fields: [] },
  } as unknown as NonNullable<AppState['customTypes']>['activities'];

  const total = opts.days ?? 120;
  const first = addDays(END, -(total - 1));
  let id = 0;
  for (let k = first, i = 0; k <= END; k = addDays(k, 1), i++) {
    if (r() < 0.2) continue; // a day with nothing logged
    const day: AppState['days'][string] = (s.days[k] = { readings: [], meds: [], activities: [] } as unknown as AppState['days'][string]);
    const t = i / total;
    if (!opts.noHrv) {
      day.readings!.push({ id: `h${id++}`, type: 'hrv', time: '07:10', note: '', source: 'polar', rmssd: Math.round(20 + 8 * t + r() * 5), sdnn: Math.round(32 + 6 * t + r() * 6), avgHr: Math.round(80 - 8 * t + r() * 4), durationSec: 300 } as Entry);
    }
    meds.forEach((m) => {
      if (m.from && k < m.from) return;
      if (m.to && k > m.to) return;
      if (m.every && i % m.every) return;
      if (r() > (m.take ?? 0.9)) return;
      const late = m.doseFrom && k >= m.doseFrom.dk;
      const amount = late ? m.doseFrom!.amount ?? m.amount : m.amount;
      ((late ? m.doseFrom!.times : undefined) ?? m.times ?? ['08:00']).forEach((time) =>
        day.meds!.push({ id: `m${id++}`, type: m.type, time, note: '', amount } as Entry));
    });
    const act = (type: string, p: number, dur: number, hr: number, from?: string) => {
      if (from && k < from) return;
      if (r() < p) day.activities!.push({ id: `a${id++}`, type, time: '16:00', note: '', duration: Math.round(dur * (0.6 + r() * 0.8)), avgHr: hr, maxHr: hr + 25 } as Entry);
    };
    act('walking', 0.45, 16, 96);
    act('bike', 0.4, 17, 105, '2026-10-20');
    act('pt', i % 5 === 0 ? 1 : 0, 45, 90, '2026-10-28');
    act('stretching', 0.2, 12, 80);
  }
  return s;
}

const build = (state: AppState, insights: InsightReport | null = null) =>
  buildMedsReportModel({ state, endDk: END, units: 'imperial', insights })!;

const changeTexts = (m: MedsReportModel) => m.changes.map((c) => `${c.dk} ${c.text}`);

describe('meds and activities report model', () => {
  it('is null with nothing taken and nothing done', () => {
    expect(buildMedsReportModel({ state: defaultState(), endDk: END, units: 'imperial', insights: null })).toBeNull();
  });

  it('finds the starts, the stop and the dose change, numbered by date', () => {
    const m = build(fixture());
    expect(changeTexts(m)).toEqual([
      // The first DOSE on or after the day the fixture changes it: it skips
      // random days, as a real journal does.
      '2026-09-29 Electrolytes raised from 1 serving daily to 2 servings daily',
      '2026-10-14 Propranolol 10 mg twice daily started',
      '2026-10-20 Recumbent bike started',
      '2026-10-29 Physical therapy started',
      '2026-11-02 Magnesium Glycinate stopped',
    ]);
    expect(m.changes.map((c) => c.n)).toEqual([1, 2, 3, 4, 5]);
  });

  it('never calls the first days of a journal a start', () => {
    // A journal that begins inside the window: everything is "since", nothing started.
    const m = build(fixture({ days: 60 }));
    expect(m.changes.filter((c) => c.kind === 'started' && c.group === 'med')).toHaveLength(0);
  });

  it('runs onto a second timeline page, charts repeated, list continued', () => {
    const m = build(fixture());
    const tl = m.pages.filter((p) => p.kind === 'timeline');
    expect(tl.length).toBeGreaterThanOrEqual(2);
    const p2 = tl[1];
    expect(p2.kind === 'timeline' && p2.items[0]).toEqual(expect.objectContaining({ kind: 'head' }));
    expect(p2.kind === 'timeline' && (p2.items[0] as { text: string }).text).toMatch(/continued$/);
    // Every item appears exactly once across the timeline pages.
    const labels = tl.flatMap((p) => (p.kind === 'timeline' ? p.items : [])).filter((t) => t.kind !== 'head').map((t) => (t as { label: string }).label);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels).toHaveLength(18);
    expect(m.pages[m.pages.length - 1].kind).toBe('detail');
    m.pages.forEach((p) => expect(estimatePageHeight(m, p)).toBeLessThanOrEqual(pageBodyHeight(m)));
  });

  it('starts the detail tables under the last timeline page when it has room', () => {
    // Two medications: one timeline page with most of it free.
    const m = build(fixture({ meds: [{ type: 'a', label: 'Alpha', amount: '1 mg' }, { type: 'b', label: 'Beta', amount: '2 mg' }] }));
    const first = m.pages[0];
    expect(first.kind === 'timeline' && first.blocks.map((b) => b.kind)[0]).toBe('changes');
    m.pages.forEach((p) => expect(estimatePageHeight(m, p)).toBeLessThanOrEqual(pageBodyHeight(m)));
  });

  it('fills the timeline pages with rows, then lists the changes once after them', () => {
    // Many medications, each started on its own day: a long change list must
    // not take room from the rows or be repeated on every timeline page.
    const many = fixture({ meds: Array.from({ length: 30 }, (_, i) => ({ type: `m${i}`, label: `Medication ${i}`, amount: '10 mg', take: 0.9 })) });
    const m = build(many);
    const tl = m.pages.filter((p) => p.kind === 'timeline');
    const firstRows = tl[0].kind === 'timeline' ? tl[0].items.filter((t) => t.kind !== 'head').length : 0;
    expect(firstRows).toBeGreaterThanOrEqual(10);
    // Changes appear only after the last timeline row, starting exactly once.
    const starts = m.pages.flatMap((p, i) => p.blocks.filter((b) => b.kind === 'changes' && !b.continued).map(() => i));
    expect(starts).toHaveLength(m.changes.length ? 1 : 0);
    if (starts.length) expect(starts[0]).toBeGreaterThanOrEqual(tl.length - 1);
    m.pages.forEach((p) => expect(estimatePageHeight(m, p)).toBeLessThanOrEqual(pageBodyHeight(m)));
  });

  it('puts the changed items first, in change order', () => {
    const m = build(fixture());
    const first = m.pages[0].kind === 'timeline' ? m.pages[0].items.slice(1, 4).map((t) => (t as { label: string }).label) : [];
    expect(first).toEqual(['Electrolytes', 'Propranolol', 'Magnesium Glycinate']);
  });

  it('draws a day with nothing logged as not logged, never as not taken', () => {
    const m = build(fixture());
    const line = m.pages.flatMap((p) => (p.kind === 'timeline' ? p.items : [])).find((t) => t.kind === 'med' && t.label === 'Fludrocortisone');
    expect(line && line.kind === 'med' && line.runs.some((r) => r.kind === 'unlogged')).toBe(true);
  });

  it('takes before and after medians only with enough readings', () => {
    const m = build(fixture());
    const around = m.pages.flatMap((p) => (p.kind === 'detail' ? p.blocks : [])).find((b) => b.kind === 'around');
    expect(around && around.kind === 'around' && around.rows[0].rmssd).toEqual(expect.objectContaining({ before: expect.any(Number) }));
    const none = build(fixture({ noHrv: true }));
    expect(none.charts).toHaveLength(0);
    const a2 = none.pages.flatMap((p) => (p.kind === 'detail' ? p.blocks : [])).find((b) => b.kind === 'around');
    expect(a2 && a2.kind === 'around' && a2.rows.every((r) => !r.rmssd && !r.rhr)).toBe(true);
  });

  it('lists only Insights findings about these items, labelled by their tier', () => {
    const corr = (factorId: string, extra: object = {}) => ({
      id: `${factorId}|rmssd|0`, factorId, driverKey: factorId, driver: 'x', outcome: 'rmssd', metric: 'RMSSD', unit: 'ms', lag: 0,
      r: 0.5, rText: '+0.50', deltaText: '+4 ms', deltaValue: '+4', good: true, q: 0.01, pips: 3, confidence: 'Moderate',
      n: 60, note: '24 days with it, 38 without', headline: '', detail: '26 vs 22 ms', high: 26, low: 22, highLabel: '', lowLabel: '', ...extra,
    });
    const ins = {
      demo: false, correlations: [corr('med:propranolol'), corr('symptom:dizzy')],
      early: [corr('activity:bike', { tier: 'unconfirmed', lag: 1, high: 20, low: 24, deltaText: `${'−'}4 ms` })],
    } as unknown as InsightReport;
    const m = build(fixture(), ins);
    const links = m.pages.flatMap((p) => (p.kind === 'detail' ? p.blocks : [])).find((b) => b.kind === 'links');
    expect(links && links.kind === 'links' && links.rows.map((r) => [r.n, r.item, r.pattern, r.confidence])).toEqual([
      [2, 'Propranolol', 'higher RMSSD', 'Moderate'],
      [3, 'Recumbent bike', 'lower next-day RMSSD', 'Unconfirmed'],
    ]);
  });

  it('never prints a link from the demo month', () => {
    const ins = { demo: true, correlations: [{ factorId: 'med:propranolol' }], early: [] } as unknown as InsightReport;
    const m = build(fixture(), ins);
    expect(m.pages.some((p) => p.kind === 'detail' && p.blocks.some((b) => b.kind === 'links'))).toBe(false);
  });

  it('keeps every detail page inside the page body', () => {
    const many = fixture({ meds: Array.from({ length: 70 }, (_, i) => ({ type: `m${i}`, label: `Medication ${i}`, amount: '10 mg', take: 0.9 })) });
    const m = build(many);
    m.pages.forEach((p) => expect(estimatePageHeight(m, p)).toBeLessThanOrEqual(pageBodyHeight(m)));
    // A split table says so on the page it continues onto.
    expect(m.pages.some((p) => p.kind === 'detail' && p.blocks.some((b) => b.continued))).toBe(true);
  });

  it('chooses round axis ticks around the data', () => {
    expect(niceTicks(19, 29).ticks).toEqual([15, 20, 25, 30]);
    expect(niceTicks(66, 82)).toEqual({ ticks: [60, 70, 80, 90], lo: 55, hi: 95 });
  });
});

describe('meds and activities report html', () => {
  it('says the links and the before and after are correlations, in words', () => {
    const ins = { demo: false, correlations: [], early: [] } as unknown as InsightReport;
    const html = renderMedsReportHtml(build(fixture(), ins));
    expect(html).toMatch(/Correlation only\./);
    expect(html).toMatch(/correlations in the data are associations only, not causes/);
    expect(html).not.toMatch(/Linked in Insights|Schedule|By: under way/);
    expect(html).not.toMatch(/<script/i);
  });

  it('numbers its pages and repeats the charts on each timeline page', () => {
    const m = build(fixture());
    const html = renderMedsReportHtml(m);
    expect(html).toContain(`Page 1 of ${m.pages.length}`);
    const tl = m.pages.filter((p) => p.kind === 'timeline').length;
    expect(html.split(`height:${CHART_H}pt`).length - 1).toBe(tl * m.charts.length);
  });

  it('previews every page, stacked with a gap, never just the first', () => {
    const m = build(fixture());
    const html = renderMedsReportHtml(m);
    expect(countPages(html)).toBe(m.pages.length);
    const z = withZoom(html, 0.5, { gapPx: 10 });
    // 10 screen px at half scale is 20 page px between pages.
    expect(z).toContain(`height:${m.pages.length * PAGE_H_PX + (m.pages.length - 1) * 20}px`);
    expect(z).toContain('.vs-page + .vs-page { margin-top:20px; }');
  });

  it('escapes what the user typed', () => {
    const html = renderMedsReportHtml(build(fixture({ meds: [{ type: 'x', label: '<b>Salt</b>', amount: '1 g', take: 1 }] })));
    expect(html).toContain('&lt;b&gt;Salt&lt;/b&gt;');
  });

  // Writes the fixture's pages for a look in a browser: DUMP_MEDS=dir npx jest meds.test
  const dump = process.env.DUMP_MEDS;
  (dump ? it : it.skip)('dumps the fixture', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    const corr = (factorId: string, metric: string, extra: object = {}) => ({
      id: `${factorId}|${metric}`, factorId, metric, lag: 0, deltaText: '+4 ms', confidence: 'Moderate',
      note: '24 days with it, 38 without', detail: '26 vs 22 ms', high: 26, low: 22, ...extra,
    });
    const ins = {
      demo: false,
      correlations: [corr('med:propranolol', 'RMSSD'), corr('med:propranolol', 'Resting HR', { high: 74, low: 79, deltaText: `${'−'}5 bpm`, detail: '74 vs 79 bpm', confidence: 'Strong' }), corr('med:magGlycinate', 'Sleep', { deltaText: '+0.4 h', detail: '7.3 vs 6.9 h', confidence: 'Weak' })],
      early: [corr('activity:bike', 'RMSSD', { tier: 'unconfirmed', lag: 1, high: 21, low: 24, deltaText: `${'−'}3 ms`, detail: '21 vs 24 ms', note: 'Next day · 14 days with it, 52 without' })],
    } as unknown as InsightReport;
    fs.writeFileSync(`${dump}/meds.html`, renderMedsReportHtml(build(fixture(), ins)));
    fs.writeFileSync(`${dump}/meds-nohrv.html`, renderMedsReportHtml(build(fixture({ noHrv: true, days: 60 }))));
  });
});

describe('meds report timeline layout', () => {
  const N = 90;
  const ptOf = (b: { left: number }) => (b.left / 100) * TRACK_PT;
  const inside = (xs: { left: number }[]) => xs.every((b) => ptOf(b) >= BADGE_PT / 2 - 0.01 && ptOf(b) <= TRACK_PT - BADGE_PT / 2 + 0.01);

  it('keeps every badge on the page when changes crowd the right end', () => {
    const changes = Array.from({ length: 35 }, (_, i) => ({ at: 40 + Math.floor(i * 1.4) }));
    const slots = badgeLayout(changes, N);
    expect(inside(slots)).toBe(true);
    // Badges sharing a row never overlap.
    [0, 1].forEach((r) => {
      const xs = slots.filter((b) => b.row === r).map(ptOf);
      xs.slice(1).forEach((x, i) => expect(x - xs[i]).toBeGreaterThanOrEqual(BADGE_PT));
    });
  });

  it('uses one row when the badges fit, two when they do not', () => {
    expect(badgeLayout([{ at: 5 }, { at: 50 }], N).every((b) => b.row === 0)).toBe(true);
    const crowd = badgeLayout(Array.from({ length: 50 }, (_, i) => ({ at: i })), N);
    expect(new Set(crowd.map((b) => b.row)).size).toBe(2);
    expect(inside(crowd)).toBe(true);
  });

  it('drops a row label that would collide with another or with the bars', () => {
    const notes = [
      { text: 'Stopped Nov 2', at: 52, side: 'after' as const },
      { text: 'Started Nov 21', at: 71, side: 'before' as const },
    ];
    const kept = placeNotes(notes, [], N);
    expect(kept.map((t) => t.text)).toEqual(['Stopped Nov 2']);
    // No two kept labels overlap, and none sits on a bar.
    const bars: [number, number][] = [[20, 30]];
    const onBar = placeNotes([{ text: 'Started Oct 1', at: 30, side: 'before' as const }], bars, N);
    expect(onBar).toHaveLength(0);
    const clear = placeNotes([{ text: 'Started Oct 1', at: 60, side: 'before' as const }], bars, N);
    expect(clear).toHaveLength(1);
    expect(noteExtent(clear[0], N)[0]).toBeGreaterThan((30 / N) * TRACK_PT);
  });
});

describe('around each change, other changes cell', () => {
  it('lists at most three dates and counts the rest', () => {
    expect(othersText([])).toBe('none');
    expect(othersText(['Oct 1', 'Oct 1', 'Oct 3'])).toBe('Oct 1, Oct 3');
    expect(othersText(['Oct 1', 'Oct 2', 'Oct 3', 'Oct 4', 'Oct 5'])).toBe('Oct 1, Oct 2, Oct 3 +2 more');
  });
});
