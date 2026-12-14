import { migrate } from '../../migrate';
import { concludeRun } from '../engine';

const result = () => {
  const states = Array.from({ length: 70 }, (_, i) => ((i * 37) % 10 < 4 ? 'on' : 'off') as 'on' | 'off');
  const input = {
    keys: Array.from({ length: 70 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10)),
    states,
    outcomes: {
      rmssd: states.map((_, i) => (i > 0 && states[i - 1] === 'on' ? 22 : 34) + ((i * 7) % 5) - 2),
      sleep: states.map(() => null), score: states.map(() => null), symptoms: states.map(() => null),
    },
  };
  return concludeRun(input, 69).result!;
};

describe('migrate: experiments', () => {
  it('keeps experiments, their frozen results, runs and day checks through a round trip', () => {
    const r = { ...result(), context: { label: 'Ibuprofen', count: 7, total: 11, med: true } };
    const src = {
      experiments: {
        a: { id: 'a', name: '  Pizza  ', startDk: '2026-01-01', status: 'concluded', endDk: '2026-02-20', resultSeenDk: '2026-02-21', result: r, runs: [{ startDk: '2025-11-01', endDk: '2025-12-01', result: r }] },
        b: { id: 'b', name: 'Hot shower', startDk: '2026-02-01', status: 'running' },
      },
      days: { '2026-02-02': { experiments: { a: true, b: true, gone: true, c: 'yes' } } },
    };
    const out = migrate(JSON.parse(JSON.stringify(src)));
    expect(out.experiments?.a.name).toBe('Pizza');
    expect(out.experiments?.a.result).toEqual(r);
    expect(out.experiments?.a.runs?.[0].result).toEqual(r);
    expect(out.experiments?.b.status).toBe('running');
    expect(out.experiments?.a.resultSeenDk).toBe('2026-02-21');
    expect(out.experiments?.b.resultSeenDk).toBeUndefined();
    // A check for an experiment that no longer exists is dropped.
    expect(out.days['2026-02-02'].experiments).toEqual({ a: true, b: true });
    // Idempotent.
    expect(migrate(JSON.parse(JSON.stringify(out)))).toEqual(out);
  });

  it('drops malformed experiments and an unreadable result', () => {
    const out = migrate({
      experiments: {
        'bad id!': { name: 'x', startDk: '2026-01-01' },
        wrongDate: { name: 'x', startDk: 'yesterday' },
        noName: { name: '', startDk: '2026-01-01' },
        bad: { name: 'Coffee', startDk: '2026-01-01', status: 'concluded', result: { verdict: 'huge' } },
      },
      days: {},
    });
    expect(Object.keys(out.experiments || {})).toEqual(['bad']);
    // A concluded experiment that lost its result is collecting again.
    expect(out.experiments?.bad.status).toBe('running');
    expect(out.experiments?.bad.result).toBeUndefined();
  });

  it('a journal with none has no experiments key and no day checks', () => {
    const out = migrate({ days: { '2026-01-01': { experiments: { a: true } } } });
    expect(out.experiments).toBeUndefined();
    expect(out.days['2026-01-01'].experiments).toBeUndefined();
  });
});
