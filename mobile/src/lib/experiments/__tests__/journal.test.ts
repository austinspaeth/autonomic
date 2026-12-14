import { contextNote, dayState, symptomCount, activeExperiments, runningCount, resultsOf } from '../journal';
import { evaluateExperiment } from '..';
import { buildFactors } from '../../insights/factors';
import { blankDay as blank, migrate } from '../../migrate';
import type { AppState, DayRecord, Experiment } from '../../types';

const note = (t: string): DayRecord => ({ ...blank(), notes: t });

describe('day state', () => {
  it('a check is on; an engaged unchecked day is off; an untouched day is unknown', () => {
    expect(dayState({ ...blank(), experiments: { x: true } }, 'x')).toBe('on');
    expect(dayState(note('hi'), 'x')).toBe('off');
    expect(dayState(blank(), 'x')).toBeNull();
    expect(dayState(undefined, 'x')).toBeNull();
  });

  it('a check on its own is not engagement (another experiment day stays unknown)', () => {
    expect(dayState({ ...blank(), experiments: { y: true } }, 'x')).toBeNull();
  });

  it('symptom count: 0 only on an engaged day', () => {
    expect(symptomCount(blank())).toBeNull();
    expect(symptomCount(note('ok'))).toBe(0);
    expect(symptomCount({ ...blank(), symptoms: [{ id: '1', type: 'nausea', time: '', note: '' }] })).toBe(1);
  });
});

describe('contextNote', () => {
  const med = (type: string) => ({ id: type, type, time: '', note: '' });
  const keys = Array.from({ length: 12 }, (_, i) => `2026-01-${String(i + 1).padStart(2, '0')}`);
  const labelOf = (kind: string, type: string) => (type === 'ibu' ? 'Ibuprofen' : type === 'water' ? 'Water pill' : null);

  it('names another item that sat on most exposure days and rarely otherwise', () => {
    const days: Record<string, DayRecord> = {};
    const states = keys.map((_, i) => (i % 2 ? 'on' : 'off') as 'on' | 'off');
    keys.forEach((k, i) => { days[k] = { ...blank(), meds: i % 2 && i < 10 ? [med('ibu')] : [] }; });
    expect(contextNote(days, keys, states, labelOf)).toEqual({ label: 'Ibuprofen', count: 5, total: 6, med: true });
  });

  it('ignores something logged every day', () => {
    const days: Record<string, DayRecord> = {};
    const states = keys.map((_, i) => (i % 2 ? 'on' : 'off') as 'on' | 'off');
    keys.forEach((k) => { days[k] = { ...blank(), meds: [med('water')] }; });
    expect(contextNote(days, keys, states, labelOf)).toBeUndefined();
  });
});

describe('readers', () => {
  const e = (id: string, status: Experiment['status'], startDk = '2026-01-01'): Experiment => ({ id, name: id, startDk, status });
  it('running count and active list', () => {
    const map = { a: e('a', 'running', '2026-01-02'), b: e('b', 'concluded', '2026-01-01'), c: e('c', 'ended') };
    expect(runningCount(map)).toBe(1);
    expect(activeExperiments(map).map((x) => x.id)).toEqual(['b', 'a']);
  });
  it('results of every run', () => {
    expect(resultsOf(e('a', 'running'))).toEqual([]);
  });
});

describe('evaluateExperiment', () => {
  it('counts progress up to today and concludes nothing on a young run', () => {
    const days: Record<string, DayRecord> = {
      '2026-01-01': { ...note('x'), experiments: { a: true } },
      '2026-01-02': note('y'),
    };
    const r = evaluateExperiment(days, { id: 'a', name: 'Pizza', startDk: '2026-01-01', status: 'running' }, '2026-01-03', {}, () => null);
    expect(r.result).toBeNull();
    expect(r.progress).toEqual({ exposed: 1, without: 1, unknown: 1, days: 3 });
  });
});

describe('kept out of the Insights sweep', () => {
  it('no factor is generated from experiment checks', () => {
    const days: Record<string, DayRecord> = {};
    for (let i = 1; i <= 28; i++) {
      const k = `2026-01-${String(i).padStart(2, '0')}`;
      days[k] = { ...note('n'), experiments: i % 2 ? { exp1: true } : {} };
    }
    const state = { ...migrate({}), days } as AppState;
    const without = { ...state, days: Object.fromEntries(Object.entries(days).map(([k, d]) => [k, { ...d, experiments: undefined }])) } as AppState;
    const ids = (s: AppState) => buildFactors(s, Object.keys(days), { minDays: 1 }).map((d) => d.id).sort();
    expect(ids(state)).toEqual(ids(without));
  });
});

describe('journalExperiments: which rows a Journal day lists', () => {
  const { journalExperiments } = jest.requireActual('../journal');
  const mk = (o: Partial<Experiment>): Experiment => ({ id: 'a', name: 'x', startDk: '2026-12-05', status: 'running', ...o } as Experiment);
  const ids = (exps: Record<string, Experiment>, dk: string) => journalExperiments(exps, dk).map((e: Experiment) => e.id);

  it('never on a day before it was added', () => {
    const exps = { a: mk({}) };
    expect(ids(exps, '2026-12-04')).toEqual([]);
    expect(ids(exps, '2026-12-05')).toEqual(['a']);
    expect(ids(exps, '2026-12-09')).toEqual(['a']);
  });

  it('a finished one stays until its result is opened, then only up to that day', () => {
    const done = mk({ status: 'concluded', result: {} as Experiment['result'] });
    expect(ids({ a: done }, '2026-12-20')).toEqual(['a']);
    const seen = { ...done, resultSeenDk: '2026-12-12' };
    expect(ids({ a: seen }, '2026-12-12')).toEqual(['a']);
    expect(ids({ a: seen }, '2026-12-10')).toEqual(['a']);
    expect(ids({ a: seen }, '2026-12-13')).toEqual([]);
  });

  it('an ended one never shows', () => {
    expect(ids({ a: mk({ status: 'ended', endDk: '2026-12-08' }) }, '2026-12-07')).toEqual([]);
  });
});
