/**
 * What the strap stand test KEEPS beyond its 1 Hz heart rate: every RR
 * interval with the moment its packet arrived, and a log of what happened
 * during the test (steps ending, how they ended, the strap dropping out).
 *
 * Pure: no store, no native. The session records raw facts with these helpers
 * and `standHrv.ts` derives beat times and statistics from them afterwards, so
 * a better rule later can be applied to tests already taken.
 *
 * All offsets are MILLISECONDS SINCE THE TEST STARTED. The entry's `startedAt`
 * is the absolute anchor.
 */

/** The protocol the guided test runs. Planned lengths, in seconds. */
export const STAND_PROTOCOL = {
  restSec: 300,
  /** How long the stand prompt waits for a tap before starting on its own. */
  promptSec: 15,
  standSec: 600,
} as const;

export type StandEventKind = 'start' | 'rest_end' | 'stand' | 'end' | 'disconnect' | 'reconnect';

/**
 * One thing that happened, `t` ms after the test started. `how` says the way a
 * step ended:
 *   rest_end: 'completed' (ran its full length) | 'skipped' (ended early by the user)
 *   stand:    'tapped' (user confirmed standing)  | 'auto' (prompt timed out)
 *   end:      'completed'                          | 'early' (finished early by the user)
 */
export interface StandEvent { t: number; kind: StandEventKind; how?: string }

/** The beats as collected. Parallel arrays, one slot per RR interval. */
export interface BeatLog {
  /** RR interval, ms, as the strap sent it (0.1 ms resolution kept). */
  rr: number[];
  /** When the packet carrying that interval ARRIVED, ms since the test
   *  started. Beats that shared a packet share a value. */
  arr: number[];
  /** Indices into `rr` where the stream is known to have restarted (the first
   *  beats after a reconnect). Beats either side were not consecutive. */
  seams: number[];
}

export const emptyBeatLog = (): BeatLog => ({ rr: [], arr: [], seams: [] });

const round1 = (x: number) => Math.round(x * 10) / 10;

/**
 * Append one strap packet's intervals. `restart` marks the first packet after
 * a reconnect, so the join is recorded as a seam rather than read as two
 * consecutive beats. Mutates and returns `log`.
 */
export function addBeats(log: BeatLog, rr: number[], arrivalMs: number, restart = false): BeatLog {
  if (!rr.length) return log;
  if (restart && log.rr.length) log.seams.push(log.rr.length);
  const at = Math.max(0, Math.round(arrivalMs));
  for (const v of rr) {
    if (!(v > 0) || !Number.isFinite(v)) continue;
    log.rr.push(round1(v));
    log.arr.push(at);
  }
  return log;
}
