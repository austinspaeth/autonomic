/**
 * Phone-camera PPG manager (react-native-vision-camera). Fingertip over the
 * rear camera + torch; frames arrive as per-frame channel means (pushed by
 * {@link PpgCameraView}'s frame-processor worklet), beats are detected in JS
 * (`detect.ts`), and the manager streams the same `{ hr, rr[] }` sample shape
 * as the BLE strap so `Session.tsx` treats every source uniformly.
 *
 * The camera is the lowest-quality HRV source: frame-rate timing (even with
 * sub-frame refinement) and finger movement can't match a chest strap's R-peak
 * clock. `onSignal` reports finger placement so the UI can hold "Start" until
 * a steady pulse is locked.
 *
 * Guarded so the module can be imported on a device without the native module
 * present (Expo Go / simulator / web) without crashing — createPpg() returns a
 * stub that reports unavailable.
 */
import { assessPulse, chooseBlueWeight, detectBeats, fingerPresent, pulseGate, type PulseQuality } from './detect';
import { ppgTrace } from './diagnostics';
import {
  EXPOSURE_SETTLE_MS, PPG_SIGNAL_TAG, STREAM_REPORT_MIN_MS, decideExposure, initialExposure, streamSignature,
  type ExposureRange, type ExposureState,
} from './exposure';
import { cameraPermissionStatus, loadPpgModules, requestCameraPermission } from './modules';
import { createPermissionGate } from './permission';
import { platformInfo } from '../diagnostics/env';
import { logError } from '../diagnostics/errorLog';
import { reportEvent } from '../../store/errorReport';
import { mean } from '../hrv';

export interface PpgSignal { locked: boolean; quality: PulseQuality }

/**
 * A sample carries beats plus, on the first sample after tracking resumed, a
 * `gap` marker. Downstream that marker becomes a segment boundary: the interval
 * either side of it is not a beat-to-beat interval, and metrics must not treat
 * it as one. BLE never sets it (its link either delivers beats or doesn't).
 */
export interface PpgSample { hr: number; rr: number[]; gap?: boolean }

export interface PpgManagerApi {
  available: boolean;
  requestPermissions(): Promise<boolean>; // camera permission
  // Streams the same shape as BLE: hr (bpm) + rr intervals (ms).
  // signalState reports finger-placement quality for the pre-start lock.
  start(
    onSample: (s: PpgSample) => void,
    onSignal: (s: PpgSignal) => void,
  ): Promise<void>;
  // Swap the sample/signal consumers of an already-running stream without
  // resetting detection state — the session card takes over the stream the
  // camera-setup card locked, keeping the pulse lock and RR buffer intact.
  retarget(
    onSample: (s: PpgSample) => void,
    onSignal: (s: PpgSignal) => void,
  ): void;
  stop(): Promise<void>;
}

/* ---------- shared signal state (manager ⇄ camera view bridge) ---------- */

const BUFFER_MS = 12000; // trailing brightness kept for detection
const SIGNAL_WINDOW_MS = 5000; // pulse-quality / lock assessment window
const ANALYZE_EVERY_MS = 250; // detection cadence (frames arrive at 30–60 Hz)
const FINGER_FLIP_FRAMES = 4; // debounce finger on/off across frames
export const WEAK_GRACE_MS = 2000; // a dip in the pulse grade shorter than this is not a gap

let onSampleCb: ((s: PpgSample) => void) | null = null;
let onSignalCb: ((s: PpgSignal) => void) | null = null;
let running = false;
const runListeners = new Set<(running: boolean) => void>();

let tBuf: number[] = [];
let vBuf: number[] = [];
// Raw red and blue behind vBuf, which is red + blueWeight x blue (see chooseBlueWeight).
let rBuf: number[] = [];
let bBuf: number[] = [];
let blueWeight = 0;
let mixChosenAt = 0;
const MIX_EVERY_MS = 2000;
const MIX_MIN_MS = 8000;
let fingerOn = false;

let fingerStreak = 0;
let lastEmittedPeak = 0;
let lastAnalyzedAt = 0;
let lastSignalKey = '';
let recentRr: number[] = [];
// Set whenever tracking lapses (finger off, or the trailing window stops
// reading as a pulse). The next emitted sample carries it as `gap` so the
// consumer can start a new segment, then it clears.
let pendingGap = false;
/** When the pulse grade last left 'good', and the beats held since — see `pulseGate`. */
let weakSince: number | null = null;
let heldRr: number[] = [];
// Frame timestamps arrive in whatever unit the platform uses (ns/µs/ms/s);
// the scale is inferred from the first inter-frame delta.
let tScale: number | null = null;
let prevRawT: number | null = null;
// Last unreadable-frame message already written to the error log this session,
// so a rung's whole allowance of refused frames is one line rather than three.
let lastFrameFault = '';

/* ---------- exposure (see exposure.ts for the why) ---------- */

/** What the mounted camera can do, registered by the view once a session has
 *  started. Null on iOS and wherever the device offers neither control. */
export interface ExposureDriver {
  range: ExposureRange | null;
  canLock: boolean;
  setBias(index: number): Promise<void>;
  lock(): Promise<void>;
  unlock(): Promise<void>;
}
let driver: ExposureDriver | null = null;
let exposure: ExposureState = initialExposure(null, false);
/** The compensation the last reading settled on. A phone that clipped at 0
 *  will clip at 0 again, so the next reading starts where this one ended. */
let learnedBias = 0;
/** Camera-clock ms until which frames are settling after an exposure action. */
let settleUntil = 0;
let fingerOnAt = 0;
const EXPOSURE_EVERY_MS = 500;
const EXPOSURE_MIN_FRAMES = 10;
const COVERED_MIN_MS = 1500;
let lvSince = 0;
let lvN = 0, lvR = 0, lvG = 0, lvB = 0, lvClip = 0, lvClipN = 0;

/* ---------- what the stream looked like, for the report at stop ---------- */
let streamStartedAt = 0;
let everCovered = false;
let coveredMs = 0, goodMs = 0;
let lastAnalyzeT = 0;
let covN = 0, covR = 0, covClip = 0, covClipN = 0;

function resetLevels() { lvSince = 0; lvN = 0; lvR = 0; lvG = 0; lvB = 0; lvClip = 0; lvClipN = 0; }

/** Throw away the detector's history: what is in it straddles a step in
 *  brightness, and the detector would read the step as beats. */
function dropBuffers() {
  tBuf = []; vBuf = []; rBuf = []; bBuf = [];
  recentRr = []; heldRr = []; weakSince = null; pendingGap = true;
}

function applyExposure(t: number, next: ExposureState, action: NonNullable<ReturnType<typeof decideExposure>['action']>) {
  const d = driver;
  if (!d) return;
  exposure = next;
  settleUntil = t + EXPOSURE_SETTLE_MS;
  dropBuffers();
  resetLevels();
  ppgTrace.level({ exposure: next.index, exposureLocked: next.locked });
  if (action.kind === 'bias') {
    learnedBias = action.index;
    ppgTrace.note('exposure', `compensation ${action.index}`);
    d.setBias(action.index).catch((e) => {
      // Refused: stop searching. Whatever the camera is doing, it is what it
      // did before this file existed.
      exposure = { ...exposure, done: true };
      ppgTrace.note('exposure-refused', String((e as Error)?.message ?? e).split('\n')[0]);
    });
  } else if (action.kind === 'lock') {
    ppgTrace.note('exposure', 'locked');
    d.lock().catch((e) => {
      exposure = { ...exposure, locked: false, lockable: false };
      ppgTrace.level({ exposureLocked: false });
      ppgTrace.note('lock-refused', String((e as Error)?.message ?? e).split('\n')[0]);
    });
  } else {
    ppgTrace.note('exposure', 'unlocked');
    d.unlock().catch(() => {});
  }
}

/** Judge the levels gathered since the last decision, and act on them. */
function driveExposure(t: number, searching: boolean) {
  if (t < settleUntil) { resetLevels(); return; }
  if (!lvSince) { lvSince = t; return; }
  if (t - lvSince < EXPOSURE_EVERY_MS || lvN < EXPOSURE_MIN_FRAMES) return;
  const red = lvR / lvN, green = lvG / lvN, blue = lvB / lvN;
  const clip = lvClipN ? lvClip / lvClipN : -1;
  resetLevels();
  ppgTrace.level({ red: Math.round(red), green: Math.round(green), blue: Math.round(blue), clip: clip < 0 ? null : Math.round(clip * 100) });
  if (!driver) return;
  const covered = fingerOn && t - fingerOnAt >= COVERED_MIN_MS;
  const { state, action } = decideExposure(exposure, driver.range, {
    red, clip,
    redDominant: red > 25 && red > 1.4 * green && red > 1.4 * blue,
    covered,
    uncovered: !fingerOn,
    searching: covered && searching,
  });
  if (action) applyExposure(t, state, action);
  else exposure = state;
}

function resetSignalState() {
  tBuf = [];
  vBuf = [];
  rBuf = [];
  bBuf = [];
  blueWeight = 0;
  mixChosenAt = 0;
  fingerOn = false;
  fingerStreak = 0;
  lastEmittedPeak = 0;
  lastAnalyzedAt = 0;
  lastSignalKey = '';
  recentRr = [];
  pendingGap = false;
  weakSince = null;
  heldRr = [];
  tScale = null;
  prevRawT = null;
  lastFrameFault = '';
  exposure = initialExposure(driver?.range ?? null, !!driver?.canLock, learnedBias);
  settleUntil = 0;
  fingerOnAt = 0;
  resetLevels();
  streamStartedAt = 0;
  everCovered = false;
  coveredMs = 0; goodMs = 0; lastAnalyzeT = 0;
  covN = 0; covR = 0; covClip = 0; covClipN = 0;
}

/** One row per camera stream, by phone model — see `streamSignature`. */
function reportStream() {
  const t = ppgTrace.snapshot();
  if (!streamStartedAt || Date.now() - streamStartedAt < STREAM_REPORT_MIN_MS) return;
  try {
    const model = platformInfo().model;
    reportEvent(PPG_SIGNAL_TAG, streamSignature({
      model: model == null ? null : String(model),
      frames: t.frames,
      everCovered,
      coveredMs, goodMs,
      red: covN ? covR / covN : null,
      clip: covClipN ? covClip / covClipN : -1,
      index: exposure.index,
      locked: exposure.locked,
      lockable: exposure.lockable,
      fps: t.fps,
    }));
  } catch { /* reporting must never be a failure */ }
}

function emitSignal(s: PpgSignal) {
  const key = `${s.locked}:${s.quality}`;
  if (key === lastSignalKey) return;
  lastSignalKey = key;
  ppgTrace.set({ quality: s.quality, locked: s.locked }, 'signal', key);
  if (s.locked) ppgTrace.mark('pulse-locked');
  onSignalCb?.(s);
}

/** Returns ms, or null while the scale is still being established. */
function normalizeT(rawT: number): number | null {
  if (tScale == null) {
    if (prevRawT == null) { prevRawT = rawT; return null; }
    const dt = Math.abs(rawT - prevRawT);
    prevRawT = rawT;
    // Pick the scale that lands a plausible inter-frame delta (4–200 ms).
    for (const scale of [1, 1e-3, 1e-6, 1e3]) {
      if (dt * scale >= 4 && dt * scale <= 200) { tScale = scale; break; }
    }
    if (tScale != null) ppgTrace.set({ tScale }, 'timestamp-scale', `x${tScale} (raw delta ${Math.round(dt)})`);
    if (tScale == null) return null; // duplicate/garbage timestamp — wait
  }
  return rawT * tScale;
}

function analyze(now: number) {
  if (now - lastAnalyzedAt < ANALYZE_EVERY_MS) return;
  lastAnalyzedAt = now;

  const dt = lastAnalyzeT ? Math.min(1000, Math.max(0, now - lastAnalyzeT)) : 0;
  lastAnalyzeT = now;

  if (!fingerOn) {
    pendingGap = true;
    weakSince = null;
    heldRr = [];
    emitSignal({ locked: false, quality: 'none' });
    driveExposure(now, false);
    return;
  }

  const from = now - SIGNAL_WINDOW_MS;
  let lo = 0;
  while (lo < tBuf.length && tBuf[lo] < from) lo++;
  const quality = assessPulse(tBuf.slice(lo), vBuf.slice(lo));
  const g = pulseGate(quality, weakSince, now, WEAK_GRACE_MS);
  weakSince = g.weakSince;
  const inGrace = g.gate === 'grace';
  coveredMs += dt;
  if (g.gate !== 'gap') goodMs += dt;
  driveExposure(now, g.gate === 'gap');
  // An action was just taken: the buffers are gone and the frames to come are
  // the camera settling.
  if (now < settleUntil) return;
  // A dip still inside its grace keeps the lock, so "Pulse lost" means lost.
  emitSignal({ locked: quality === 'good' || inGrace, quality: inGrace ? 'good' : quality });

  // Beat emission over the full buffer: peaks newer than the last emitted one
  // become RR intervals (their spacing to the preceding detected peak).
  const { peakTimes } = detectBeats(tBuf, vBuf);
  const fresh: number[] = [];
  for (let i = 1; i < peakTimes.length; i++) {
    // Small tolerance so re-detection jitter on an already-emitted peak
    // doesn't double-count it.
    if (peakTimes[i] <= lastEmittedPeak + 150) continue;
    const interval = peakTimes[i] - peakTimes[i - 1];
    if (interval >= 300 && interval <= 1430) fresh.push(interval);
    lastEmittedPeak = peakTimes[i];
  }

  // Quality gate. `assessPulse` already grades the trailing window; until now
  // that grade only drove the UI indicator while every detected peak was
  // emitted regardless. Peaks found in a window that doesn't read as a steady
  // pulse are motion and reacquisition noise, and letting them into the RR
  // array was the largest single source of inflated SDNN on camera readings.
  // `lastEmittedPeak` has already advanced past them, so recovering the lock
  // resumes cleanly instead of retroactively flushing the junk.
  if (quality !== 'good') {
    if (inGrace) { heldRr.push(...fresh); return; }
    pendingGap = true;
    recentRr = [];
    heldRr = [];
    return;
  }
  if (heldRr.length) { fresh.unshift(...heldRr); heldRr = []; }

  if (fresh.length && onSampleCb) {
    recentRr = [...recentRr, ...fresh].slice(-5);
    const hr = Math.round(60000 / mean(recentRr));
    onSampleCb({ hr, rr: fresh, gap: pendingGap || undefined });
    pendingGap = false;
  }
}

/**
 * Internal bridge for {@link PpgCameraView} — not part of the public API.
 * The view pushes per-frame channel means here and mirrors `running` into the
 * camera's active/torch state.
 */
export const ppgBridge = {
  isRunning: () => running,
  subscribe(fn: (running: boolean) => void): () => void {
    runListeners.add(fn);
    return () => { runListeners.delete(fn); };
  },
  /** `clip` is the share of sampled pixels whose red is clipped, or -1 when the
   *  frame format gave no per-pixel red to count. */
  pushFrame(rawT: number, red: number, green: number, blue: number, clip = -1) {
    if (!running) return;
    ppgTrace.countFrame();
    const t = normalizeT(rawT);
    if (t == null) return;
    lvN++; lvR += red; lvG += green; lvB += blue;
    if (clip >= 0) { lvClip += clip; lvClipN++; }

    // Debounced finger presence: a few consecutive agreeing frames flip state,
    // so a single blurry frame doesn't drop the lock.
    const present = fingerPresent(red, green, blue);
    fingerStreak = present === fingerOn ? 0 : fingerStreak + 1;
    if (fingerStreak >= FINGER_FLIP_FRAMES) {
      fingerOn = present;
      fingerStreak = 0;
      ppgTrace.set({ fingerOn }, 'finger', fingerOn ? 'covered' : 'uncovered');
      if (fingerOn) { ppgTrace.mark('finger-detected'); fingerOnAt = t; everCovered = true; }
      if (!fingerOn) { tBuf = []; vBuf = []; rBuf = []; bBuf = []; recentRr = []; pendingGap = true; weakSince = null; heldRr = []; }
    }
    if (!fingerOn) { analyze(t); return; }
    covN++; covR += red;
    if (clip >= 0) { covClip += clip; covClipN++; }
    // Settling after an exposure action: judged, but not fed to the detector.
    if (t < settleUntil) { analyze(t); return; }

    tBuf.push(t);
    rBuf.push(red);
    bBuf.push(blue);
    vBuf.push(red + blueWeight * blue);
    let trim = 0;
    while (trim < tBuf.length && tBuf[trim] < t - BUFFER_MS) trim++;
    if (trim > 0) { tBuf = tBuf.slice(trim); vBuf = vBuf.slice(trim); rBuf = rBuf.slice(trim); bBuf = bBuf.slice(trim); }
    if (t - mixChosenAt >= MIX_EVERY_MS && tBuf.length && t - tBuf[0] >= MIX_MIN_MS) {
      mixChosenAt = t;
      const k = chooseBlueWeight(tBuf, rBuf, bBuf);
      if (k !== blueWeight) {
        blueWeight = k;
        vBuf = rBuf.map((r, i) => r + k * bBuf[i]);
        ppgTrace.note('blue-weight', String(k));
      }
    }
    analyze(t);
  },
  /**
   * A frame reached the worklet and could not be read at all — the other half
   * of `pushFrame`, and deliberately not silent.
   *
   * This used to be an uncaught throw out of `frame.toArrayBuffer()` that
   * VisionCamera rethrew on the JS thread, which on Android is a process kill;
   * it was the app's most common crash. Catching it is the fix, but a fix that
   * only silenced it would leave a phone that can NEVER take a camera reading
   * looking exactly like one that simply never tried — the app degrades
   * invisibly here, which is the case `logError` exists for.
   */
  /**
   * The view's camera session has started (or gone): what it can do about
   * exposure. Called on every session start, so the camera is put back to a
   * known state — unlocked, at the compensation the reading expects — whatever
   * the last reading left behind.
   */
  setExposureDriver(d: ExposureDriver | null) {
    driver = d;
    if (!d) return;
    exposure = initialExposure(d.range, d.canLock, learnedBias);
    ppgTrace.level({
      exposure: exposure.index,
      exposureRange: d.range ? `${d.range.min}..${d.range.max}` : 'none',
      exposureLocked: false,
    });
    d.unlock().catch(() => {});
    if (exposure.index !== 0) d.setBias(exposure.index).catch(() => { exposure = { ...exposure, done: true }; });
  },
  noteFrameFault(why: string) {
    ppgTrace.countFrameFault(why);
    if (why === lastFrameFault) return;
    lastFrameFault = why;
    logError('ppg.frame', new Error(why));
  },
};

/* ---------- public manager ---------- */

const stub: PpgManagerApi = {
  available: false,
  async requestPermissions() { return false; },
  async start() { throw new Error('The camera is not available in this build.'); },
  retarget() { /* no-op */ },
  async stop() { /* no-op */ },
};

export function createPpg(): PpgManagerApi {
  if (!loadPpgModules().vc) return stub;

  // Self-gating: never prompt for a permission we already hold, and never let
  // two callers prompt at once — Android drops the second request and leaves
  // both promises unsettled. See permission.ts for the full story.
  const ensurePermission = createPermissionGate({
    status: cameraPermissionStatus,
    request: requestCameraPermission,
    onResult: (status, prompted) => {
      ppgTrace.set({ permissionRequested: status }, 'permission-request', prompted ? status : `${status} (already held, not prompted)`);
      if (status === 'granted') ppgTrace.mark('permission-granted');
    },
  });

  return {
    available: true,
    requestPermissions: ensurePermission,
    async start(onSample, onSignal) {
      resetSignalState();
      ppgTrace.set({ stopped: false }, 'start');
      onSampleCb = onSample;
      onSignalCb = onSignal;
      streamStartedAt = Date.now();
      running = true;
      runListeners.forEach((fn) => fn(true));
    },
    retarget(onSample, onSignal) {
      ppgTrace.note('retarget', 'session card took over the stream');
      onSampleCb = onSample;
      onSignalCb = onSignal;
      lastSignalKey = ''; // force a re-emit so the new consumer sees current state
    },
    async stop() {
      ppgTrace.set({ stopped: true }, 'stop');
      reportStream();
      running = false;
      onSampleCb = null;
      onSignalCb = null;
      runListeners.forEach((fn) => fn(false));
      resetSignalState();
    },
  };
}

/** Singleton so the stream survives sheet navigation. */
let singleton: PpgManagerApi | null = null;
export function ppg(): PpgManagerApi {
  if (!singleton) singleton = createPpg();
  return singleton;
}
