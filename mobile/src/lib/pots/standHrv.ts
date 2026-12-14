/**
 * Beat times, quality and HRV for a strap stand test, derived from the raw
 * beat log (`standCapture.ts`). Pure + tested.
 *
 * Three jobs:
 *  1. Give every beat a time. A packet's arrival is the beat's time PLUS the
 *     radio and JS delay, and that delay is never negative, so within one
 *     unbroken stretch the least-delayed packet is the best alignment: beat
 *     times are the running sum of the intervals, shifted by the SMALLEST
 *     (arrival - running sum) seen in the stretch. Intervals keep their exact
 *     spacing and one late packet moves nothing.
 *  2. Find where beats were LOST. After a loss every later packet arrives late
 *     by the missing time and stays late; a stalled phone arrives late once
 *     and recovers. So a seam is a lateness that persists across the next few
 *     packets, never a single spike.
 *  3. Statistics per step and in rolling windows, through the same artifact
 *     correction the HRV readings use. A stand is not a steady state, so there
 *     is no single HRV number for the test: lying and standing are reported
 *     apart and the windows show the change between them.
 */
import { correctArtifacts, timeDomainSegments } from '../hrv';
import type { BeatLog } from './standCapture';

/** Lateness (ms) that must persist for beats to be judged lost. */
export const SEAM_LAG_MS = 1500;
/** How many following packets must stay that late. */
export const SEAM_LOOKAHEAD = 5;
/** Fewest clean beats a span needs before its statistics are reported. */
export const MIN_SPAN_BEATS = 20;
export const HRV_WINDOW_SEC = 60;
export const HRV_STEP_SEC = 30;

export interface TimedBeats {
  /** When each interval ENDED (the beat that closed it), ms since test start. */
  t: number[];
  /** Indices where a new unbroken stretch begins (index 0 is implicit). */
  seams: number[];
  /** Per beat: the artifact correction replaced this interval. */
  flagged: boolean[];
  /** Per beat: the interval after correction, ms. */
  clean: number[];
}

/** Packets as (first beat index, count, arrival). */
function packets(log: BeatLog): { i: number; n: number; arr: number; sum: number }[] {
  const out: { i: number; n: number; arr: number; sum: number }[] = [];
  for (let i = 0; i < log.rr.length; i++) {
    const last = out[out.length - 1];
    if (last && log.arr[i] === last.arr && last.i + last.n === i) { last.n++; last.sum += log.rr[i]; }
    else out.push({ i, n: 1, arr: log.arr[i], sum: log.rr[i] });
  }
  return out;
}

/** Seam indices: the recorded restarts plus every place beats were lost. */
export function findSeams(log: BeatLog): number[] {
  const forced = new Set(log.seams.filter((i) => i > 0 && i < log.rr.length));
  const pk = packets(log);
  const seams = new Set<number>(forced);
  let cum = 0;          // running sum of intervals in the current stretch
  let minLag = Infinity; // smallest (arrival - cum) seen in it
  for (let k = 0; k < pk.length; k++) {
    const p = pk[k];
    if (forced.has(p.i)) { cum = 0; minLag = Infinity; }
    const lag = p.arr - (cum + p.sum);
    if (minLag !== Infinity && lag - minLag > SEAM_LAG_MS) {
      // Late. Lost beats, or one slow delivery? Look at what follows.
      let best = lag, c = cum + p.sum;
      for (let j = k + 1; j < pk.length && j <= k + SEAM_LOOKAHEAD; j++) {
        if (forced.has(pk[j].i)) break;
        c += pk[j].sum;
        best = Math.min(best, pk[j].arr - c);
      }
      if (best - minLag > SEAM_LAG_MS) {
        seams.add(p.i);
        cum = 0; minLag = Infinity;
      }
    }
    cum += p.sum;
    minLag = Math.min(minLag, p.arr - cum);
  }
  return [...seams].sort((a, b) => a - b);
}

/** Beat times, seams and the artifact correction for a whole test. */
export function timeBeats(log: BeatLog): TimedBeats {
  const n = log.rr.length;
  const seams = findSeams(log);
  const bounds = [0, ...seams, n];
  const t: number[] = new Array(n);
  const flagged: boolean[] = new Array(n).fill(false);
  const clean: number[] = new Array(n);
  for (let s = 0; s + 1 < bounds.length; s++) {
    const a = bounds[s], b = bounds[s + 1];
    if (b <= a) continue;
    let cum = 0, offset = Infinity;
    const ends: number[] = [];
    for (let i = a; i < b; i++) {
      cum += log.rr[i];
      ends.push(cum);
      // Only a packet's LAST beat is known to have happened by its arrival.
      if (i + 1 === b || log.arr[i + 1] !== log.arr[i]) offset = Math.min(offset, log.arr[i] - cum);
    }
    for (let i = a; i < b; i++) t[i] = Math.round(ends[i - a] + offset);
    const fixed = correctArtifacts(log.rr.slice(a, b));
    for (let i = a; i < b; i++) {
      flagged[i] = !!fixed.flags[i - a];
      clean[i] = fixed.clean[i - a];
    }
  }
  return { t, seams, flagged, clean };
}

export interface SpanHrv {
  beats: number;
  mean_hr_bpm: number;
  mean_rr_ms: number;
  rmssd_ms: number;
  sdnn_ms: number;
  pnn50_pct: number;
  /** Baevsky stress index over the span. */
  stress_index: number;
  /** Kubios-style z-score composites (`timeDomainSegments`, norms in
   *  `PNS_SNS_NORMS`). 0 is the healthy resting adult reference. */
  sns_index: number;
  pns_index: number;
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const r1 = (x: number) => Math.round(x * 10) / 10;

/** Statistics over the beats that ended in (fromMs, toMs], never joined across
 *  a seam. Null when the span holds too few beats to say anything. */
export function spanHrv(b: TimedBeats, fromMs: number, toMs: number): SpanHrv | null {
  const seamSet = new Set(b.seams);
  const segs: number[][] = [];
  let cur: number[] = [];
  for (let i = 0; i < b.t.length; i++) {
    const inside = b.t[i] > fromMs && b.t[i] <= toMs;
    if (seamSet.has(i) || !inside) { if (cur.length) segs.push(cur); cur = []; }
    if (inside) cur.push(b.clean[i]);
  }
  if (cur.length) segs.push(cur);
  const count = segs.reduce((a, s) => a + s.length, 0);
  if (count < MIN_SPAN_BEATS) return null;
  const td = timeDomainSegments(segs);
  if (!td) return null;
  return {
    beats: count,
    mean_hr_bpm: r1(td.hr),
    mean_rr_ms: r1(td.meanRr),
    rmssd_ms: r1(td.rmssd),
    sdnn_ms: r1(td.sdnn),
    pnn50_pct: r1(td.pnn50),
    stress_index: r1(td.stressIndex),
    sns_index: r2(td.sns),
    pns_index: r2(td.pns),
  };
}

export interface HrvWindow extends SpanHrv { start_ms: number; end_ms: number }

/** Rolling windows across the test. A window with too few beats is omitted. */
export function rollingHrv(b: TimedBeats, endMs: number, windowSec = HRV_WINDOW_SEC, stepSec = HRV_STEP_SEC): HrvWindow[] {
  const out: HrvWindow[] = [];
  const w = windowSec * 1000, step = stepSec * 1000;
  for (let from = 0; from + w <= endMs; from += step) {
    const h = spanHrv(b, from, from + w);
    if (h) out.push({ start_ms: from, end_ms: from + w, ...h });
  }
  return out;
}

export interface BeatQuality {
  beats: number;
  /** Intervals the artifact correction replaced. */
  flagged: number;
  artifactPct: number;
  /** Flagged intervals much LONGER than their neighbours: a beat the strap
   *  most likely missed. */
  longIntervals: number;
  /** Flagged intervals much SHORTER: an extra detection or an ectopic beat. */
  shortIntervals: number;
  /** Places beats were lost (seams), and the time lost at them, seconds. */
  gaps: number;
  gapSec: number;
  /** Share of the test the intervals account for, 0..1. */
  coverage: number;
  confidence: 'high' | 'fair' | 'low';
}

/**
 * How far the beat series can be trusted. `confidence` uses the HRV readings'
 * own ladder: high needs at most 5% corrected, 90% of the test covered and no
 * dropout; fair needs at most 10% and 70%.
 */
export function beatQuality(log: BeatLog, b: TimedBeats, durationMs: number, disconnects = 0): BeatQuality {
  const n = log.rr.length;
  let flagged = 0, long = 0, short = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    sum += log.rr[i];
    if (!b.flagged[i]) continue;
    flagged++;
    if (log.rr[i] > b.clean[i] * 1.5) long++;
    else if (log.rr[i] < b.clean[i] / 1.5) short++;
  }
  let gapMs = 0;
  for (const s of b.seams) gapMs += Math.max(0, b.t[s] - log.rr[s] - b.t[s - 1]);
  const artifactPct = n ? r1((flagged / n) * 100) : 0;
  const coverage = durationMs > 0 ? Math.min(1, sum / durationMs) : 0;
  const confidence: BeatQuality['confidence'] =
    !n ? 'low'
      : artifactPct <= 5 && coverage >= 0.9 && !b.seams.length && !disconnects ? 'high'
        : artifactPct <= 10 && coverage >= 0.7 ? 'fair'
          : 'low';
  return {
    beats: n, flagged, artifactPct, longIntervals: long, shortIntervals: short,
    gaps: b.seams.length, gapSec: r1(gapMs / 1000), coverage: Math.round(coverage * 1000) / 1000, confidence,
  };
}
