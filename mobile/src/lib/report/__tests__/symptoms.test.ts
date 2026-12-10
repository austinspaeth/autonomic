import { addDays } from '../../dates';
import { defaultState } from '../../migrate';
import type { AppState, Entry } from '../../types';
import {
  SERIOUS, WINDOW_MIN_LOGGED, buildSymptomReportModel, estimatePageHeight, hasSymptomsIn, pageBodyHeight,
  type SymptomReportModel,
} from '../symptoms';
import { renderSymptomReportHtml } from '../symptomsHtml';
import { countPages } from '../html';
import { asSeverity, severityOf } from '../../symptomSeverity';
import { typesFor } from '../../typeResolve';

const END = '2026-12-07';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

/** The comp's journal: 90 days, 70 of them logged, fourteen symptoms. */
function fixture(extra = 0): AppState {
  const s = defaultState();
  s.profile = { ...(s.profile || {}), name: 'Emily Doe', sex: 'Female', birthday: '1992-04-02' } as AppState['profile'];
  const r = rng(11);
  const pool: [string, number][] = [
    ['lightHeaded', 0.5], ['fatigue', 0.4], ['palpitations', 0.3], ['brainFog', 0.27], ['insomnia', 0.1],
    ['nausea', 0.09], ['heatIntolerance', 0.08], ['headache', 0.06], ['tremor', 0.05],
    ['syncope', 0.03], ['fall', 0.015], ['chestPain', 0.07], ['shortnessOfBreath', 0.07], ['presyncope', 0.08],
  ];
  for (let i = 0; i < extra; i++) pool.push([`custom-s${i}`, 0.05]);
  s.customTypes = { ...(s.customTypes || {}), symptoms: Object.fromEntries(
    Array.from({ length: extra }, (_, i) => [`custom-s${i}`, { label: `Custom symptom ${i + 1}`, icon: 'alert', fields: [] }]),
  ) };
  const grades = ['Mild', 'Moderate', 'Severe', ''];
  for (let i = 0; i < 90; i++) {
    const dk = addDays(END, -i);
    if (r() < 0.22) continue; // not logged
    const day = { ...(s.days[dk] || {}), symptoms: [] as Entry[] } as AppState['days'][string];
    day.food = { water: 1.5, triggers: {}, meals: [] } as never;
    pool.forEach(([type, p], n) => {
      if (r() < p) day.symptoms.push({ id: `${dk}-${n}`, type, time: '10:00', note: '', ...(grades[Math.floor(r() * 4)] ? { severity: grades[Math.floor(r() * 3)] } : {}) });
    });
    s.days[dk] = day;
  }
  return s;
}

const build = (s: AppState): SymptomReportModel => buildSymptomReportModel({ state: s, endDk: END, units: 'imperial' })!;

describe('severity', () => {
  it('reads the field, the old Twitching words and an older import note, never a guess', () => {
    expect(asSeverity('moderate')).toBe('Moderate');
    expect(asSeverity('Minor')).toBe('Mild');
    expect(asSeverity('')).toBeNull();
    expect(severityOf({ id: 'a', type: 'x', severity: 'Severe' } as Entry)).toBe('Severe');
    expect(severityOf({ id: 'a', type: 'x', imported: true, note: 'Moderate · From Apple Health' } as Entry)).toBe('Moderate');
    // A note somebody typed is never read as a grade.
    expect(severityOf({ id: 'a', type: 'x', note: 'Mild headache after lunch' } as Entry)).toBeNull();
    expect(severityOf({ id: 'a', type: 'x' } as Entry)).toBeNull();
  });
});

describe('symptom report', () => {
  it('is nothing without a symptom in the window', () => {
    const s = defaultState();
    expect(hasSymptomsIn(s, END)).toBe(false);
    expect(buildSymptomReportModel({ state: s, endDk: END, units: 'imperial' })).toBeNull();
  });

  it('always shows the five serious symptoms in the fixed order, first in every list', () => {
    const m = build(fixture());
    expect(m.serious.map((b) => b.name)).toEqual(['Fainting', 'Fall', 'Chest pain', 'Shortness of breath', 'Near fainting']);
    const firstOther = m.lines.findIndex((l) => !l.serious);
    expect(m.lines.slice(0, firstOther).every((l) => l.serious)).toBe(true);
    const order = SERIOUS.map((x) => x.type);
    const seen = m.lines.filter((l) => l.serious).map((l) => order.indexOf(l.type));
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    // The rest by days logged, most first.
    const rest = m.lines.slice(firstOther).map((l) => l.days);
    expect(rest).toEqual([...rest].sort((a, b) => b - a));
  });

  it('shows a serious symptom never logged as 0 and "None logged", and leaves it out of the lists', () => {
    const s = fixture();
    Object.values(s.days).forEach((d) => { d.symptoms = (d.symptoms || []).filter((e) => e.type !== 'fall'); });
    const m = build(s);
    expect(m.serious[1]).toEqual({ name: 'Fall', days: 0, last: null });
    expect(m.lines.some((l) => l.type === 'fall')).toBe(false);
    expect(renderSymptomReportHtml(m)).toContain('None logged');
  });

  it('never lists a serious symptom twice: a custom "Fall" is the fall, and the picker offers one', () => {
    const s = fixture();
    s.customTypes = { ...(s.customTypes || {}), symptoms: { ...(s.customTypes?.symptoms || {}), 'custom-fall': { label: 'fall', icon: 'alert', fields: [] } } };
    s.days[END].symptoms.push({ id: 'cf', type: 'custom-fall', time: '09:00' });
    const m = build(s);
    expect(m.lines.filter((l) => l.name === 'Fall')).toHaveLength(1);
    expect(m.lines.some((l) => l.type === 'custom-fall')).toBe(false);
    const picker = Object.values(typesFor(s, 'symptoms')).filter((t) => t.label.toLowerCase() === 'fall');
    expect(picker).toHaveLength(1);
  });

  it('counts DAYS, and a day takes its worst grade; ungraded days are Not rated, never Mild', () => {
    const s = defaultState();
    const dk = END;
    s.days[dk] = { ...(s.days[dk] || {}), symptoms: [
      { id: '1', type: 'fatigue', time: '08:00', severity: 'Mild' },
      { id: '2', type: 'fatigue', time: '12:00', severity: 'Severe' },
      { id: '3', type: 'fatigue', time: '18:00' },
    ] } as AppState['days'][string];
    const dk2 = addDays(END, -1);
    s.days[dk2] = { ...(s.days[dk2] || {}), symptoms: [{ id: '4', type: 'fatigue', time: '08:00' }] } as AppState['days'][string];
    const m = build(s);
    const f = m.lines.find((l) => l.type === 'fatigue')!;
    expect(f.days).toBe(2);
    expect([f.mild, f.moderate, f.severe, f.unrated]).toEqual([0, 0, 1, 1]);
    expect(m.anyUnrated).toBe(true);
    expect(m.coverageText).toBe('2 of 90 days logged, 4 symptom entries');
  });

  it('compares the last 30 days with the 30 before, and says nothing when either is thin', () => {
    const m = build(fixture());
    expect(m.lines.every((l) => /^(\+\d+|−\d+|0)$/.test(l.change))).toBe(true);
    const s = defaultState();
    for (let i = 0; i < WINDOW_MIN_LOGGED - 1; i++) {
      s.days[addDays(END, -i)] = { ...(s.days[addDays(END, -i)] || {}), symptoms: [{ id: `x${i}`, type: 'nausea', time: '09:00' }] } as AppState['days'][string];
    }
    expect(build(s).lines[0].change).toBe('');
  });

  it('fits the comp on one page', () => {
    const m = build(fixture());
    expect(m.pages).toHaveLength(1);
    expect(estimatePageHeight(m.pages[0])).toBeLessThanOrEqual(pageBodyHeight(m));
  });

  it('carries a long list onto more pages, continued, with every page fitting', () => {
    const m = build(fixture(40));
    expect(m.pages.length).toBeGreaterThan(1);
    m.pages.forEach((p) => expect(estimatePageHeight(p)).toBeLessThanOrEqual(pageBodyHeight(m)));
    const strips = m.pages.flatMap((p) => p.blocks).filter((b) => b.kind === 'strips');
    const table = m.pages.flatMap((p) => p.blocks).filter((b) => b.kind === 'table');
    expect(strips.flatMap((b) => (b.kind === 'strips' ? b.rows : [])).length).toBe(m.lines.length);
    expect(table.flatMap((b) => (b.kind === 'table' ? b.rows : [])).length).toBe(m.lines.length);
    const html = renderSymptomReportHtml(m);
    expect(countPages(html)).toBe(m.pages.length);
    expect(html).toContain(', continued');
    expect(html).toContain(`Page 1 of ${m.pages.length}`);
  });

  it('says what it is, escapes what the user typed, and never calls anything better or worse', () => {
    const s = fixture();
    s.customTypes = { ...(s.customTypes || {}), symptoms: { 'custom-x': { label: 'Ache <b>&', icon: 'alert', fields: [] } } };
    s.days[END].symptoms.push({ id: 'cx', type: 'custom-x', time: '09:00' });
    const html = renderSymptomReportHtml(build(s));
    expect(html).toContain('Symptom Report');
    expect(html).toContain('Ache &lt;b&gt;&amp;');
    expect(html).toContain('shows timing only');
    expect(html).not.toMatch(/\b(better|worse|improv)/i);
    expect(html).not.toContain('<script');
  });

  // Writes the fixture's pages for a look in a browser: DUMP_SYM=dir npx jest symptoms.test
  const dump = process.env.DUMP_SYM;
  (dump ? it : it.skip)('dumps the fixture', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    fs.writeFileSync(`${dump}/sym.html`, renderSymptomReportHtml(build(fixture())));
    fs.writeFileSync(`${dump}/sym-long.html`, renderSymptomReportHtml(build(fixture(40))));
  });
});
