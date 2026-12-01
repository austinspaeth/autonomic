/**
 * Exposure control: the search for an unclipped red, the lock that follows it,
 * and above all the rule that nothing happens while a pulse is being read.
 */
import {
  EXPOSURE_MAX_LOCKS, EXPOSURE_MAX_MOVES, decideExposure, initialExposure, levelBand, streamSignature,
  type ExposureLevels, type ExposureState,
} from '../exposure';

const RANGE = { min: -20, max: 20 };
const lv = (o: Partial<ExposureLevels>): ExposureLevels => ({
  red: 180, clip: 0, redDominant: true, covered: true, uncovered: false, searching: true, ...o,
});
const CLIPPED = lv({ red: 252, clip: 0.8 });

describe('levelBand', () => {
  it('reads clipping from the clipped share or from a mean near the top', () => {
    expect(levelBand(200, 0.3)).toBe('clip');
    expect(levelBand(240, 0)).toBe('clip');
    expect(levelBand(240, -1)).toBe('clip');
  });
  it('bands the rest by mean red', () => {
    expect(levelBand(180, 0.02)).toBe('ok');
    expect(levelBand(90, 0)).toBe('dim');
    expect(levelBand(40, 0)).toBe('dark');
  });
});

describe('decideExposure', () => {
  it('never acts while a pulse is being read', () => {
    const s = initialExposure(RANGE, true);
    for (const levels of [CLIPPED, lv({ red: 180 }), lv({ red: 90 })]) {
      const out = decideExposure(s, RANGE, { ...levels, searching: false });
      expect(out.action).toBeNull();
      expect(out.state).toBe(s);
    }
  });

  it('steps down out of clipping, then locks once the level is usable', () => {
    let s = initialExposure(RANGE, true);
    let out = decideExposure(s, RANGE, CLIPPED);
    expect(out.action).toEqual({ kind: 'bias', index: -10 });
    s = out.state;
    out = decideExposure(s, RANGE, lv({ red: 190, clip: 0.01 }));
    expect(out.action).toEqual({ kind: 'lock' });
    expect(out.state.locked).toBe(true);
    // Locked and fine: nothing more to do.
    expect(decideExposure(out.state, RANGE, lv({ red: 190 })).action).toBeNull();
  });

  it('halves its step when it overshoots, and never goes above zero', () => {
    let s = initialExposure(RANGE, true);
    s = decideExposure(s, RANGE, CLIPPED).state; // -10
    s = decideExposure(s, RANGE, CLIPPED).state; // -20
    expect(s.index).toBe(-20);
    const up = decideExposure(s, RANGE, lv({ red: 80 }));
    expect(up.action).toEqual({ kind: 'bias', index: -15 });
    // Too dark for the finger check to hold on: still comes back up.
    const lost = decideExposure(s, RANGE, lv({ red: 50, covered: false, uncovered: true, searching: false }));
    expect(lost.action).toEqual({ kind: 'bias', index: -15 });
    let t: ExposureState = initialExposure(RANGE, false);
    expect(decideExposure(t, RANGE, lv({ red: 60 })).action).toBeNull(); // dark at 0: nothing to give
    t = { ...t, index: -2, step: 10, lastDir: -1 };
    expect(decideExposure(t, RANGE, lv({ red: 80 })).state.index).toBe(0);
  });

  it('is a bounded search, not a servo', () => {
    let s = initialExposure({ min: -200, max: 200 }, false);
    let moves = 0;
    for (let i = 0; i < 50; i++) {
      // A scene that flips between clipped and dim whatever we do.
      const out = decideExposure(s, { min: -200, max: 200 }, i % 2 ? lv({ red: 80 }) : CLIPPED);
      if (out.action) moves++;
      s = out.state;
    }
    expect(moves).toBeLessThanOrEqual(EXPOSURE_MAX_MOVES);
    expect(s.done).toBe(true);
  });

  it('does nothing on a device with no compensation and no lock', () => {
    const s = initialExposure(null, false);
    expect(decideExposure(s, null, CLIPPED)).toEqual({ state: s, action: null });
  });

  it('locks a clipped scene it cannot dim further rather than leave it hunting', () => {
    const s = initialExposure(null, true);
    expect(decideExposure(s, null, CLIPPED).action).toEqual({ kind: 'lock' });
  });

  it('never locks a dark scene, and unlocks one frozen at a bad level', () => {
    const s = initialExposure(RANGE, true);
    expect(decideExposure(s, RANGE, lv({ red: 40 })).action).toBeNull();
    const locked = { ...s, locked: true, locks: 1 };
    const out = decideExposure(locked, RANGE, CLIPPED);
    expect(out.action).toEqual({ kind: 'unlock' });
    expect(out.state.locked).toBe(false);
    // ...and stops re-locking after its allowance.
    const spent = { ...s, locks: EXPOSURE_MAX_LOCKS, done: true };
    expect(decideExposure(spent, RANGE, lv({ red: 180 })).action).toBeNull();
  });

  it('starts the next reading from what the last one learned', () => {
    const s = initialExposure(RANGE, true, -10);
    expect(s.index).toBe(-10);
    expect(s.step).toBe(5);
    expect(initialExposure(RANGE, true, -99).index).toBe(-20);
    expect(initialExposure(RANGE, true, 7).index).toBe(0);
  });
});

describe('streamSignature', () => {
  const base = { model: 'SM-S937U', frames: 900, everCovered: true, coveredMs: 20000, goodMs: 2000, red: 250, clip: 0.7, index: -10, locked: true, lockable: true, fps: 30 };
  it('names the phone, the pulse share, the level and the exposure', () => {
    expect(streamSignature(base)).toBe('SM-S937U good<25 clip ev-10 locked 30fps');
    expect(streamSignature({ ...base, goodMs: 18000, red: 170, clip: 0, index: 0, locked: false, lockable: false })).toBe('SM-S937U good75+ ok ev0 nolock 30fps');
  });
  it('says so when there was nothing to grade', () => {
    expect(streamSignature({ ...base, frames: 0 })).toBe('SM-S937U noframes');
    expect(streamSignature({ ...base, everCovered: false, red: null })).toBe('SM-S937U nofinger');
    expect(streamSignature({ ...base, model: null, frames: 0 })).toBe('unknown noframes');
  });
  it('carries no digit run the fault redaction would eat', () => {
    expect(streamSignature({ ...base, model: 'moto g play - 2024' })).not.toMatch(/\s\s/);
    expect(streamSignature(base)).not.toMatch(/\d{4}/);
  });
});
