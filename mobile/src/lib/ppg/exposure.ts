/**
 * Exposure control for a camera reading — pure, framework-free, unit-tested.
 *
 * WHY THIS EXISTS. Until this file the app never touched the camera's
 * exposure: auto-exposure and auto-white-balance ran free for the whole
 * reading. The fault log (Nov 15 - Dec 1) says what that costs on Android:
 * 24% of camera attempts ended as a filed reading against 43% on iOS, and the
 * Android failures have their own shape — a "lock" followed by a reading that
 * collects no beats at all (`seg0 raw<25`), and about a hundred full-length
 * readings refused for jittery beat timing, which iOS has almost none of. That
 * is a signal problem, not a finger problem, and two things an unattended
 * camera does to a fingertip scene produce exactly it:
 *
 *  1. CLIPPING. Auto-exposure meters brightness (mostly green), and a fingertip
 *     over the torch is pure red, so it reads as a dark scene and the exposure
 *     is driven up until the red channel sits at 255. A clipped pixel cannot
 *     pulse; the beat survives only in whatever is left unclipped.
 *  2. HUNTING. Exposure and white balance keep re-adjusting for the whole
 *     reading, and every adjustment moves the whole frame at once — noise that
 *     averaging more pixels cannot remove (the red/blue anti-correlation
 *     measured on a Galaxy S25 Edge is white balance doing this).
 *
 * So: bring red down out of clipping with exposure compensation, then LOCK
 * exposure and white balance where they are.
 *
 * THE RULE THAT MAKES IT SAFE TO SHIP: nothing here acts while a pulse is being
 * read. Every action needs `searching` — the finger is on and the pulse grade
 * has been out of 'good' for longer than its grace. A phone that already locks
 * a pulse is never touched, and a phone where an action fails or is refused
 * simply carries on as before.
 *
 * Android only for now (the caller's decision, see CameraView): iOS has not
 * been measured and its numbers do not ask for it.
 */

/** A red byte at or above this is treated as clipped. */
export const RED_CLIP_AT = 250;
/** Share of sampled pixels clipped before the frame counts as clipped. */
const CLIP_SHARE_MAX = 0.1;
/** Mean red this high is clipped in effect: the tone curve has already
 *  flattened the top of the range. */
const RED_HIGH = 235;
/** Below this after WE dimmed it, we went too far. */
const RED_LOW = 110;
/** `fingerPresent`'s own floor: darker than this reads as no finger at all. */
const RED_DARK = 70;

/** How long the camera gets to settle after any action before it is judged
 *  again. Frames inside it are not fed to the beat detector either: a step in
 *  brightness is not a heartbeat. */
export const EXPOSURE_SETTLE_MS = 1500;
/** Compensation steps one reading may take. A search, not a servo. */
export const EXPOSURE_MAX_MOVES = 6;
/** Lock / unlock cycles one reading may take. */
export const EXPOSURE_MAX_LOCKS = 3;

export type LevelBand = 'clip' | 'ok' | 'dim' | 'dark';

/** `clip` is the clipped share of sampled pixels, or -1 when unknown. */
export function levelBand(red: number, clip: number): LevelBand {
  if (clip >= CLIP_SHARE_MAX || red >= RED_HIGH) return 'clip';
  if (red < RED_DARK) return 'dark';
  if (red < RED_LOW) return 'dim';
  return 'ok';
}

/** The device's exposure-compensation INDEX range (CameraX units, not EV: the
 *  step size is not exposed, so the search works in fractions of the range). */
export interface ExposureRange { min: number; max: number }

export interface ExposureState {
  /** Compensation index now applied. Never above 0: there is no evidence for
   *  brightening, and a dark scene is already at the sensor's limit. */
  index: number;
  /** Size of the next step, in index units. Halves on a reversal. */
  step: number;
  moves: number;
  lastDir: -1 | 0 | 1;
  /** The compensation search is over (converged, spent, or refused). */
  done: boolean;
  /** Exposure + white balance are locked. */
  locked: boolean;
  /** The device took a lock when asked (false once one is refused). */
  lockable: boolean;
  locks: number;
}

export function initialExposure(range: ExposureRange | null, lockable: boolean, learned = 0): ExposureState {
  const min = range && range.min < 0 ? Math.ceil(range.min) : 0;
  const index = Math.max(min, Math.min(0, Math.round(learned)));
  return {
    index,
    // Half the negative range to start (one stop on a +-2 EV phone); a value
    // carried over from the last reading only needs fine-tuning.
    step: Math.max(1, Math.ceil(-min / (index < 0 ? 4 : 2))),
    moves: 0,
    lastDir: 0,
    done: min >= 0,
    locked: false,
    lockable,
    locks: 0,
  };
}

export interface ExposureLevels {
  /** Mean red and clipped share since the last decision. */
  red: number;
  clip: number;
  /** Red clearly dominates green and blue: a fingertip, however dark. */
  redDominant: boolean;
  /** Finger on the lens, and has been long enough for auto-exposure to react. */
  covered: boolean;
  /** Finger detection says there is no finger. */
  uncovered: boolean;
  /** Covered, and no pulse for longer than the grade's grace. */
  searching: boolean;
}

export type ExposureAction =
  | { kind: 'bias'; index: number }
  | { kind: 'lock' }
  | { kind: 'unlock' };

/**
 * One decision. Returns the SAME state object and a null action when there is
 * nothing to do, which is the common case.
 */
export function decideExposure(
  s: ExposureState,
  range: ExposureRange | null,
  lv: ExposureLevels,
): { state: ExposureState; action: ExposureAction | null } {
  const none = { state: s, action: null };
  const band = levelBand(lv.red, lv.clip);
  // We dimmed it and it is now too dark to read — possibly so dark the finger
  // check has let go, which is why this may run with no finger "detected".
  const overDimmed = s.index < 0 && lv.redDominant && (band === 'dim' || band === 'dark')
    && (lv.searching || lv.uncovered);

  if (s.locked) {
    // A lock taken at the wrong moment (finger half on) freezes a bad exposure.
    const stuck = (lv.searching && (band === 'clip' || band === 'dark')) || overDimmed;
    return stuck ? { state: { ...s, locked: false }, action: { kind: 'unlock' } } : none;
  }

  const min = range && range.min < 0 ? Math.ceil(range.min) : 0;
  const canBias = !s.done && s.moves < EXPOSURE_MAX_MOVES;
  let dir: -1 | 0 | 1 = 0;
  if (canBias && lv.searching && band === 'clip' && s.index > min) dir = -1;
  else if (canBias && overDimmed) dir = 1;

  if (dir) {
    let step = s.step;
    if (s.lastDir && dir !== s.lastDir) {
      // Came back the other way: halve, and stop once there is nothing to halve.
      if (step <= 1) return { state: { ...s, done: true }, action: null };
      step = Math.max(1, Math.floor(step / 2));
    }
    const index = Math.max(min, Math.min(0, s.index + dir * step));
    if (index === s.index) return { state: { ...s, done: true }, action: null };
    const moves = s.moves + 1;
    return {
      state: { ...s, index, step, moves, lastDir: dir, done: moves >= EXPOSURE_MAX_MOVES },
      action: { kind: 'bias', index },
    };
  }

  // Nothing left to correct: freeze it. A level still clipped at the bottom of
  // the range is locked too — clipped and still beats clipped and hunting.
  if (lv.searching && s.lockable && s.locks < EXPOSURE_MAX_LOCKS && band !== 'dark') {
    return { state: { ...s, locked: true, locks: s.locks + 1 }, action: { kind: 'lock' } };
  }
  return none;
}

/* ---------- what one camera stream looked like, for the fault log ---------- */

/** Share of the covered time the pulse graded good. */
function goodBand(goodMs: number, coveredMs: number): string {
  if (!(coveredMs > 0)) return 'good?';
  const share = goodMs / coveredMs;
  if (share < 0.25) return 'good<25';
  if (share < 0.5) return 'good25-50';
  if (share < 0.75) return 'good50-75';
  return 'good75+';
}

/**
 * One line per camera stream, by phone MODEL: `SM-S937U good<25 clip ev-10
 * locked`. The capture funnel (`hrv.*`) says how often a camera reading fails
 * and cannot say on what phone or why; and a pulse that never locks in the
 * setup card starts no reading, so it reached no counter at all. Banded, like
 * every fault message, so one phone model is a handful of rows.
 */
export function streamSignature(o: {
  model: string | null;
  frames: number;
  everCovered: boolean;
  coveredMs: number;
  goodMs: number;
  /** Levels over the covered frames; null when the lens was never covered. */
  red: number | null;
  clip: number;
  index: number;
  locked: boolean;
  lockable: boolean;
  fps: number | null;
}): string {
  const model = (o.model || 'unknown').replace(/\s+/g, '-').slice(0, 20);
  if (!o.frames) return `${model} noframes`;
  if (!o.everCovered || o.red == null) return `${model} nofinger`;
  const lock = o.locked ? 'locked' : o.lockable ? 'free' : 'nolock';
  const fps = o.fps ? ` ${Math.round(o.fps)}fps` : '';
  return `${model} ${goodBand(o.goodMs, o.coveredMs)} ${levelBand(o.red, o.clip)} ev${o.index} ${lock}${fps}`;
}

/** Fault-route tag for {@link streamSignature}. An EVENT, not a failure: both
 *  dashboards list it among their event tags. */
export const PPG_SIGNAL_TAG = 'ppg.signal';
/** A stream shorter than this is somebody backing out, not a measurement. */
export const STREAM_REPORT_MIN_MS = 10000;
