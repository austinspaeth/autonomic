import { defaultState } from '../../migrate';
import type { AppState, Entry } from '../../types';
import type { HrPoint } from '../../pots/live';
import {
  BIN_SEC, CHART_MAX, LYING_SHOWN_SEC, buildStandReportModel, estimateStandHeight, riseCurve, standPageBody, timeOver,
} from '../stand';
import { renderStandReportHtml, shadeColor } from '../standHtml';

const END = '2026-12-09';

/** A strap test's 1 Hz trace: flat at `base` lying, then `rise` above it. */
function trace(base: number, rise: number, standAt = 300, end = 900): HrPoint[] {
  const out: HrPoint[] = [];
  for (let t = 0; t <= end; t++) out.push({ t, bpm: t > standAt ? base + rise : base });
  return out;
}

function stateWith(tests: { dk: string; e: Partial<Entry> }[], profile: Partial<AppState['profile']> = {}): AppState {
  const s = defaultState();
  s.profile = { ...(s.profile || {}), ...profile } as AppState['profile'];
  tests.forEach(({ dk, e }) => {
    const day = (s.days[dk] = s.days[dk] || ({} as AppState['days'][string]));
    day.readings = [...(day.readings || []), { type: 'standTest', time: '07:50', note: '', ...e } as Entry];
  });
  return s;
}

const strap = (id: string, base: number, rise: number, extra: Partial<Entry> = {}): Partial<Entry> => ({
  id, source: 'polar', baselineHr: base, peakHr: base + rise, peakDelta: rise, sustainedDelta: rise, standAt: 300, ...extra,
});

describe('stand test report model', () => {
  it('is null with no stand tests, so nothing is printed about nothing', () => {
    expect(buildStandReportModel({ state: defaultState(), endDk: END, units: 'imperial', seriesOf: () => null })).toBeNull();
  });

  it('draws each test as its rise above lying, on one time axis', () => {
    const pts = riseCurve(trace(70, 32), 300, 70);
    expect(pts).toHaveLength((LYING_SHOWN_SEC + 600) / BIN_SEC + 1);
    expect(pts[0]).toBe(0);
    expect(pts[LYING_SHOWN_SEC / BIN_SEC - 1]).toBe(0);
    expect(pts[pts.length - 1]).toBe(32);
  });

  it('leaves a gap, never a zero, where no sample fell', () => {
    const pts = riseCurve(trace(70, 30, 300, 600), 300, 70);
    // Ended five minutes into the stand: the second half has no points.
    expect(pts[pts.length - 1]).toBeNull();
    // The window AT the stand straddles it, so lying is the 12 before.
    expect(pts.filter((v) => v === 0).length).toBe(LYING_SHOWN_SEC / BIN_SEC);
  });

  it('counts time standing at the reference or more', () => {
    expect(timeOver(trace(70, 35), 300, 70, 30)).toBe(599);
    expect(timeOver(trace(70, 20), 300, 70, 30)).toBe(0);
  });

  it('shades by recency: the latest is drawn last, the oldest lightest', () => {
    const tests = [0, 1, 2].map((i) => ({ dk: `2026-1${i}-01`, e: strap(`t${i}`, 70, 30 + i) }));
    const m = buildStandReportModel({ state: stateWith(tests), endDk: END, units: 'imperial', seriesOf: (id) => trace(70, 30 + Number(id[1])) })!;
    const c = m.chart!.curves;
    expect(c.map((x) => x.date)).toEqual(['Oct 1', 'Nov 1', 'Dec 1']);
    expect(c.map((x) => x.shade)).toEqual([0, 0.5, 1]);
    expect(c.map((x) => x.latest)).toEqual([false, false, true]);
    const lum = (hex: string) => parseInt(hex.slice(1, 3), 16) + parseInt(hex.slice(3, 5), 16) + parseInt(hex.slice(5, 7), 16);
    expect(lum(shadeColor(0))).toBeGreaterThan(lum(shadeColor(0.5)));
  });

  it(`draws at most ${CHART_MAX} curves and says how many it left off`, () => {
    const tests = Array.from({ length: CHART_MAX + 3 }, (_, i) => ({ dk: `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + Math.floor(i / 12)).padStart(2, '0')}`, e: strap(`t${i}`, 70, 30) }));
    const m = buildStandReportModel({ state: stateWith(tests), endDk: END, units: 'imperial', seriesOf: () => trace(70, 30) })!;
    expect(m.chart!.curves).toHaveLength(CHART_MAX);
    expect(m.chart!.omitted).toBe(3);
    expect(m.kpis[0].value).toBe(String(CHART_MAX + 3));
  });

  it('puts a hand-entered test in the table only, from its own readings', () => {
    const m = buildStandReportModel({
      state: stateWith([
        { dk: '2026-12-01', e: { id: 'm', source: 'manual', baselineHr: 72, peakHr: 108, sustainedDelta: 33, standAt: 300, standReadings: [{ min: 1, hr: 98 }, { min: 3, hr: 104 }, { min: 5, hr: 106 }, { min: 10, hr: 105 }] } },
      ]),
      endDk: END, units: 'imperial', seriesOf: () => trace(72, 33),
    })!;
    expect(m.chart).toBeNull();
    expect(m.table.rows[0]).toMatchObject({ lying: '72', marks: ['98', '104', '106', '105'], rise: '+33', over: '' });
    expect(m.sources).toContain('heart rate entered by hand');
  });

  it('reads the minute columns off the trace, and leaves a mark it never reached empty', () => {
    const m = buildStandReportModel({
      state: stateWith([{ dk: '2026-12-01', e: strap('a', 70, 30, { endedEarly: true }) }]),
      endDk: END, units: 'imperial', seriesOf: () => trace(70, 30, 300, 700),
    })!;
    expect(m.table.rows[0].marks).toEqual(['100', '100', '100', '']);
    expect(m.table.rows[0].early).toBe(true);
    expect(m.testsText).toBe('1 recorded, 1 ended early');
    expect(m.protocol).toContain('* Ended before 10 min.');
  });

  it('uses the 40 bpm reference for ages 12 to 19', () => {
    const m = buildStandReportModel({
      state: stateWith([{ dk: '2026-12-01', e: strap('a', 70, 30) }], { birthday: '2010-05-01' }),
      endDk: END, units: 'imperial', seriesOf: () => trace(70, 30),
    })!;
    expect(m.threshold).toBe(40);
    expect(m.methods[0]).toContain('Reference line 40 bpm (ages 12 to 19)');
    expect(m.chart!.yMax).toBeGreaterThanOrEqual(60);
  });

  it('keeps to one page by shortening the table, oldest rows first', () => {
    const tests = Array.from({ length: 60 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 0, 1 + i * 5));
      return { dk: d.toISOString().slice(0, 10), e: strap(`t${i}`, 70, 30, { restSys: 104, restDia: 66 }) };
    });
    const m = buildStandReportModel({ state: stateWith(tests), endDk: END, units: 'imperial', seriesOf: () => trace(70, 30) })!;
    expect(m.table.more).toBeGreaterThan(0);
    expect(m.table.rows.length + m.table.more).toBe(60);
    expect(estimateStandHeight(m)).toBeLessThanOrEqual(standPageBody(m));
    expect(m.table.rows[0].date).toBe('Oct 23');
  });
});

describe('stand test report page', () => {
  const tests = [0, 1, 2].map((i) => ({ dk: `2026-1${i}-01`, e: strap(`t${i}`, 70, 30 + i, i === 2 ? { restSys: 104, restDia: 66 } : {}) }));
  const m = buildStandReportModel({
    state: stateWith(tests, { name: 'Jane <Q>' }), endDk: END, units: 'imperial', seriesOf: (id) => trace(70, 30 + Number(id[1])),
  })!;
  const html = renderStandReportHtml(m);

  it('runs no script and escapes what the user typed', () => {
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain('Jane &lt;Q&gt;');
  });

  it('names both ends of the chart and its reference', () => {
    expect(html).toContain('Dec 1, latest');
    expect(html).toContain('Oct 1, earliest');
    expect(html).toContain('30 bpm reference');
    expect(html).toContain('Earlier, lighter by age');
  });

  it('draws the latest in heavy ink and the older tests in lighter greys', () => {
    expect(html).toContain('stroke="#231F28" stroke-width="1.8"');
    expect(html).toContain(`stroke="${shadeColor(0)}"`);
    expect(html).toContain(`stroke="${shadeColor(0.5)}"`);
  });

  it('shows blood pressure columns only when a test has one', () => {
    expect(html).toContain('Blood pressure, mmHg');
    const bare = renderStandReportHtml(buildStandReportModel({
      state: stateWith([{ dk: '2026-12-01', e: strap('a', 70, 30) }]), endDk: END, units: 'imperial', seriesOf: () => trace(70, 30),
    })!);
    expect(bare).not.toContain('Blood pressure, mmHg');
  });
});
