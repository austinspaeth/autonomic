jest.mock('react-native-mmkv', () => ({ MMKV: class { getString() { return undefined; } set() {} delete() {} getBoolean() { return undefined; } } }), { virtual: true });

/* eslint-disable import/first -- the mock above must be registered first */
import { versionStep } from '../storeMemory';
import { BACKGROUND_SNAPSHOT_STALE_DAYS, snapshotOwed } from '../backupDue';

describe('versionStep', () => {
  it('starts a first launch with no previous version', () => {
    expect(versionStep(null, '2.0.0')).toEqual({ cur: '2.0.0', prev: null, launches: 1 });
    expect(versionStep('junk', '2.0.0')).toEqual({ cur: '2.0.0', prev: null, launches: 1 });
  });
  it('counts launches of the same version and keeps the one before it', () => {
    expect(versionStep({ cur: '2.0.0', prev: '1.40.0', launches: 1 }, '2.0.0')).toEqual({ cur: '2.0.0', prev: '1.40.0', launches: 2 });
  });
  it('marks the first launch after an update', () => {
    expect(versionStep({ cur: '1.40.0', prev: '1.39.0', launches: 212 }, '2.0.0')).toEqual({ cur: '2.0.0', prev: '1.40.0', launches: 1 });
  });
});

describe('snapshotOwed', () => {
  const name = (d: string) => `autonomic-backup-${d}.json`;
  it('daily rule: owed unless today has one', () => {
    expect(snapshotOwed([], '2026-12-01')).toBe(true);
    expect(snapshotOwed([name('2026-11-30')], '2026-12-01')).toBe(true);
    expect(snapshotOwed([name('2026-12-01')], '2026-12-01')).toBe(false);
  });
  it('background rule: only once the newest is days old', () => {
    const n = BACKGROUND_SNAPSHOT_STALE_DAYS;
    expect(snapshotOwed([name('2026-11-30')], '2026-12-01', n)).toBe(false);
    expect(snapshotOwed([name('2026-11-29')], '2026-12-01', n)).toBe(false);
    expect(snapshotOwed([name('2026-11-28')], '2026-12-01', n)).toBe(true);
    expect(snapshotOwed([name('2026-11-04'), name('2026-11-01')], '2026-12-01', n)).toBe(true);
    expect(snapshotOwed([], '2026-12-01', n)).toBe(true);
    expect(snapshotOwed([name('2026-12-01')], '2026-12-01', n)).toBe(false);
  });
  it('ignores files that are not snapshots', () => {
    expect(snapshotOwed(['notes.txt', 'autonomic-backup-2026-12-01.json.tmp'], '2026-12-01', 3)).toBe(true);
  });
});
