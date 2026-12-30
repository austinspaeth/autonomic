import { isHrv, kindUndecided, withKind } from '../hrvKind';
import type { Entry } from '../types';

const r = (o: Record<string, unknown>): Entry => ({ id: 'a', type: 'hrv', time: '08:00', note: '', ...o } as Entry);

describe('hrvKind', () => {
  it('lets every HRV reading be switched, whatever took it', () => {
    for (const source of ['polar', 'camera', 'watch', 'garmin', 'health', undefined]) {
      expect(isHrv(r({ source }))).toBe(true);
      expect(isHrv(r({ source, type: 'breathHrv' }))).toBe(true);
    }
    expect(isHrv(r({ type: 'bp' }))).toBe(false);
  });

  it('only asks about a wrist reading', () => {
    expect(kindUndecided(r({ source: 'polar' }))).toBe(false);
    expect(kindUndecided(r({ source: 'watch', kindOpen: true }))).toBe(true);
  });

  it('keeps a hand-entered heart rate both ways', () => {
    const t = withKind(r({ avgHr: '61', rmssd: '40' }), 'training');
    expect(t).toMatchObject({ type: 'breathHrv', hr: '61', rmssd: '40', kindOpen: false });
    expect(withKind(r({ type: 'breathHrv', hr: '58' }), 'baseline')).toMatchObject({ type: 'hrv', avgHr: '58' });
  });

  it('carries a corrected heart rate over the stale one', () => {
    expect(withKind(r({ avgHr: '70', hr: '61' }), 'training').hr).toBe('70');
  });

  it('changes nothing but the stamp when the kind is the same', () => {
    expect(withKind(r({ avgHr: '61', hr: '60' }), 'baseline')).toMatchObject({ type: 'hrv', avgHr: '61', hr: '60' });
  });
});
