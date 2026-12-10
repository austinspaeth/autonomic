/**
 * Salt intake: logged in milligrams of salt in BOTH unit systems, goal on the
 * clean-day protocol (off by default), a trend row that is never a correlation
 * outcome, and two Insights factors that are.
 */
import { blankDay, defaultState, migrate } from '../migrate';
import { DEFAULT_PROTOCOL, protocolCriteria, resolveProtocol, saltGoalMg } from '../scoring/day';
import { fmtSalt, saltNum } from '../units';
import { TREND_METRICS, INSIGHT_OUTCOMES, WATCH_PRIORITY } from '../trends/metrics';
import { CORRELATION_OUTCOMES } from '../insights/correlate';
import { buildFactors } from '../insights/factors';
import { buildDailyCsv, hasAnyData } from '../export/csv';
import { isEngagedDay } from '../engaged';
import { logCode } from '../ping';
import { profileCtx } from '../scoring';
import type { AppState, DayRecord } from '../types';

const withSalt = (mg: number): DayRecord => {
  const d = blankDay();
  d.food.salt = mg;
  return d;
};

describe('salt formatting', () => {
  it('groups thousands and names milligrams', () => {
    expect(saltNum(500)).toBe('500');
    expect(saltNum(12500)).toBe('12,500');
    expect(fmtSalt(3000)).toBe('3,000 mg');
  });
});

describe('salt goal and protocol', () => {
  it('is off by default, so nobody\'s streak changes', () => {
    expect(DEFAULT_PROTOCOL.salt.enabled).toBe(false);
    const crit = protocolCriteria({ '2026-12-01': withSalt(0) }, '2026-12-01', DEFAULT_PROTOCOL);
    expect(crit.some((c) => c.key === 'salt')).toBe(false);
  });

  it('fills a protocol saved before salt existed', () => {
    const old = { ...DEFAULT_PROTOCOL } as Partial<typeof DEFAULT_PROTOCOL>;
    delete old.salt;
    expect(resolveProtocol(old).salt).toEqual(DEFAULT_PROTOCOL.salt);
    expect(saltGoalMg(old)).toBe(DEFAULT_PROTOCOL.salt.mg);
  });

  it('becomes a criterion when turned on, passing at the goal', () => {
    const p = { ...DEFAULT_PROTOCOL, salt: { enabled: true, mg: 3000 } };
    const days = { a: withSalt(2500), b: withSalt(3000) };
    expect(protocolCriteria(days, 'a', p).find((c) => c.key === 'salt')).toMatchObject({ pass: false, label: 'Salt (3,000 mg)' });
    expect(protocolCriteria(days, 'b', p).find((c) => c.key === 'salt')?.pass).toBe(true);
  });

  it('reads an unresolved stored protocol with no salt as not required', () => {
    const old = { ...DEFAULT_PROTOCOL } as typeof DEFAULT_PROTOCOL;
    delete (old as Partial<typeof DEFAULT_PROTOCOL>).salt;
    expect(() => protocolCriteria({ a: withSalt(0) }, 'a', old)).not.toThrow();
  });
});

describe('salt in the journal', () => {
  const stateWith = (day: unknown, protocol?: unknown): unknown => ({
    ...defaultState(),
    settings: { ...defaultState().settings, ...(protocol ? { protocol } : null) },
    days: { '2026-12-01': day },
  });

  it('survives migrate, and a zero leaves no key', () => {
    const kept = migrate(stateWith({ ...blankDay(), food: { water: 1, triggers: {}, meals: [], salt: 1500 } }));
    expect(kept.days['2026-12-01'].food.salt).toBe(1500);
    const none = migrate(stateWith({ ...blankDay(), food: { water: 1, triggers: {}, meals: [], salt: 0 } }));
    expect('salt' in none.days['2026-12-01'].food).toBe(false);
  });

  it('drops only a malformed salt section from a stored protocol', () => {
    const bad = { ...DEFAULT_PROTOCOL, water: { enabled: true, liters: 2 }, salt: { enabled: 'yes', mg: -1 } };
    const s = migrate(stateWith(blankDay(), bad));
    expect(s.settings.protocol?.water.liters).toBe(2);
    expect(s.settings.protocol && 'salt' in s.settings.protocol).toBe(false);
  });

  it('counts as a logged, engaged day with data', () => {
    expect(isEngagedDay(withSalt(500))).toBe(true);
    expect(hasAnyData(withSalt(500))).toBe(true);
    expect(isEngagedDay(withSalt(0))).toBe(false);
  });

  it('is pinged as N', () => {
    expect(logCode('salt')).toBe('N');
  });
});

describe('salt in trends and insights', () => {
  it('is a trend row, on Trend Watch, never a correlation outcome', () => {
    expect(INSIGHT_OUTCOMES).toContain('saltIntake');
    expect(WATCH_PRIORITY).toContain('saltIntake');
    expect(CORRELATION_OUTCOMES).not.toContain('saltIntake');
    const def = TREND_METRICS.saltIntake;
    expect(def.unit).toBe('mg');
    // An unlogged day is unknown, never zero salt.
    expect(def.value(withSalt(0), 'x', {}, {})).toBeNull();
    expect(def.value(withSalt(2000), 'x', {}, {})).toBe(2000);
    expect(def.phrase(1000)).toBe('up 1,000 mg');
  });

  it('generates salt factors that may not be tested against salt itself', () => {
    const days: Record<string, DayRecord> = {};
    for (let i = 1; i <= 20; i++) days[`2026-11-${String(i).padStart(2, '0')}`] = withSalt(i % 2 ? 1500 : 6000);
    const state = { ...defaultState(), days } as AppState;
    const defs = buildFactors(state, Object.keys(days).sort());
    const mg = defs.find((f) => f.id === 'salt:mg');
    const goal = defs.find((f) => f.id === 'salt:goal');
    expect(mg).toBeDefined();
    expect(goal).toBeDefined();
    expect(mg!.blocks).toContain('salt');
    const ctx = { ...profileCtx(state.profile), protocol: resolveProtocol(null) };
    expect(goal!.value(withSalt(6000), 'x', days, ctx)).toBe(1);
    expect(goal!.value(withSalt(1500), 'x', days, ctx)).toBe(0);
    expect(goal!.value(withSalt(0), 'x', days, ctx)).toBeNull();
  });
});

describe('salt in the spreadsheet export', () => {
  it('is a mg column in both unit systems', () => {
    const state = { ...defaultState(), days: { '2026-12-01': withSalt(2500) } } as AppState;
    for (const units of ['imperial', 'metric'] as const) {
      const csv = buildDailyCsv(state, profileCtx(state.profile), '2026-12-01', '2026-12-01', units);
      expect(csv).toContain('Salt (mg)');
      expect(csv).toContain('2500');
    }
  });
});
