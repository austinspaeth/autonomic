import {
  balance, CAP_RUN_DAYS, concludeRun, counts, evaluateLook, lookSchedule, MAX_LAG, MAX_LOOKS,
  shiftedMarks, statesOf, type RunInput,
} from '../engine';
import type { ExperimentDayState, ExperimentOutcome, ExperimentOutcomeId } from '../../types';

/* ---------- helpers ---------- */

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r: () => number) => {
  const u = Math.max(1e-9, r()), v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

const keys = (n: number) => Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));

/** A run of `n` days. `on(i)` picks exposure days; outcomes come from `f`. */
function run(n: number, on: (i: number) => boolean, f: Partial<Record<ExperimentOutcomeId, (i: number, states: ExperimentDayState[]) => number | null>>, seed = 1): RunInput {
  const r = rng(seed);
  const states: ExperimentDayState[] = Array.from({ length: n }, (_, i) => (on(i) ? 'on' : 'off'));
  const col = (id: ExperimentOutcomeId, base: number, sd: number) =>
    states.map((_, i) => (f[id] ? f[id]!(i, states) : base + sd * gauss(r)));
  return {
    keys: keys(n),
    states,
    outcomes: {
      rmssd: col('rmssd', 30, 6),
      sleep: col('sleep', 420, 40),
      score: col('score', 60, 10),
      symptoms: col('symptoms', 2, 1),
    },
  };
}

const outcome = (id: ExperimentOutcomeId, effect: number, survives: boolean, strength: number, gap = effect * 10): ExperimentOutcome => ({
  id, gap, nWith: 10, nWithout: 10, p: survives ? 0.0001 : 0.5, q: survives ? 0.001 : 0.9, survives, effect, strength,
});

/* ---------- the verdict balance ---------- */

describe('balance', () => {
  const flat = (id: ExperimentOutcomeId) => outcome(id, 0.02, false, 0, 0);

  it('HRV down + sleep flat is NEGATIVE', () => {
    const v = balance([outcome('rmssd', -0.6, true, 1), flat('sleep'), flat('score'), flat('symptoms')]);
    expect(v).toEqual({ verdict: 'negative', mixed: false });
  });

  it('HRV down + sleep up a little is still NEGATIVE', () => {
    const v = balance([outcome('rmssd', -0.6, true, 1), outcome('sleep', 0.25, false, 0.3), flat('score'), flat('symptoms')]);
    expect(v.verdict).toBe('negative');
  });

  it('HRV up + symptoms up by similar weight is NO CLEAR IMPACT (mixed)', () => {
    // RMSSD 3 × 0.5 = 1.5 better; symptoms 2 × 0.7 = 1.4 worse.
    const v = balance([outcome('rmssd', 0.5, true, 1), flat('sleep'), flat('score'), outcome('symptoms', -0.7, true, 1)]);
    expect(v).toEqual({ verdict: 'none', mixed: true });
  });

  it('nothing surviving is NO CLEAR IMPACT, not mixed', () => {
    const v = balance([outcome('rmssd', -0.4, false, 0.4), outcome('sleep', -0.3, false, 0.3), flat('score'), flat('symptoms')]);
    expect(v).toEqual({ verdict: 'none', mixed: false });
  });

  it('a positive needs a survivor on the positive side', () => {
    // Weak non-survivors leaning good cannot outvote nothing into a verdict.
    const v = balance([outcome('rmssd', 0.5, false, 0.5), flat('sleep'), flat('score'), outcome('symptoms', -0.05, true, 0.4)]);
    expect(v.verdict).toBe('none');
  });

  it('HRV up + fewer symptoms is POSITIVE', () => {
    const v = balance([outcome('rmssd', 0.5, true, 1), flat('sleep'), flat('score'), outcome('symptoms', 0.4, true, 0.8)]);
    expect(v.verdict).toBe('positive');
  });
});

/* ---------- days and groups ---------- */

describe('counts', () => {
  it('counts on, off and unknown separately; unknown is never a without-day', () => {
    expect(counts(['on', 'off', null, 'on', null])).toEqual({ exposed: 2, without: 1, unknown: 2, days: 5 });
  });
});

describe('lookSchedule', () => {
  it('looks MAX_LAG days after the 6th/10th/15th/20th exposure and at the day cap', () => {
    const states: ExperimentDayState[] = Array.from({ length: 80 }, (_, i) => (i % 3 === 0 ? 'on' : 'off'));
    const looks = lookSchedule(states, 79);
    // 6th exposure is day 15 → look at 18.
    expect(looks[0]).toEqual({ index: 15 + MAX_LAG, final: false });
    expect(looks.length).toBeLessThanOrEqual(MAX_LOOKS);
    // 20th exposure is day 57 → final look at 60, past the day cap (59),
    // which is final too.
    expect(looks.find((l) => l.index === CAP_RUN_DAYS - 1)?.final).toBe(true);
    expect(looks.find((l) => l.index === 57 + MAX_LAG)?.final).toBe(true);
    expect(looks.find((l) => l.index === CAP_RUN_DAYS - 1)?.final).toBe(true);
  });

  it('never looks past the last complete day', () => {
    const states: ExperimentDayState[] = Array.from({ length: 30 }, (_, i) => (i % 2 ? 'on' : 'off'));
    expect(lookSchedule(states, 12).every((l) => l.index <= 12)).toBe(true);
  });
});

describe('without-days at a lag', () => {
  it('a day after an exposure is not a lag-1 without-day', () => {
    // Exposure every other day, outcome punished the NEXT day. If yesterday's
    // exposure leaked into today's without group, the lag-1 test would compare
    // exposed vs exposed. Here alternating days give no clean lag-1 windows of
    // two off-days, so the lag-1 test is simply not run, never misread.
    const input = run(40, (i) => i % 2 === 0, {
      rmssd: (i, s) => (i > 0 && s[i - 1] === 'on' ? 20 : 35) + ((i * 7) % 5),
    });
    const look = evaluateLook(input, 39);
    expect(look.lag).not.toBe(1);
  });
});

/* ---------- finding a real effect ---------- */

describe('concludeRun', () => {
  it('finds a next-day HRV drop and reports it as NEGATIVE, Next day', () => {
    const input = run(70, (i) => (i * 37) % 10 < 4, {
      rmssd: (i, s) => (i > 0 && s[i - 1] === 'on' ? 22 : 34) + ((i * 7) % 5) - 2,
    }, 3);
    const done = concludeRun(input, 69);
    expect(done.result?.verdict).toBe('negative');
    expect(done.result?.lag).toBe(1);
    const rm = done.result!.outcomes.find((o) => o.id === 'rmssd')!;
    expect(rm.survives).toBe(true);
    expect(rm.gap!).toBeLessThan(0);
  });

  it('finds a same-day sleep gain as POSITIVE', () => {
    const input = run(70, (i) => (i * 13) % 7 < 3, {
      sleep: (i, s) => (s[i] === 'on' ? 480 : 400) + ((i * 11) % 9) * 3,
    }, 5);
    const done = concludeRun(input, 69);
    expect(done.result?.verdict).toBe('positive');
    expect(done.result?.lag).toBe(0);
  });

  it('with nothing going on, concludes NO CLEAR IMPACT only at a final look', () => {
    const input = run(70, (i) => (i * 37) % 10 < 4, {}, 11);
    const early = concludeRun(input, 25);
    expect(early.result).toBeNull();
    const done = concludeRun(input, 69);
    if (done.result) expect(done.result.verdict).toBe('none');
  });

  it('stays collecting below the minimums', () => {
    const input = run(70, (i) => i === 3 || i === 9, {}, 2);
    expect(concludeRun(input, 69).result).toBeNull();
  });

  it('freezes the chart columns it concluded on', () => {
    const input = run(70, (i) => (i * 37) % 10 < 4, {
      rmssd: (i, s) => (i > 0 && s[i - 1] === 'on' ? 22 : 34) + ((i * 7) % 5) - 2,
    }, 3);
    const r = concludeRun(input, 69).result!;
    expect(r.rmssd.length).toBe(r.days);
    expect(statesOf(r.states).length).toBe(r.days);
  });
});

describe('shiftedMarks', () => {
  it('shades the outcome day by the delay and leaves unknown days as gaps', () => {
    expect(shiftedMarks(['on', 'off', null, 'off'], 1)).toEqual([0, 1, null, 0]);
    expect(shiftedMarks(['on', 'off', null, 'off'], 0)).toEqual([1, 0, null, 0]);
  });
});

/* ---------- the noise suite ---------- */

describe('noise', () => {
  it('random journals with a random check column rarely conclude positive or negative', () => {
    const SEEDS = 120;
    let claims = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = rng(seed * 7919);
      const p = 0.2 + 0.4 * r();
      const unknownRate = 0.15 * r();
      const n = 75;
      const input = run(n, () => r() < p, {}, seed);
      // Some days are untouched (unknown), as in a real journal.
      input.states = input.states.map((s) => (r() < unknownRate ? null : s));
      const done = concludeRun(input, n - 1);
      if (done.result && done.result.verdict !== 'none') claims++;
    }
    // ~1 in 30.
    expect(claims).toBeLessThanOrEqual(4);
  });
});
