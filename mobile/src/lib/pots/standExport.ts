/**
 * One strap stand test as a self-contained JSON document for a clinical
 * partner. Pure + tested: the entry, its sidecar and the build facts go in, a
 * plain object comes out. The share button uses it today and a submission API
 * will send the same object later, so the SHAPE is a contract:
 *
 *  - Bump `STAND_EXPORT_SCHEMA` on any change a consumer could trip on
 *    (a renamed or removed field, a changed unit). Adding a field is not one.
 *  - Field names say their unit (`_ms`, `_s`, `_bpm`, `_pct`).
 *  - Every instant is given as ISO 8601 UTC with milliseconds, and the series
 *    carry both `offset_ms` (since `test.started_at`) and `epoch_ms`, so a
 *    blood pressure reading taken on another device can be placed by clock
 *    time without any arithmetic.
 *  - Unknown is `null`, never 0 and never an empty array. A test taken before
 *    beats were kept has `series.rr: null` and says so in `quality`.
 *
 * It carries no profile data (age, sex, weight) and no journal content beyond
 * this one test.
 */
import type { WaveformData } from '../waveforms';
import type { Entry } from '../types';
import { STAND_PROTOCOL, type BeatLog, type StandEvent } from './standCapture';
import { beatQuality, HRV_STEP_SEC, HRV_WINDOW_SEC, rollingHrv, spanHrv, timeBeats } from './standHrv';

export const STAND_EXPORT_SCHEMA = 'autonomic.standtest/1';

/** Everybody's subject id until real ones exist. A fixed value, deliberately:
 *  a random one per install would be an identifier the app does not have. */
export const PLACEHOLDER_SUBJECT_ID = '00000000-0000-4000-8000-000000000000';

export interface StandExportInput {
  entry: Entry;
  waveform: WaveformData | null;
  appVersion: string;
  platform: string;
  /** When the document is built (ms epoch). */
  nowMs: number;
  /** Minutes east of UTC on the phone, for reading the times as local ones. */
  utcOffsetMin: number;
  subjectId?: string;
}

const iso = (ms: number) => new Date(ms).toISOString();
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const secs = (ms: number) => Math.round(ms / 100) / 10;

/** The events of a test taken before the log was kept, rebuilt from the fields
 *  it did save. How the rest ended is unknown for those, and says so. */
function legacyEvents(entry: Entry, endMs: number): StandEvent[] {
  const ev: StandEvent[] = [{ t: 0, kind: 'start' }];
  const standAt = num(entry.standAt);
  if (standAt != null && standAt * 1000 < endMs) ev.push({ t: standAt * 1000, kind: 'stand' });
  ev.push({ t: endMs, kind: 'end', how: entry.endedEarly ? 'early' : 'completed' });
  return ev;
}

export function buildStandExport(input: StandExportInput): Record<string, unknown> {
  const { entry, waveform } = input;
  const w = (waveform || {}) as WaveformData;
  const startMs = Date.parse(String(entry.startedAt || ''));
  const hr = Array.isArray(w.sampledHr) ? w.sampledHr : [];
  const hasLog = Array.isArray(w.standEvents) && w.standEvents.length > 0;
  const lastHrMs = hr.length ? hr[hr.length - 1].t * 1000 : 0;
  const events: StandEvent[] = hasLog ? (w.standEvents as StandEvent[]) : legacyEvents(entry, lastHrMs);
  const at = (kind: string) => events.find((e) => e.kind === kind);
  const endEv = at('end');
  const endMs = endEv ? endEv.t : lastHrMs;
  const restEv = at('rest_end');
  const standEv = at('stand');
  const abs = (offMs: number | null | undefined) => (offMs == null || !Number.isFinite(startMs) ? null : iso(startMs + offMs));

  const hasRr = Array.isArray(w.standRr) && w.standRr.length > 0;
  const log: BeatLog | null = hasRr
    ? { rr: w.standRr as number[], arr: (w.standRrArr as number[]) || [], seams: (w.standSeams as number[]) || [] }
    : null;
  const beats = log ? timeBeats(log) : null;
  const disconnects = events.filter((e) => e.kind === 'disconnect').length;
  const q = log && beats ? beatQuality(log, beats, endMs, disconnects) : null;

  // Steps. A step the test never reached is listed with null times.
  const restEnd = restEv ? restEv.t : standEv ? standEv.t : endMs;
  const standStart = standEv ? standEv.t : null;
  const step = (name: string, from: number | null, to: number | null, planned: number, outcome: string | null) => ({
    step: name,
    started_at: abs(from),
    ended_at: abs(to),
    start_offset_ms: from,
    end_offset_ms: to,
    planned_s: planned,
    actual_s: from != null && to != null ? secs(to - from) : null,
    outcome,
  });
  const steps = [
    step('rest_supine', 0, restEnd, STAND_PROTOCOL.restSec,
      restEv ? (restEv.how === 'skipped' ? 'ended_early_by_user' : 'completed') : null),
    step('stand_transition', restEv ? restEv.t : null, restEv ? (standStart ?? endMs) : null, STAND_PROTOCOL.promptSec,
      standEv ? (standEv.how === 'auto' ? 'auto_started_no_confirmation' : standEv.how === 'tapped' ? 'confirmed_by_user' : null) : 'not_reached'),
    step('standing', standStart, standStart != null ? endMs : null, STAND_PROTOCOL.standSec,
      standStart == null ? 'not_reached' : endEv?.how === 'early' ? 'ended_early_by_user' : endEv?.how === 'completed' ? 'completed' : null),
  ];

  const hrv = beats ? {
    rest_supine: spanHrv(beats, 0, restEnd),
    standing: standStart != null ? spanHrv(beats, standStart, endMs) : null,
  } : null;
  const windows = beats ? rollingHrv(beats, endMs) : null;

  return {
    schema: STAND_EXPORT_SCHEMA,
    generated_at: iso(input.nowMs),
    app: { name: 'Autonomic Journal', version: input.appVersion, platform: input.platform },
    subject: { id: input.subjectId || PLACEHOLDER_SUBJECT_ID, id_is_placeholder: !input.subjectId },
    test: {
      id: entry.id,
      type: 'active_stand_test',
      started_at: abs(0),
      ended_at: abs(endMs),
      utc_offset_min: input.utcOffsetMin,
      duration_s: secs(endMs),
      completed_as_planned: steps.every((s) => s.outcome === 'completed' || s.step === 'stand_transition'),
    },
    device: {
      method: 'bluetooth_chest_strap',
      name: typeof entry.sourceName === 'string' ? entry.sourceName : null,
    },
    protocol: {
      rest_supine_planned_s: STAND_PROTOCOL.restSec,
      stand_prompt_max_s: STAND_PROTOCOL.promptSec,
      standing_planned_s: STAND_PROTOCOL.standSec,
    },
    steps,
    events: events.map((e) => ({ at: abs(e.t), offset_ms: e.t, event: e.kind, ...(e.how ? { how: e.how } : null) })),
    quality: {
      event_log_recorded: hasLog,
      rr_recorded: hasRr,
      confidence: q ? q.confidence : null,
      confidence_basis: 'high: at most 5% of intervals corrected, at least 90% of the test covered by intervals, no gap and no disconnect. fair: at most 10% corrected and at least 70% covered. low: anything else.',
      rr_intervals: q ? q.beats : null,
      rr_intervals_corrected: q ? q.flagged : null,
      artifact_pct: q ? q.artifactPct : null,
      long_intervals_possible_missed_beats: q ? q.longIntervals : null,
      short_intervals_possible_extra_beats: q ? q.shortIntervals : null,
      rr_gaps: q ? q.gaps : null,
      rr_gap_s: q ? q.gapSec : null,
      rr_coverage_ratio: q ? q.coverage : null,
      strap_disconnects: hasLog ? disconnects : null,
      hr_samples: hr.length,
      hr_samples_expected: Math.floor(endMs / 1000),
      baseline_under_2_min: entry.baselineUnstable === true,
    },
    summary: {
      baseline_hr_bpm: num(entry.baselineHr),
      baseline_definition: 'mean heart rate over the last 120 s of the supine rest (all of it when shorter)',
      standing_peak_hr_bpm: num(entry.peakHr),
      peak_rise_bpm: num(entry.peakDelta),
      sustained_rise_bpm: num(entry.sustainedDelta),
      sustained_rise_definition: 'mean rise over baseline during the final 60 s of standing',
      max_hr_bpm: num(entry.maxHrReached),
      hrv,
    },
    series: {
      time_base: 'offset_ms is milliseconds since test.started_at. epoch_ms is Unix time in milliseconds, UTC. Arrays inside one series are index-aligned.',
      hr: {
        description: 'Heart rate as reported by the strap, one sample per second. A second with no fresh sample is absent, never filled.',
        count: hr.length,
        offset_ms: hr.map((s) => s.t * 1000),
        epoch_ms: Number.isFinite(startMs) ? hr.map((s) => startMs + s.t * 1000) : null,
        bpm: hr.map((s) => s.bpm),
      },
      rr: log && beats ? {
        description: 'Every RR interval the strap sent, uncorrected. The timestamp is the beat that ENDED the interval. corrected is 1 where artifact correction replaced the interval for the HRV figures (the value here is still the raw one). segment_starts lists indices where beats were lost before that interval, so it and its predecessor are not consecutive.',
        count: log.rr.length,
        offset_ms: beats.t,
        epoch_ms: Number.isFinite(startMs) ? beats.t.map((t) => startMs + t) : null,
        rr_ms: log.rr,
        corrected: beats.flagged.map((f) => (f ? 1 : 0)),
        segment_starts: beats.seams,
      } : null,
      hrv: windows ? {
        description: `Rolling ${HRV_WINDOW_SEC} s windows stepped every ${HRV_STEP_SEC} s, computed on corrected intervals and never across a gap. A window with fewer than 20 intervals is omitted.`,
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
      } : null,
    },
  };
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
