import * as fs from 'fs';
import * as path from 'path';
import { demoDays } from '../../demo';
import { defaultState } from '../../migrate';
import { addDays, todayKey } from '../../dates';
import type { AppState, Entry } from '../../types';
import { buildReportModel, estimateHeight, fitToPage, md, pageBody, REPORT_DAYS, type ReportModel } from '../model';
import { FONTS_SLOT, fontFaceCss, renderReportHtml, withFonts, withZoom } from '../html';

const END = todayKey();

function build(state: AppState, over: Partial<Parameters<typeof buildReportModel>[0]> = {}): ReportModel {
  return buildReportModel({ state, ctx: {}, endDk: END, cycle: null, healthName: 'Apple Health', units: 'imperial', ...over });
}

/** The demo journal plus what it does not model: stand tests (with and without
 *  blood pressure) and a medication started inside the window. */
function richState(): AppState {
  const s = defaultState();
  // A deep copy: demoDays() hands back the same objects on every call.
  s.days = JSON.parse(JSON.stringify(demoDays()));
  // Only the tests' own stand tests, so the rows below are known.
  Object.values(s.days).forEach((d) => { d.readings = (d.readings || []).filter((r) => r.type !== 'standTest'); });
  s.profile = { ...(s.profile || {}), sex: 'Female', birthday: '1992-03-04', height: '66', weight: '138' } as AppState['profile'];
  const rises = [44, 41, 38, 36, 33, 29];
  rises.forEach((rise, i) => {
    const dk = addDays(END, -(5 + i * 8));
    const d = s.days[dk] || (s.days[dk] = { readings: [] } as never);
    const r: Entry = { id: `st${i}`, type: 'standTest', time: '09:00', baselineHr: 72, peakHr: 72 + rise + 4, sustainedDelta: rise };
    if (i % 2 === 0) Object.assign(r, { restSys: 104, restDia: 66, standBp: [{ min: 5, sys: 98, dia: 68 }, { min: 10, sys: 96, dia: 70 }] });
    d.readings = [...(d.readings || []), r];
  });
  for (let i = 0; i < 30; i++) {
    const dk = addDays(END, -i);
    const d = s.days[dk];
    if (!d) continue;
    d.meds = [...(d.meds || []),
      { id: `p${i}a`, type: 'custom-propranolol', time: '08:00', amount: '10' },
      { id: `p${i}b`, type: 'custom-propranolol', time: '20:00', amount: '10' }];
  }
  s.customTypes = { ...(s.customTypes || {}), meds: { 'custom-propranolol': { label: 'Propranolol', icon: 'pill', fields: [{ type: 'number', key: 'amount', label: 'Amount', unit: 'mg' }] } } } as never;
  return s;
}

describe('Autonomic Report model', () => {
  it('builds a full page from a rich journal', () => {
    const m = build(richState());
    expect(m.periodText).toContain(`${REPORT_DAYS} days`);
    expect(m.patient[0]).toMatch(/^Female, \d+ years$/);
    expect(m.vitals.rows.map((r) => r.label)).toEqual(expect.arrayContaining(['Baseline RMSSD, ms', 'Sleep duration']));
    expect(m.stand.rows).toHaveLength(6);
    // Most recent first: the rises were planted oldest-last.
    expect(m.stand.rows.map((r) => r.riseNum)).toEqual([44, 41, 38, 36, 33, 29]);
    expect(m.stand.rows[0].rise).toBe('+44');
    expect(m.stand.hasBp).toBe(true);
    expect(m.findings.length).toBeGreaterThanOrEqual(2);
    expect(m.findings.length).toBeLessThanOrEqual(5);
    const prop = m.meds.rows.find((r) => r.label === 'Propranolol');
    expect(prop?.dose).toBe('10 mg twice daily');
    // A built-in the fresh-install catalog hides keeps its own name and its
    // free-text dose.
    const d3 = m.meds.rows.find((r) => r.label === 'Vitamin D3');
    expect(d3?.dose).toMatch(/^5000 IU/);
    expect(m.meds.rows.some((r) => /^[a-z]+[A-Z0-9]/.test(r.label))).toBe(false);
  });

  it('never prints a 0 for something unknown, nor NaN or undefined', () => {
    // The page without its embedded fonts, whose base64 spells anything.
    const html = renderReportHtml(build(richState())).replace(/<style>[\s\S]*<\/style>/, '');
    expect(html).not.toMatch(/NaN|undefined|null|Infinity/);
    expect(html).not.toContain('0 of 0');
  });

  it('an empty journal is a header and a footer, with no empty modules', () => {
    const m = build(defaultState());
    expect(m.findings).toEqual([]);
    expect(m.vitals.rows).toEqual([]);
    expect(m.stand.rows).toEqual([]);
    expect(m.symptoms.rows).toEqual([]);
    expect(m.meds.rows).toEqual([]);
    const html = renderReportHtml(m);
    expect(html).not.toContain('Key findings');
    expect(html).not.toContain('Vitals and autonomic measures');
    expect(html).toContain('Autonomic Report');
    expect(html).toContain('Not a diagnostic document');
    expect(html).toContain(`0 of ${REPORT_DAYS} days logged`);
  });

  it('carries no pacing line', () => {
    expect(build(richState()).alsoTracked.find((a) => a.name === 'Pacing')).toBeUndefined();
  });

  it('leads with the name from the profile when there is one', () => {
    const s = richState();
    s.profile = { ...s.profile, name: 'Jane Q Patient' };
    const m = build(s);
    expect(m.patient[0]).toBe('Jane Q Patient');
    expect(m.patient[1]).toMatch(/^Female, \d+ years$/);
  });

  it('reports fluids, never a day with none logged as zero', () => {
    const s = richState();
    const m = build(s);
    const row = m.vitals.rows.find((r) => r.label.startsWith('Fluid intake'));
    expect(row?.label).toBe('Fluid intake, oz/day');
    expect(Number(row?.median)).toBeGreaterThan(0);
    expect(build(s, { units: 'metric' }).vitals.rows.find((r) => r.label.startsWith('Fluid'))?.label).toBe('Fluid intake, L/day');
  });

  it('stars fainting and lists it first', () => {
    const s = richState();
    const dk = addDays(END, -3);
    s.days[dk].symptoms = [...(s.days[dk].symptoms || []), { id: 'f1', type: 'presyncope', time: '10:00' } as Entry];
    const m = build(s);
    expect(m.symptoms.rows[0]).toMatchObject({ label: 'Near faint / presyncope', flag: true, days: 1 });
    const html = renderReportHtml(m);
    expect(html).toContain('aria-label="flagged"');
    expect(html).toContain('Serious symptom');
    const text = m.findings.map((f) => f.map((x) => x.t).join(''));
    expect(text).toContain(`Near faint / presyncope on 1 day of ${m.coverageText.split(' ')[0]} logged.`);
    expect(text.some((t) => /presyncope was the most frequent/.test(t))).toBe(false);
  });

  it('stars every serious symptom, in the fixed order, and counts a custom "Fall" as the fall', () => {
    const s = richState();
    const dk = addDays(END, -3);
    s.customTypes = { ...(s.customTypes || {}), symptoms: { ...(s.customTypes?.symptoms || {}), 'custom-fall': { label: 'Fall', icon: 'alert', fields: [] } } };
    s.days[dk].symptoms = [...(s.days[dk].symptoms || []),
      { id: 'b1', type: 'shortnessOfBreath', time: '09:00' },
      { id: 'c1', type: 'chestPain', time: '10:00' },
      { id: 'f1', type: 'custom-fall', time: '11:00' },
      { id: 'f2', type: 'fall', time: '12:00' },
    ] as Entry[];
    const m = build(s);
    const flagged = m.symptoms.rows.filter((r) => r.flag).map((r) => r.label);
    // One fall row, not two, ahead of chest pain and shortness of breath.
    expect(flagged.slice(0, 3)).toEqual(['Fall', 'Chest pain / tightness', 'Shortness of breath']);
    expect(m.symptoms.rows.filter((r) => r.label === 'Fall')).toHaveLength(1);
    expect(m.symptoms.rows.find((r) => r.label === 'Fall')?.days).toBe(1);
    const text = m.findings.map((f) => f.map((x) => x.t).join(''));
    expect(text.some((t) => /^Fall on 1 day, Chest pain \/ tightness on 1 day and Shortness of breath on 1 day of \d+ logged\.$/.test(t))).toBe(true);
  });

  it('says how HRV and the stand test were measured, at the age threshold', () => {
    const s = richState();
    const html = renderReportHtml(build(s));
    expect(html).toContain('5 minute resting reading');
    expect(html).toContain('Reference line 30 bpm');
    s.profile = { ...s.profile, birthday: addDays(END, -365 * 15 - 10) };
    const teen = build(s);
    expect(teen.stand.threshold).toBe(40);
    expect(renderReportHtml(teen)).toContain('40 bpm reference');
    expect(renderReportHtml(build(defaultState()))).not.toContain('Holter');
  });

  it('a partner-less half-width module takes the full row', () => {
    const m = build(richState());
    const html = renderReportHtml({ ...m, alsoTracked: [] });
    expect(html).not.toContain('flex:7 1 0');
  });
});

describe('fitting to one page', () => {
  it('shortens long lists to fit, ending each with its overflow line', () => {
    const base = build(richState());
    const many = (n: number, f: (i: number) => unknown) => Array.from({ length: n }, (_, i) => f(i));
    const fat: ReportModel = {
      ...base,
      findings: many(5, () => [{ t: 'A finding long enough to wrap across three lines of the findings column on the page, certainly, because it keeps going well past the second line.' }]) as ReportModel['findings'],
      alsoTracked: many(3, (i) => ({ name: `X${i}`, text: 'Median 7h 12m. Awake median 38m. Overnight HR 54 to 68 bpm.' })) as ReportModel['alsoTracked'],
      vitals: { rows: many(7, () => base.vitals.rows[0]) as ReportModel['vitals']['rows'], showTrend: true },
      stand: { rows: many(10, () => base.stand.rows[0]) as ReportModel['stand']['rows'], hasBp: true, more: 3, threshold: 30 },
      symptoms: { rows: many(12, (i) => ({ label: `S${i}`, days: 10, of: 70, change: '+1' })) as ReportModel['symptoms']['rows'], priorText: 'x', more: 0 },
      meds: { rows: many(12, (i) => ({ label: `M${i}`, dose: '1 mg', days: '1 of 2', since: 'Before Sep 9', changed: false })) as ReportModel['meds']['rows'], more: 0 },
    };
    const fitted = fitToPage(fat, ['sleep', 'bowel', 'cycle']);
    expect(estimateHeight(fat)).toBeGreaterThan(pageBody(fat));
    expect(estimateHeight(fitted)).toBeLessThanOrEqual(pageBody(fitted));
    expect(fitted.alsoTracked.length).toBeLessThan(3);
    expect(fitted.symptoms.more + fitted.meds.more + fitted.stand.more).toBeGreaterThan(0);
    // Floors hold.
    expect(fitted.symptoms.rows.length).toBeGreaterThanOrEqual(3);
    expect(fitted.meds.rows.length).toBeGreaterThanOrEqual(5);
    expect(fitted.stand.rows.length).toBeGreaterThanOrEqual(4);
  });

  it('a page that fits is left alone', () => {
    const m = build(defaultState());
    expect(fitToPage(m)).toEqual(m);
  });
});

describe('Autonomic Report page', () => {
  it('carries no name line and no red rule; the profile is the patient line', () => {
    const html = renderReportHtml(build(richState())).replace(/<style>[\s\S]*<\/style>/, '');
    expect(html).not.toContain('vs-s">Name<');
    expect(html).not.toMatch(/border-top:[^;"]*#E03127/);
    expect(html).toMatch(/Female, \d+ years/);
    const bare = renderReportHtml(build(defaultState())).replace(/<style>[\s\S]*<\/style>/, '');
    expect(bare).not.toContain('vs-s">Name<');
  });

  it('runs no script and fetches nothing', () => {
    const html = renderReportHtml(build(richState()));
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/(src|href)="https?:/i);
    expect(html).not.toMatch(/url\(https?:/i);
  });

  it('escapes what the user typed', () => {
    const s = richState();
    s.customTypes = { ...(s.customTypes || {}), meds: { 'custom-propranolol': { label: '<b>Prop</b> & co', icon: 'pill', fields: [] } } } as never;
    const html = renderReportHtml(build(s));
    expect(html).toContain('&lt;b&gt;Prop&lt;/b&gt; &amp; co');
  });

  it('the preview zooms the same page', () => {
    const html = renderReportHtml(build(defaultState()));
    expect(withZoom(html, 0.5)).toContain('transform:scale(0.5)');
    expect(withZoom(html, 0.5)).not.toContain('zoom:');
  });

  it('draws the same mark as the app', () => {
    const icon = fs.readFileSync(path.join(__dirname, '../../../components/Icon.tsx'), 'utf8');
    const d = /const BRAND_D = '([^']+)'/.exec(icon)?.[1];
    expect(d).toBeTruthy();
    expect(renderReportHtml(build(defaultState()))).toContain(`d="${d}"`);
  });

  it('formats dates in fixed English', () => {
    expect(md('2026-10-14')).toBe('Oct 14');
  });
});

describe('report fonts', () => {
  it('leaves one slot for the fonts, which the shell fills from the assets', () => {
    const html = renderReportHtml(build(richState()));
    expect(html.split(FONTS_SLOT).length).toBe(2);
    const filled = withFonts(html, fontFaceCss('TUFO', 'SU5D'));
    expect(filled).not.toContain(FONTS_SLOT);
    expect(filled).toContain("font-family:'Manrope'");
    expect(filled).toContain('base64,TUFO');
    expect(filled).toContain('base64,SU5D');
  });

  it('ships both faces as woff2 assets', () => {
    for (const f of ['Manrope.woff2', 'Inconsolata.woff2']) {
      const bytes = fs.readFileSync(path.join(__dirname, '../../../../assets/report', f));
      expect(bytes.subarray(0, 4).toString('latin1')).toBe('wOF2');
    }
  });
});
