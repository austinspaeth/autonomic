/** A logged activity and the watch's record of it are ONE charge. */
import { ACTIVITY_TYPES } from '../../registry';
import { buildBurn, hrMinutesAbove, minutesByHour } from '../burn';
import { blankDay } from '../../migrate';
import type { DayLoad, Entry, TypeDef } from '../../types';

const LINE = 100;
const TYPES: Record<string, TypeDef> = {
  ...ACTIVITY_TYPES,
  'custom-cooking': { label: 'Cooking', icon: 'activity', fields: [], userDefined: true, load: 'moderate' } as TypeDef,
};
/** A sample a minute, 8:00 to 20:00, at 75 bpm outside the given stretches. */
const series = (hot: [number, number, number][]) => Array.from({ length: 721 }, (_, i) => {
  const m = 480 + i;
  const h = hot.find(([from, to]) => m >= from && m <= to);
  return { t: m * 60, bpm: h ? h[2] : 75 };
});
const dayWith = (hot: [number, number, number][], activities: Partial<Entry>[], extra: Partial<DayLoad> = {}) => {
  const above = hrMinutesAbove(series(hot), LINE)!;
  const d = blankDay();
  d.activities = activities.map((a, i) => ({ id: `a${i}`, note: '', ...a } as Entry));
  d.load = {
    hrAboveMin: above.aboveMin, hrBands: above.bands, hrAboveSlots: above.slots,
    hrCoverageMin: above.coverageMin, lineBpm: LINE, ...extra,
  } as DayLoad;
  return d;
};
const burn = (d: ReturnType<typeof dayWith>) => buildBurn({ day: d, types: TYPES, lineBpm: LINE });
const at = (d: ReturnType<typeof dayWith>, source: string) => burn(d).rows.find((r) => r.source === source);

const COOKED: [number, number, number][] = [[720, 760, 106]]; // 12:00 to 12:40
const cooking = { type: 'custom-cooking', time: '12:00', duration: '40', minHr: '80', maxHr: '110' };

describe('a logged activity over heart rate the watch already counted', () => {
  it('stores when the minutes fell, summing to the total', () => {
    const r = hrMinutesAbove(series([[725, 760, 106], [900, 910, 130]]), LINE)!;
    const total = r.slots.flatMap((s) => s.slice(1)).reduce((x, y) => x + y, 0);
    expect(Math.abs(total - r.aboveMin)).toBeLessThan(1);
    expect(r.slots.every((s) => (s[0] >= 72 && s[0] <= 76) || (s[0] >= 89 && s[0] <= 91))).toBe(true);
  });

  it('is charged once with only a min and max heart rate entered', () => {
    const before = burn(dayWith(COOKED, [])).effortMin;
    const after = burn(dayWith(COOKED, [cooking])).effortMin;
    expect(before).toBeGreaterThan(40);
    expect(after).toBeGreaterThanOrEqual(before - 0.5);
    expect(after).toBeLessThan(before + 3); // was before + 40
  });

  it('is charged once for its time upright, from steps or a watch', () => {
    const spans = [{ startMin: 720, endMin: 760, kind: 'walk' as const }];
    expect(at(dayWith([], [cooking], { walkingMin: 40, uprightSpans: spans }), 'upright')).toBeUndefined();
    const stand = minutesByHour(spans)!;
    expect(at(dayWith([], [cooking], { standMin: 40, uprightByHour: { walk: null, still: null, stand } }), 'upright')).toBeUndefined();
  });

  it('leaves heart rate from another part of the day alone', () => {
    const d = dayWith([[900, 940, 106]], [cooking]);
    expect(at(d, 'hr')!.effortMin).toBeCloseTo(at(dayWith([[900, 940, 106]], []), 'hr')!.effortMin, 5);
  });

  it('never makes a hard stretch cheaper for having been written down', () => {
    const hot: [number, number, number][] = [[720, 780, 135]];
    const up = { walkingMin: 60, uprightSpans: [{ startMin: 720, endMin: 780, kind: 'walk' as const }] };
    const before = burn(dayWith(hot, [], up)).effortMin;
    for (const type of ['walk', 'errands', 'shower', 'custom-cooking']) {
      const after = burn(dayWith(hot, [{ type, time: '12:00', duration: '60', maxHr: '140' }], up)).effortMin;
      expect(after).toBeGreaterThanOrEqual(before - 1);
      expect(after).toBeLessThan(before + 3);
    }
  });

  it('lets two entries over the same time claim it once', () => {
    const hot: [number, number, number][] = [[720, 760, 106], [900, 940, 106]];
    const hr = at(dayWith(hot, [cooking, { ...cooking, type: 'errands' }]), 'hr')!;
    expect(hr.effortMin).toBeGreaterThan(40); // the afternoon is still charged
  });

  it('keeps the average-heart-rate rule as it was, and claims nothing without a time or slots', () => {
    expect(at(dayWith(COOKED, [{ ...cooking, avgHr: '106' }]), 'hr')).toBeUndefined();
    const full = at(dayWith(COOKED, []), 'hr')!.effortMin;
    expect(at(dayWith(COOKED, [{ ...cooking, time: '' }]), 'hr')!.effortMin).toBeCloseTo(full, 5);
    expect(at(dayWith(COOKED, [cooking], { hrAboveSlots: undefined }), 'hr')!.effortMin).toBeCloseTo(full, 5);
  });

  it('keeps every row equal to the parts its drill-in lists', () => {
    const up = { walkingMin: 90, uprightSpans: [{ startMin: 720, endMin: 760, kind: 'walk' as const }, { startMin: 800, endMin: 850, kind: 'walk' as const }] };
    const b = burn(dayWith([[720, 760, 130], [900, 940, 112]], [{ ...cooking, duration: '30' }], up));
    b.rows.filter((r) => r.parts).forEach((r) => {
      expect(Math.abs(r.parts!.reduce((s, p) => s + p.effortMin, 0) - r.effortMin)).toBeLessThan(1.5);
    });
  });
});
