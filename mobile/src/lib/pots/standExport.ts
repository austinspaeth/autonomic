/**
 * One strap stand test as a self-contained JSON document for a clinical
 * partner, in THEIR schema: `autonomic.mbl.standtest/1` (the partner's JSON
 * Schema, draft 2020-12). Pure + tested: the entry, its sidecar and the build
 * facts go in, a plain object comes out.
 *
 *  - Every field the schema names is filled exactly as it names it; anything
 *    beyond it (`events`, `blood_pressure`, `series`) is ADDITIONAL, which the
 *    schema allows, and nothing in it renames a schema field.
 *  - Bump `STAND_EXPORT_SCHEMA` only when the partner does.
 *  - Field names say their unit (`_ms`, `_s`, `_bpm`, `_pct`). Instants are ISO
 *    8601 UTC with milliseconds; the series carry both `offset_ms` (since
 *    `started_at`) and `epoch_ms`.
 *  - Unknown is `null`, never 0. The schema REQUIRES the beat-quality numbers,
 *    so a test with no beat log (a strap test from before beats were kept)
 *    cannot be described honestly and `buildStandExport` returns null for it.
 *
 * It carries no profile data (age, sex, weight) and no journal content beyond
 * this one test.
 */
import type { WaveformData } from '../waveforms';
import type { Entry } from '../types';
import { PNS_SNS_NORMS } from '../hrv';
import { STAND_PROTOCOL, type BeatLog, type StandEvent } from './standCapture';
import { beatQuality, HRV_STEP_SEC, HRV_WINDOW_SEC, MIN_SPAN_BEATS, rollingHrv, spanHrv, timeBeats, type TimedBeats } from './standHrv';

export const STAND_EXPORT_SCHEMA = 'autonomic.mbl.standtest/1';

export interface StandExportInput {
  entry: Entry;
  waveform: WaveformData | null;
  appVersion: string;
  platform: string;
  /** Minutes east of UTC on the phone, for reading the times as local ones. */
  utcOffsetMin: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const secs = (ms: number) => Math.round(ms / 100) / 10;
const r1 = (x: number) => Math.round(x * 10) / 10;

/**
 * The schema wants a UUID and journal ids are not one, so the test id is a
 * UUID DERIVED from the entry id (two FNV-1a passes, version nibble 8 for
 * "custom" per RFC 9562). Same test, same id, on every export: a partner can
 * de-duplicate a test sent twice, and nothing random identifies the phone.
 */
export function standTestUuid(id: string): string {
  const fnv = (seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h;
  };
  const hex = [0x811c9dc5, 0x050c5d1f, 0x2b3d4f61, 0x9e3779b9].map((sd) => fnv(sd).toString(16).padStart(8, '0')).join('');
  const v = hex.split('');
  v[12] = '8';
  v[16] = ((parseInt(v[16], 16) & 0x3) | 0x8).toString(16);
  const h = v.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** True when the sidecar holds what the document needs: the beat log. */
export function canExportStandTest(waveform: WaveformData | null): boolean {
  return !!waveform && Array.isArray(waveform.standRr) && waveform.standRr.length > 0
    && Array.isArray(waveform.standEvents) && waveform.standEvents.length > 0;
}

type Outcome = 'completed' | 'skipped' | 'ended_early';

export function buildStandExport(input: StandExportInput): Record<string, unknown> | null {
  const { entry, waveform } = input;
  if (!canExportStandTest(waveform)) return null;
  const w = waveform as WaveformData;
  const startMs = Date.parse(String(entry.startedAt || ''));
  if (!Number.isFinite(startMs)) return null;
  const hr = Array.isArray(w.sampledHr) ? w.sampledHr : [];
  const events = w.standEvents as StandEvent[];
  const at = (kind: string) => events.find((e) => e.kind === kind);
  const lastHrMs = hr.length ? hr[hr.length - 1].t * 1000 : 0;
  const endEv = at('end');
  const endMs = endEv ? endEv.t : lastHrMs;
  const restEv = at('rest_end');
  const standEv = at('stand');
  const abs = (offMs: number) => iso(startMs + offMs);

  const log: BeatLog = { rr: w.standRr as number[], arr: (w.standRrArr as number[]) || [], seams: (w.standSeams as number[]) || [] };
  const beats = timeBeats(log);
  const disconnects = events.filter((e) => e.kind === 'disconnect').length;
  const q = beatQuality(log, beats, endMs, disconnects);
  const endedEarly: Outcome = 'ended_early';
  const endOutcome: Outcome = endEv?.how === 'completed' ? 'completed' : endedEarly;

  // Phases the test reached, in order. One it never reached is absent: the
  // schema needs real start and end times on every phase.
  const phases: Record<string, unknown>[] = [];
  const restEnd = restEv ? restEv.t : endMs;
  phases.push(phase('supine_rest', 0, restEnd,
    restEv ? (restEv.how === 'skipped' ? endedEarly : 'completed') : endedEarly, beats, hr, abs));
  if (restEv) {
    const to = standEv ? standEv.t : endMs;
    phases.push({
      ...phase('stand_transition', restEv.t, to, standEv ? 'completed' : endedEarly, beats, hr, abs),
      // Extra: whether the person confirmed they were up, or the prompt
      // timed out and the standing clock started on its own.
      stand_confirmed_by_user: standEv ? standEv.how === 'tapped' : null,
    });
  }
  if (standEv) phases.push(phase('standing', standEv.t, endMs, endOutcome, beats, hr, abs));

  const completed = restEv?.how === 'completed' && !!standEv && endOutcome === 'completed';
  const windows = rollingHrv(beats, endMs);
  const bp = bloodPressure(entry, standEv ? standEv.t : null);

  return {
    schema: STAND_EXPORT_SCHEMA,
    test_id: standTestUuid(String(entry.id)),
    test_type: 'active_stand_test',
    protocol: {
      supine_planned_s: STAND_PROTOCOL.restSec,
      standing_planned_s: STAND_PROTOCOL.standSec,
      stand_prompt_max_s: STAND_PROTOCOL.promptSec,
    },
    started_at: abs(0),
    ended_at: abs(endMs),
    utc_offset_min: input.utcOffsetMin,
    completed_as_planned: completed,
    source: {
      method: 'bluetooth_chest_strap',
      model: typeof entry.sourceName === 'string' && entry.sourceName ? entry.sourceName : null,
      app: 'Autonomic Journal',
      app_version: input.appVersion,
      platform: input.platform,
    },
    quality: {
      confidence: q.confidence === 'fair' ? 'medium' : q.confidence,
      artifact_pct: q.artifactPct,
      rr_coverage_ratio: q.coverage,
      rr_gaps: q.gaps,
      strap_disconnects: disconnects,
      // The full beat series is kept on the phone AND carried below in `series`.
      rr_available_on_request: true,
      rr_intervals: q.beats,
      rr_intervals_corrected: q.flagged,
      rr_gap_s: q.gapSec,
      baseline_under_2_min: entry.baselineUnstable === true,
    },
    phases,
    summary: {
      baseline_hr_bpm: num(entry.baselineHr),
      standing_peak_hr_bpm: num(entry.peakHr),
      peak_rise_bpm: num(entry.peakDelta),
      sustained_rise_bpm: num(entry.sustainedDelta),
    },
    index_definition: {
      method: 'Kubios-style z-score composites over the phase\'s artifact-corrected RR intervals, never differenced across a gap. 0 is the healthy resting adult reference; each unit is one reference SD.',
      pns_index: 'mean of z(mean RR), z(RMSSD), z(SD1)',
      sns_index: 'mean of z(mean HR), z(Baevsky stress index), -z(RMSSD)',
      reference_mean_sd: {
        mean_rr_ms: PNS_SNS_NORMS.meanRr, rmssd_ms: PNS_SNS_NORMS.rmssd, sd1_ms: PNS_SNS_NORMS.sd1,
        mean_hr_bpm: PNS_SNS_NORMS.hr, stress_index: PNS_SNS_NORMS.si,
      },
      stress_index: 'Baevsky: AMo50 / (2 x Mo x MxDMn), 50 ms bins, Mo and MxDMn in seconds',
      min_beats: MIN_SPAN_BEATS,
      not_proprietary: 'An approximation of the published method, not a reproduction of any device\'s calibration.',
      baseline_hr: 'mean heart rate over the last 120 s of the supine rest (all of it when shorter)',
      sustained_rise: 'mean rise over baseline during the final 60 s of standing',
      stand_transition: 'from the end of the supine rest to the start of standing (the stand prompt, plus any lying blood pressure reading)',
    },
    events: events.map((e) => ({ at: abs(e.t), offset_ms: e.t, event: e.kind, ...(e.how ? { how: e.how } : null) })),
    blood_pressure: bp,
    series: {
      time_base: 'offset_ms is milliseconds since started_at. epoch_ms is Unix time in milliseconds, UTC. Arrays inside one series are index-aligned.',
      hr: {
        description: 'Heart rate as reported by the strap, one sample per second. A second with no fresh sample is absent, never filled.',
        count: hr.length,
        offset_ms: hr.map((s) => s.t * 1000),
        epoch_ms: hr.map((s) => startMs + s.t * 1000),
        bpm: hr.map((s) => s.bpm),
      },
      rr: {
        description: 'Every RR interval the strap sent, uncorrected. The timestamp is the beat that ENDED the interval. corrected is 1 where artifact correction replaced the interval for the HRV figures (the value here is still the raw one). segment_starts lists indices where beats were lost before that interval.',
        count: log.rr.length,
        offset_ms: beats.t,
        epoch_ms: beats.t.map((t) => startMs + t),
        rr_ms: log.rr,
        corrected: beats.flagged.map((f) => (f ? 1 : 0)),
        segment_starts: beats.seams,
      },
      hrv: {
        description: `Rolling ${HRV_WINDOW_SEC} s windows stepped every ${HRV_STEP_SEC} s, on corrected intervals, never across a gap. A window with fewer than ${MIN_SPAN_BEATS} intervals is omitted.`,
        window_s: HRV_WINDOW_SEC,
        step_s: HRV_STEP_SEC,
        count: windows.length,
        start_offset_ms: windows.map((x) => x.start_ms),
        end_offset_ms: windows.map((x) => x.end_ms),
        beats: windows.map((x) => x.beats),
        mean_hr_bpm: windows.map((x) => x.mean_hr_bpm),
        rmssd_ms: windows.map((x) => x.rmssd_ms),
        sdnn_ms: windows.map((x) => x.sdnn_ms),
        pnn50_pct: windows.map((x) => x.pnn50_pct),
        sns_index: windows.map((x) => x.sns_index),
        pns_index: windows.map((x) => x.pns_index),
      },
    },
  };
}

/** One phase over (fromMs, toMs]. HR falls back to the 1 Hz samples when the
 *  beats are too thin to say; HRV and the indices never do. */
function phase(name: string, fromMs: number, toMs: number, outcome: Outcome, beats: TimedBeats,
  hr: { t: number; bpm: number }[], abs: (ms: number) => string): Record<string, unknown> {
  const h = spanHrv(beats, fromMs, toMs);
  const inside = hr.filter((s) => s.t * 1000 > fromMs && s.t * 1000 <= toMs);
  const hrMean = h ? h.mean_hr_bpm : inside.length ? r1(inside.reduce((a, s) => a + s.bpm, 0) / inside.length) : null;
  return {
    name,
    started_at: abs(fromMs),
    ended_at: abs(toMs),
    duration_s: secs(toMs - fromMs),
    outcome,
    rr_beats_used: h ? h.beats : null,
    hr_mean_bpm: hrMean,
    rmssd_ms: h ? h.rmssd_ms : null,
    sns_index: h ? h.sns_index : null,
    pns_index: h ? h.pns_index : null,
    sdnn_ms: h ? h.sdnn_ms : null,
    pnn50_pct: h ? h.pnn50_pct : null,
    stress_index: h ? h.stress_index : null,
  };
}

/** The optional cuff readings, placed by minute of standing. Null when none. */
function bloodPressure(entry: Entry, standMs: number | null): Record<string, unknown>[] | null {
  const out: Record<string, unknown>[] = [];
  const n = (v: unknown) => (v == null || v === '' ? null : num(Number(v)));
  const sys = n(entry.restSys), dia = n(entry.restDia);
  if (sys != null && dia != null) out.push({ position: 'supine', standing_min: null, systolic_mmhg: sys, diastolic_mmhg: dia });
  const list = Array.isArray(entry.standBp) ? (entry.standBp as { min?: unknown; sys?: unknown; dia?: unknown }[]) : [];
  for (const r of list) {
    const s = n(r.sys), d = n(r.dia), m = n(r.min);
    if (s == null || d == null || m == null) continue;
    out.push({ position: 'standing', standing_min: m, systolic_mmhg: s, diastolic_mmhg: d,
      offset_ms: standMs != null ? standMs + m * 60000 : null });
  }
  return out.length ? out : null;
}

/**
 * JSON with two-space indentation, except that an array of plain numbers is
 * kept on ONE line. A fifteen-minute test holds a few thousand numbers, and
 * one per line makes a file nobody can read by eye.
 */
export function stringifyStandExport(value: unknown, indent = ''): string {
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    if (value.every((v) => v === null || typeof v === 'number')) return JSON.stringify(value);
    const inner = indent + '  ';
    return `[\n${value.map((v) => inner + stringifyStandExport(v, inner)).join(',\n')}\n${indent}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => (value as Record<string, unknown>)[k] !== undefined);
    if (!keys.length) return '{}';
    const inner = indent + '  ';
    return `{\n${keys.map((k) => `${inner}${JSON.stringify(k)}: ${stringifyStandExport((value as Record<string, unknown>)[k], inner)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value ?? null);
}

/** A file name a partner can sort: the test's own start, UTC. */
export function standExportFileName(entry: Entry): string {
  const ms = Date.parse(String(entry.startedAt || ''));
  const stamp = Number.isFinite(ms) ? iso(ms).slice(0, 19).replace(/[-:]/g, '').replace('T', '-') : 'unknown';
  return `stand-test-${stamp}Z.json`;
}
