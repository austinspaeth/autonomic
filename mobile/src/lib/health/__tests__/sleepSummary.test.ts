/**
 * Sleep summarization tests. Fixtures model the HealthKit realities the
 * module exists for: overlapping iPhone + Watch samples for the same night
 * (union, not sum) and naps inside the evening→afternoon query window
 * (main session, not earliest→latest).
 */
import { groupNights, isAppleWatchSleep, nightKeyOf, nightWindow, summarizeHcSessions, summarizeNight, summarizeSleep, type HcSleepSession, SleepSample } from '../sleepSummary';

// HKCategoryValueSleepAnalysis values.
const IN_BED = 0;
const ASLEEP = 1;
const AWAKE = 2;
const CORE = 3;
const DEEP = 4;
const REM = 5;

/** Sample on a fixed night: "23:30" = night of Jan 10, "07:00" = Jan 11. */
const at = (hhmm: string): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(2026, 0, h >= 18 ? 10 : 11, h, m, 0);
};
const s = (value: number, start: string, end: string): SleepSample =>
  ({ value, startDate: at(start), endDate: at(end) });

describe('summarizeSleep', () => {
  it('returns null when there are no asleep samples', () => {
    expect(summarizeSleep([])).toBeNull();
    expect(summarizeSleep([s(IN_BED, '23:00', '07:00')])).toBeNull();
  });

  it('summarizes a single plain asleep block', () => {
    const out = summarizeSleep([s(ASLEEP, '23:30', '07:00')])!;
    expect(out.bed).toEqual(at('23:30'));
    expect(out.wake).toEqual(at('07:00'));
    expect(out.minutesAsleep).toBe(450);
    expect(out.stages).toBeNull();
    expect(out.interrupted).toBe(false);
  });

  it('does not double-count overlapping iPhone + Watch samples', () => {
    const out = summarizeSleep([
      // Watch: staged night, 23:00–07:00 with a 06:00–06:30 awake hole.
      s(CORE, '23:00', '02:00'),
      s(DEEP, '02:00', '03:00'),
      s(REM, '03:00', '06:00'),
      s(AWAKE, '06:00', '06:30'),
      s(CORE, '06:30', '07:00'),
      // iPhone: the same night as one unstaged block.
      s(ASLEEP, '23:05', '07:00'),
    ])!;
    expect(out.bed).toEqual(at('23:00'));
    expect(out.wake).toEqual(at('07:00'));
    // Union of asleep time is the full 8 h — not 8 h (watch) + ~8 h (phone).
    expect(out.minutesAsleep).toBe(480);
    expect(out.stages).toEqual({ core: 210, deep: 60, rem: 180, awake: 30 });
  });

  it('ignores an evening nap when picking bed time', () => {
    const out = summarizeSleep([
      s(ASLEEP, '19:00', '19:40'),   // evening nap
      s(ASLEEP, '23:15', '06:45'),   // the night
    ])!;
    expect(out.bed).toEqual(at('23:15'));
    expect(out.wake).toEqual(at('06:45'));
    expect(out.minutesAsleep).toBe(450);
  });

  it('ignores a morning nap when picking wake time', () => {
    const out = summarizeSleep([
      s(ASLEEP, '23:00', '06:00'),   // the night
      s(ASLEEP, '10:00', '11:00'),   // post-wake nap
    ])!;
    expect(out.bed).toEqual(at('23:00'));
    expect(out.wake).toEqual(at('06:00'));
    expect(out.minutesAsleep).toBe(420);
  });

  it('keeps a normally interrupted night as one session', () => {
    const out = summarizeSleep([
      s(ASLEEP, '23:00', '03:00'),
      s(AWAKE, '03:00', '03:20'),
      s(ASLEEP, '03:20', '05:00'),
      s(AWAKE, '05:00', '05:10'),
      s(ASLEEP, '05:10', '07:00'),
    ])!;
    expect(out.bed).toEqual(at('23:00'));
    expect(out.wake).toEqual(at('07:00'));
    expect(out.minutesAsleep).toBe(450);   // 480 minus 30 awake
    expect(out.interrupted).toBe(true);    // 30 min awake > 10-min threshold
  });

  it('does not flag brief awakenings totaling 10 minutes or less', () => {
    const out = summarizeSleep([
      s(ASLEEP, '23:00', '02:00'),
      s(AWAKE, '02:00', '02:04'),
      s(ASLEEP, '02:04', '05:00'),
      s(AWAKE, '05:00', '05:06'),
      s(ASLEEP, '05:06', '07:00'),
    ])!;
    expect(out.interrupted).toBe(false);   // 10 min awake is not > 10
  });

  it('does not double-count one awakening reported by two sources', () => {
    const out = summarizeSleep([
      s(ASLEEP, '23:00', '03:00'),
      s(AWAKE, '03:00', '03:08'),    // watch
      s(AWAKE, '03:02', '03:09'),    // phone, same waking
      s(ASLEEP, '03:09', '07:00'),
    ])!;
    // Union is 9 awake minutes (a raw sum would be 15 and cross the threshold).
    expect(out.interrupted).toBe(false);
    expect(out.stages).toBeNull();
  });

  it('keeps a night joined across a long waking the source recorded', () => {
    // A user's 6h39m night: asleep from 1:45, a 2h20m Awake block, then asleep
    // to 11:20. Splitting at the waking filed only the second half.
    const out = summarizeSleep([
      s(CORE, '01:45', '03:35'),
      s(AWAKE, '03:35', '05:55'),
      s(CORE, '05:55', '11:20'),
    ])!;
    expect(out.bed).toEqual(at('01:45'));
    expect(out.wake).toEqual(at('11:20'));
    expect(out.minutesAsleep).toBe(110 + 325);
    expect(out.stages).toEqual({ core: 435, deep: 0, rem: 0, awake: 140 });
    expect(out.interrupted).toBe(true);
  });

  it('still splits at a long stretch nothing recorded', () => {
    const out = summarizeSleep([
      s(CORE, '01:45', '03:35'),
      s(AWAKE, '03:35', '04:00'),    // a short waking, then the watch came off
      s(CORE, '06:00', '11:20'),
    ])!;
    expect(out.bed).toEqual(at('06:00'));
    expect(out.minutesAsleep).toBe(320);
  });

  it('excludes a nap from stage minutes', () => {
    const out = summarizeSleep([
      s(CORE, '19:00', '19:30'),     // staged evening nap
      s(CORE, '23:00', '05:00'),
      s(REM, '05:00', '07:00'),
    ])!;
    expect(out.bed).toEqual(at('23:00'));
    expect(out.stages).toEqual({ core: 360, deep: 0, rem: 120, awake: 0 });
    expect(out.minutesAsleep).toBe(480);
  });
});

describe('groupNights', () => {
  /** Sample on an explicit calendar day (the fixed-night helper can't span months). */
  const on = (day: number, hhmm: string): Date => {
    const [h, m] = hhmm.split(':').map(Number);
    return new Date(2026, 0, day, h, m, 0);
  };
  const sd = (value: number, [d1, t1]: [number, string], [d2, t2]: [number, string]): SleepSample =>
    ({ value, startDate: on(d1, t1), endDate: on(d2, t2) });

  it('files a night under the day it ends on', () => {
    const out = groupNights([
      sd(ASLEEP, [10, '23:00'], [11, '07:00']),
      sd(ASLEEP, [11, '22:30'], [12, '06:30']),
    ]);
    expect(out.map((n) => n.dayKey)).toEqual(['2026-01-11', '2026-01-12']);
    expect(out[0].rows).toHaveLength(1);
  });

  it('keeps an evening block with the night it leads into', () => {
    // A pre-midnight block ends on the 10th but belongs to the 11th's night.
    const out = groupNights([
      sd(ASLEEP, [10, '22:00'], [10, '23:30']),
      sd(ASLEEP, [10, '23:30'], [11, '06:00']),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].dayKey).toBe('2026-01-11');
    expect(summarizeSleep(out[0].rows)!.minutesAsleep).toBe(480);
  });

  it('drops an afternoon nap no night window would have caught', () => {
    expect(groupNights([sd(ASLEEP, [10, '14:30'], [10, '15:30'])])).toEqual([]);
  });

  it('returns nights oldest first across a month boundary', () => {
    const out = groupNights([
      sd(ASLEEP, [11, '23:00'], [12, '07:00']),
      sd(ASLEEP, [9, '23:00'], [10, '07:00']),
      sd(ASLEEP, [10, '23:00'], [11, '07:00']),
    ]);
    expect(out.map((n) => n.dayKey)).toEqual(['2026-01-10', '2026-01-11', '2026-01-12']);
  });
});

describe('summarizeNight (several apps writing one night)', () => {
  const WATCH = 'com.apple.health.ABC';
  const PHONE = 'com.apple.health.XYZ';
  const BEVEL = 'com.bevel.app';
  const w = (value: number, a: string, b: string): SleepSample => ({ ...s(value, a, b), source: WATCH, watch: true });
  const app = (value: number, a: string, b: string, source = BEVEL): SleepSample => ({ ...s(value, a, b), source });

  it('takes the watch night and never lets another app stretch it', () => {
    // A user report, 22 Nov: the watch saw 05:42-09:48, a second source had
    // the evening before. Unioned, that filed 11:42pm-9:48am, "10h 6m".
    const out = summarizeNight([
      w(CORE, '05:42', '07:00'), w(DEEP, '07:00', '07:30'), w(REM, '07:30', '09:48'),
      app(ASLEEP, '23:42', '01:30', PHONE), app(ASLEEP, '01:30', '05:42', PHONE),
      app(CORE, '05:40', '09:45'),
    ])!;
    expect(out.bed).toEqual(at('05:42'));
    expect(out.wake).toEqual(at('09:48'));
    expect(out.minutesAsleep).toBe(246);
  });

  it('prefers the watch even when another app saw more', () => {
    const out = summarizeNight([
      w(CORE, '23:00', '06:00'),
      app(CORE, '22:00', '08:00'),
    ])!;
    expect(out.bed).toEqual(at('23:00'));
  });

  it('without a watch, prefers a staged app over an unstaged one, then the most sleep', () => {
    const staged = summarizeNight([app(CORE, '00:00', '06:00'), app(ASLEEP, '22:00', '08:00', 'com.other')])!;
    expect(staged.bed).toEqual(at('00:00'));
    const most = summarizeNight([app(CORE, '00:00', '06:00'), app(DEEP, '23:00', '07:00', 'com.ring')])!;
    expect(most.bed).toEqual(at('23:00'));
  });

  it('clips every sample to the window it is given', () => {
    // `at` files 17:00 on the morning side, so this sample is built by hand.
    const early: SleepSample = { value: ASLEEP, startDate: new Date(2026, 0, 10, 17, 0), endDate: at('07:00'), source: BEVEL };
    const out = summarizeNight([early], { from: at('18:00'), to: at('13:59') })!;
    expect(out.bed).toEqual(at('18:00'));
    expect(out.minutesAsleep).toBe(780);
  });

  it('behaves exactly like summarizeSleep when nothing names a source', () => {
    const rows = [s(ASLEEP, '23:00', '03:00'), s(ASLEEP, '02:00', '07:00')];
    expect(summarizeNight(rows)).toEqual(summarizeSleep(rows));
  });
});

describe('the year backfill (groupNights + summarizeNight)', () => {
  const on = (m: number, day: number, hhmm: string): Date => {
    const [h, mi] = hhmm.split(':').map(Number);
    return new Date(2026, m, day, h, mi, 0);
  };

  it('never takes bedtime from a sample that began before the night window', () => {
    // A user report, 23 Nov: filed 5:42am -> 5:22am, "23h 40m", because one
    // sample began at 05:42 the morning BEFORE and was bucketed by its end.
    const rows: SleepSample[] = [
      { value: ASLEEP, startDate: on(10, 22, '05:42'), endDate: on(10, 23, '05:22'), source: 'com.bevel.app' },
      { value: CORE, startDate: on(10, 22, '22:56'), endDate: on(10, 23, '05:22'), source: 'com.apple.health.A', watch: true },
      { value: AWAKE, startDate: on(10, 23, '05:22'), endDate: on(10, 23, '07:22'), source: 'com.apple.health.A', watch: true },
      { value: CORE, startDate: on(10, 23, '07:22'), endDate: on(10, 23, '08:30'), source: 'com.apple.health.A', watch: true },
    ];
    const [night] = groupNights(rows);
    expect(night.dayKey).toBe('2026-11-23');
    expect(night.rows.every((r) => r.startDate >= nightWindow('2026-11-23').from)).toBe(true);
    const out = summarizeNight(night.rows)!;
    expect(out.bed).toEqual(on(10, 22, '22:56'));
    expect(out.wake).toEqual(on(10, 23, '08:30'));
  });
});

describe('isAppleWatchSleep', () => {
  it('reads the product type when there is one', () => {
    expect(isAppleWatchSleep('com.apple.health.X', 'Watch7,1', 1)).toBe(true);
    expect(isAppleWatchSleep('com.apple.health.X', 'iPhone14,2', 3)).toBe(false);
  });
  it('otherwise treats a staged Apple sample as the watch, and nothing else', () => {
    expect(isAppleWatchSleep('com.apple.health.X', undefined, 4)).toBe(true);
    expect(isAppleWatchSleep('com.apple.health.X', undefined, 0)).toBe(false);
    expect(isAppleWatchSleep('com.bevel.app', undefined, 4)).toBe(false);
  });
});

describe('nightKeyOf', () => {
  it('maps by end time, evening forward and morning back', () => {
    expect(nightKeyOf(new Date(2026, 0, 10, 19, 0))).toBe('2026-01-11');
    expect(nightKeyOf(new Date(2026, 0, 11, 6, 0))).toBe('2026-01-11');
    expect(nightKeyOf(new Date(2026, 0, 11, 16, 0))).toBeNull();
  });

  it('rolls an evening end into the next month', () => {
    expect(nightKeyOf(new Date(2026, 0, 31, 23, 30))).toBe('2026-02-01');
  });
});

describe('summarizeHcSessions', () => {
  // Health Connect stage constants.
  const HC_AWAKE = 1; const HC_SLEEPING = 2; const HC_LIGHT = 4; const HC_DEEP = 5; const HC_REM = 6;
  const FITBIT = 'com.google.android.apps.fitness';
  const ms = (hhmm: string) => at(hhmm).getTime();
  const session = (start: string, end: string, stages: [number, string, string][] = [], origin = FITBIT): HcSleepSession => ({
    startMs: ms(start), endMs: ms(end), origin,
    stages: stages.map(([stage, a, b]) => ({ stage, startMs: ms(a), endMs: ms(b) })),
  });

  it('stitches a night Google Health wrote in two pieces', () => {
    // The reported night: 1:27 to 10:40, woken around 6, filed as 1:27 to 5:56.
    const out = summarizeHcSessions([
      session('01:27', '05:56', [[HC_LIGHT, '01:27', '03:00'], [HC_DEEP, '03:00', '05:56']]),
      session('06:20', '10:40', [[HC_REM, '06:20', '08:00'], [HC_LIGHT, '08:00', '10:40']]),
    ])!;
    expect(out.bed).toEqual(at('01:27'));
    expect(out.wake).toEqual(at('10:40'));
    expect(out.minutesAsleep).toBe(269 + 260);
    expect(out.stages).toEqual({ core: 93 + 160, deep: 176, rem: 100, awake: 0 });
  });

  it('stitches across a long waking that is still one night', () => {
    const out = summarizeHcSessions([
      session('00:48', '06:06', [[HC_LIGHT, '00:48', '06:06']]),
      session('08:35', '11:25', [[HC_LIGHT, '08:35', '11:25']]),
    ])!;
    expect(out.bed).toEqual(at('00:48'));
    expect(out.wake).toEqual(at('11:25'));
  });

  it('keeps an evening nap out of the night', () => {
    const out = summarizeHcSessions([
      session('18:30', '19:30'),
      session('23:30', '07:00'),
    ])!;
    expect(out.bed).toEqual(at('23:30'));
    expect(out.minutesAsleep).toBe(450);
  });

  it('never mixes two apps, and takes the one that saw more sleep', () => {
    const out = summarizeHcSessions([
      session('00:48', '11:25', [[HC_LIGHT, '00:48', '06:06'], [HC_AWAKE, '06:06', '08:35'], [HC_DEEP, '08:35', '11:25']]),
      session('07:15', '12:09', [], 'com.other.sleep'),
    ])!;
    expect(out.bed).toEqual(at('00:48'));
    expect(out.wake).toEqual(at('11:25'));
    expect(out.interrupted).toBe(true);
  });

  it('opens the night on the first minute in bed and moves the spans with it', () => {
    const out = summarizeHcSessions([
      session('01:27', '05:56', [[HC_AWAKE, '01:27', '01:40'], [HC_LIGHT, '01:40', '05:56']]),
    ])!;
    expect(out.bed).toEqual(at('01:27'));
    expect(out.spans[0]).toEqual({ s: 13 * 60, d: (5 * 60 + 56 - 100) * 60, v: 'core' });
  });

  it('reads an unstaged session, or one of only SLEEPING, as one asleep block', () => {
    expect(summarizeHcSessions([session('23:00', '07:00')])!.stages).toBeNull();
    const out = summarizeHcSessions([session('23:00', '07:00', [[HC_SLEEPING, '23:00', '07:00']])])!;
    expect(out.minutesAsleep).toBe(480);
    expect(out.stages).toBeNull();
  });

  it('answers null for nothing', () => {
    expect(summarizeHcSessions([])).toBeNull();
  });
});
