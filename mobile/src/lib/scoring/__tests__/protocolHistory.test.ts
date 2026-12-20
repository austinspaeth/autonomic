/**
 * Protocol history: a stricter protocol applies from the day it was saved and
 * never re-judges an earlier day, so no protocol edit can shorten a past
 * streak. Loosening applies retroactively. See protocolForDay in ../day.ts.
 */
import {
  DEFAULT_PROTOCOL, applyProtocolChange, dayCleanliness, protocolForDay,
  protocolSource, recordProtocolChange, resolveProtocol, streakInfo, type DaysMap,
} from '../day';
import { addDays, todayKey } from '../../dates';
import { defaultState, migrate } from '../../migrate';
import { buildWidgetPayload } from '../../widgets';
import { buildMilestoneDays } from '../../analysis/milestones';
import type { AppState, DayRecord, Protocol } from '../../types';

const day = (food: Partial<DayRecord['food']> = {}): DayRecord => ({
  sleep: { bed: '', wake: '' },
  readings: [], activities: [], meds: [], symptoms: [],
  food: { water: 0, calories: 0, triggers: {}, meals: [], ...food },
  digestion: { movements: [] },
});

/** Water 1 L and nothing else: easy to satisfy and to reason about. */
const P0: Protocol = {
  triggers: { enabled: false, types: [] },
  hrv: { enabled: false },
  water: { enabled: true, liters: 1 },
  salt: { enabled: false, mg: 2300 },
  meds: { enabled: false, types: [] },
  activities: { enabled: false, types: [] },
  sleep: { enabled: false, hours: 7 },
};
const withSalt = (p: Protocol, mg = 2300): Protocol => ({ ...p, salt: { enabled: true, mg } });

const today = todayKey();
const ago = (n: number) => addDays(today, -n);

/** n clean days (water 2 L, no salt) ending yesterday. */
function cleanPast(n: number): DaysMap {
  const days: DaysMap = {};
  for (let i = 1; i <= n; i++) days[ago(i)] = day({ water: 2 });
  return days;
}

/** A migrated state on protocol P0 (history seeded from today). */
function stateOn(p: Protocol, days: DaysMap): AppState {
  return migrate({ ...defaultState(), settings: { theme: 'system', protocol: p }, days });
}

describe('protocol history', () => {
  it('enabling salt today keeps the streak: today counts, past days unchanged', () => {
    const days = cleanPast(10);
    const s = stateOn(P0, days);
    const before = streakInfo(s.days, today, protocolSource(s.settings));
    expect(before.longest).toBe(10);

    applyProtocolChange(s.settings, withSalt(P0));
    s.days[today] = day({ water: 2, salt: 3000 });
    const after = streakInfo(s.days, today, protocolSource(s.settings));
    expect(after.current).toBe(11);
    expect(after.longest).toBe(11);
    expect(after.today?.criteria.some((c) => c.key === 'salt' && c.pass)).toBe(true);
  });

  it('enabling salt today without enough salt today leaves the past streak standing', () => {
    const s = stateOn(P0, cleanPast(10));
    applyProtocolChange(s.settings, withSalt(P0));
    s.days[today] = day({ water: 2, salt: 500 });
    const info = streakInfo(s.days, today, protocolSource(s.settings));
    // Today is not clean yet, so the streak is the run through yesterday.
    expect(info.current).toBe(10);
    expect(info.longest).toBe(10);
    expect(info.today?.clean).toBe(false);
  });

  it('days after enabling salt without enough salt break the streak from then on', () => {
    const days = cleanPast(15); // ago(15)..ago(1), water only
    const s = stateOn(P0, days);
    s.settings.protocolHistory = [{ from: ago(20), protocol: P0 }, { from: ago(5), protocol: withSalt(P0) }];
    s.settings.protocol = withSalt(P0);
    s.days[today] = day({ water: 2, salt: 3000 });
    const src = protocolSource(s.settings);
    // ago(6) predates the change: clean. ago(5) onward has no salt: not clean.
    expect(dayCleanliness(s.days, ago(6), src)!.clean).toBe(true);
    expect(dayCleanliness(s.days, ago(5), src)!.clean).toBe(false);
    expect(dayCleanliness(s.days, ago(1), src)!.clean).toBe(false);
    const info = streakInfo(s.days, today, src);
    expect(info.current).toBe(1);
    expect(info.longest).toBe(10); // ago(15)..ago(6)
  });

  it('raising the water goal today does not break past days', () => {
    const s = stateOn(P0, cleanPast(10));
    applyProtocolChange(s.settings, { ...P0, water: { enabled: true, liters: 3 } });
    s.days[today] = day({ water: 3 });
    const info = streakInfo(s.days, today, protocolSource(s.settings));
    expect(info.current).toBe(11);
    expect(info.longest).toBe(11);
    // Today is judged by the new goal.
    s.days[today] = day({ water: 2 });
    expect(dayCleanliness(s.days, today, protocolSource(s.settings))!.clean).toBe(false);
  });

  it('loosening applies retroactively', () => {
    // Past days had no HRV reading under a protocol that required one.
    const strict: Protocol = { ...P0, hrv: { enabled: true } };
    const s = stateOn(strict, cleanPast(5));
    expect(streakInfo(s.days, ago(1), protocolSource(s.settings)).longest).toBe(0);
    applyProtocolChange(s.settings, P0);
    expect(streakInfo(s.days, ago(1), protocolSource(s.settings)).longest).toBe(5);
  });

  it('tighten then loosen again never costs the days in between', () => {
    const s = stateOn(P0, cleanPast(10));
    s.settings.protocolHistory = [
      { from: ago(20), protocol: P0 },
      { from: ago(6), protocol: withSalt(P0) },
      { from: ago(2), protocol: P0 },
    ];
    s.settings.protocol = P0;
    expect(streakInfo(s.days, ago(1), protocolSource(s.settings)).current).toBe(10);
  });

  it('before history, salt is never required (it did not exist yet)', () => {
    const h = [{ from: today, protocol: withSalt(P0) }];
    expect(protocolForDay(h, withSalt(P0), ago(3)).salt.enabled).toBe(false);
    expect(protocolForDay(h, withSalt(P0), ago(3)).water.enabled).toBe(true);
  });

  it('migration seeds one entry for a journal with no history', () => {
    const s = stateOn(withSalt(P0), cleanPast(3));
    expect(s.settings.protocolHistory).toEqual([{ from: today, protocol: withSalt(P0) }]);
    // ...and a journal with no protocol at all seeds the default.
    const blank = migrate({ settings: {}, days: {} });
    expect(blank.settings.protocolHistory).toEqual([{ from: today, protocol: DEFAULT_PROTOCOL }]);
    // A seeded journal already judges the past without salt.
    expect(streakInfo(s.days, ago(1), protocolSource(s.settings)).longest).toBe(3);
  });

  it('migration keeps valid entries and drops malformed ones', () => {
    const s = migrate({
      settings: {
        protocol: P0,
        protocolHistory: [
          { from: '2026-01-01', protocol: P0 },
          { from: 'not a date', protocol: P0 },
          { from: '2026-02-01', protocol: { nope: true } },
          'junk',
          { from: '2026-03-01', protocol: withSalt(P0) },
        ],
      },
    });
    expect(s.settings.protocolHistory).toEqual([
      { from: '2026-01-01', protocol: P0 },
      { from: '2026-03-01', protocol: withSalt(P0) },
    ]);
    // A non-array is replaced by the seed.
    const t = migrate({ settings: { protocol: P0, protocolHistory: 'x' } });
    expect(t.settings.protocolHistory).toEqual([{ from: today, protocol: P0 }]);
    // Round trip is stable.
    expect(migrate(JSON.parse(JSON.stringify(s))).settings.protocolHistory).toEqual(s.settings.protocolHistory);
  });

  it('recordProtocolChange: no-op when unchanged, same-day replace except the first entry', () => {
    const d1 = '2026-05-01', d2 = '2026-05-02';
    let h = recordProtocolChange(undefined, P0, P0, d1);
    expect(h).toEqual([{ from: d1, protocol: P0 }]);
    h = recordProtocolChange(h, P0, withSalt(P0), d1); // first entry kept
    expect(h.map((x) => x.from)).toEqual([d1, d1]);
    h = recordProtocolChange(h, withSalt(P0), withSalt(P0, 3000), d1); // replaces the second
    expect(h).toEqual([{ from: d1, protocol: P0 }, { from: d1, protocol: withSalt(P0, 3000) }]);
    expect(recordProtocolChange(h, withSalt(P0, 3000), withSalt(P0, 3000), d2)).toBe(h);
    h = recordProtocolChange(h, withSalt(P0, 3000), P0, d2);
    expect(h.length).toBe(3);
  });

  it('swapping one requirement for another never fails a day the old code passed', () => {
    const hrvOnly: Protocol = { ...P0, water: { enabled: false, liters: 1 }, hrv: { enabled: true } };
    const days: DaysMap = { [ago(5)]: day({ water: 2 }) };
    const src = { current: P0, history: [{ from: ago(10), protocol: hrvOnly }, { from: ago(2), protocol: P0 }] };
    // Under the current (water-only) protocol it passes, so it still does.
    expect(dayCleanliness(days, ago(5), P0)!.clean).toBe(true);
    expect(dayCleanliness(days, ago(5), src)!.clean).toBe(true);
  });

  it('disjoint trigger selections: a day passing either one stays clean', () => {
    const caf = resolveProtocol({ ...P0, water: { enabled: false, liters: 1 }, triggers: { enabled: true, types: ['caffeine'] } });
    const piz = resolveProtocol({ ...P0, water: { enabled: false, liters: 1 }, triggers: { enabled: true, types: ['pizza'] } });
    const days: DaysMap = { [ago(5)]: day({ triggers: { pizza: 1 } }) };
    const src = { current: piz, history: [{ from: ago(10), protocol: caf }, { from: ago(2), protocol: piz }] };
    expect(dayCleanliness(days, ago(5), src)!.clean).toBe(true); // passes caffeine rule in effect then
  });

  it('milestones judge past days by their own protocol', () => {
    const s = stateOn(P0, cleanPast(3));
    applyProtocolChange(s.settings, withSalt(P0));
    const md = buildMilestoneDays(s.days, { protocol: protocolSource(s.settings) });
    expect(md.map[ago(1)].clean).toBe(true);
  });

  it('the widget and today checklist still show the salt requirement', () => {
    const s = stateOn(P0, cleanPast(3));
    applyProtocolChange(s.settings, withSalt(P0));
    s.days[today] = day({ water: 2 });
    const w = buildWidgetPayload(s, today);
    expect(w.protocol.find((x) => x.key === 'salt')).toMatchObject({ done: false });
    const info = streakInfo(s.days, today, protocolSource(s.settings));
    expect(info.today?.criteria.map((c) => c.key)).toContain('salt');
  });
});
