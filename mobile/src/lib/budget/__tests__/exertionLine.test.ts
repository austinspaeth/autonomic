/** The exertion line: derived from resting heart rate, unless the person set
 *  their own in Settings → Profile. */
import { exertionLine, LINE_ABOVE_RESTING } from '../baseline';
import { profileCtx } from '../../scoring';
import { addDays } from '../../dates';
import { validExertionBpm } from '../../exertion';
import type { DaysMap } from '../../scoring/day';

const DK = '2026-12-01';
const days: DaysMap = {};
for (let i = 0; i < 10; i++) {
  days[addDays(DK, -i)] = { readings: [{ id: `r${i}`, type: 'restingHr', time: '07:00', note: '', hr: 60 }] } as unknown as DaysMap[string];
}

describe('exertionLine', () => {
  it('sits LINE_ABOVE_RESTING over the median resting rate by default', () => {
    expect(exertionLine(days, DK, profileCtx({}), addDays)).toBe(60 + LINE_ABOVE_RESTING);
  });

  it('uses a hand-set line instead, even with no history at all', () => {
    expect(exertionLine(days, DK, profileCtx({ exertionBpm: 102 }), addDays)).toBe(102);
    expect(exertionLine({}, DK, profileCtx({ exertionBpm: 102 }), addDays)).toBe(102);
  });

  it('ignores a hand-set number that cannot be a line', () => {
    expect(exertionLine(days, DK, profileCtx({ exertionBpm: 20 }), addDays)).toBe(60 + LINE_ABOVE_RESTING);
  });
});

describe('validExertionBpm', () => {
  it('takes whole bpm from 60 to 220, typed or stored', () => {
    expect(validExertionBpm('95')).toBe(95);
    expect(validExertionBpm(220)).toBe(220);
    expect(validExertionBpm('59')).toBeUndefined();
    expect(validExertionBpm('221')).toBeUndefined();
    expect(validExertionBpm('')).toBeUndefined();
    expect(validExertionBpm(95.5)).toBeUndefined();
  });
});
