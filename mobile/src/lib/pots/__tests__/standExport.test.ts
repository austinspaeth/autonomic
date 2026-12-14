import { addBeats, emptyBeatLog, type BeatLog, type StandEvent } from '../standCapture';
import { beatQuality, findSeams, rollingHrv, spanHrv, timeBeats } from '../standHrv';
import { buildStandExport, STAND_EXPORT_SCHEMA, standExportFileName, standTestUuid, stringifyStandExport } from '../standExport';
import { splitWaveform, WAVEFORM_FIELDS } from '../../waveforms';
import type { Entry } from '../../types';

/** A strap stream: one packet a second carrying the beats that ended in it.
 *  `delay(k)` is how late packet k arrives; `drop(tMs)` loses a beat. */
function stream(o: { ms: number; rr: (tMs: number) => number; delay?: (k: number) => number; drop?: (tMs: number) => boolean }): BeatLog {
  const log = emptyBeatLog();
  let t = 0, k = 0, pending: number[] = [], nextPacket = 1000;
  while (t < o.ms) {
    const rr = o.rr(t);
    t += rr;
    // Only beats that ended by a packet's send time ride it.
    while (nextPacket < t) {
      if (pending.length) addBeats(log, pending, nextPacket + (o.delay?.(k) ?? 20));
      pending = [];
      nextPacket += 1000; k++;
    }
    if (!o.drop?.(t)) pending.push(rr);
  }
  return log;
}

const steady = (ms: number) => stream({ ms, rr: (t) => 800 + (Math.floor(t / 800) % 2 ? 20 : -20) });

describe('addBeats', () => {
  it('keeps each interval with its packet arrival and marks a restart as a seam', () => {
    const log = emptyBeatLog();
    addBeats(log, [812.5, 790.04], 1000);
    addBeats(log, [], 2000);
    addBeats(log, [805], 3000.4, true);
    expect(log).toEqual({ rr: [812.5, 790, 805], arr: [1000, 1000, 3000], seams: [2] });
  });
  it('drops impossible values and never opens with a seam', () => {
    const log = addBeats(emptyBeatLog(), [0, NaN, 800], 500, true);
    expect(log).toEqual({ rr: [800], arr: [500], seams: [] });
  });
});

describe('timeBeats', () => {
  it('spaces beats by their own intervals, aligned to the least-delayed packet', () => {
    const log = stream({ ms: 60000, rr: () => 800, delay: (k) => (k === 10 ? 900 : 20 + (k % 3) * 15) });
    const b = timeBeats(log);
    expect(b.seams).toEqual([]);
    for (let i = 1; i < b.t.length; i++) expect(b.t[i] - b.t[i - 1]).toBe(800);
    // True end of beat i is 800 * (i + 1); the best packet was 20 ms late, and
    // a packet is sent up to a second after its last beat.
    expect(b.t[0]).toBeGreaterThanOrEqual(800);
    expect(b.t[0]).toBeLessThanOrEqual(800 + 1020);
  });
  it('does not call one stalled delivery a gap', () => {
    const log = stream({ ms: 120000, rr: () => 800, delay: (k) => (k >= 30 && k < 33 ? (33 - k) * 1000 : 20) });
    expect(findSeams(log)).toEqual([]);
  });
  it('finds lost beats as a seam and measures the time lost', () => {
    const log = stream({ ms: 120000, rr: () => 800, drop: (t) => t > 40000 && t <= 46000 });
    const b = timeBeats(log);
    expect(b.seams).toHaveLength(1);
    const q = beatQuality(log, b, 120000);
    expect(q.gaps).toBe(1);
    expect(q.gapSec).toBeGreaterThan(4.5);
    expect(q.gapSec).toBeLessThan(7.5);
    expect(q.confidence).not.toBe('high');
  });
  it('honours a recorded restart even when no time is missing', () => {
    const log = steady(30000);
    log.seams = [10];
    expect(timeBeats(log).seams).toEqual([10]);
  });
});

describe('spanHrv and rollingHrv', () => {
  it('reports the alternation as RMSSD and nothing for a span too thin to judge', () => {
    const b = timeBeats(steady(120000));
    const h = spanHrv(b, 0, 120000)!;
    expect(h.rmssd_ms).toBeCloseTo(40, 0);
    expect(h.mean_hr_bpm).toBeCloseTo(75, 0);
    expect(spanHrv(b, 0, 5000)).toBeNull();
  });
  it('never takes a difference across a seam', () => {
    // 60 s at 1000 ms, a restart, then 60 s at 600 ms: the only large
    // difference is the join, which must not count.
    const log = emptyBeatLog();
    for (let i = 1; i <= 60; i++) addBeats(log, [1000], i * 1000 + 20);
    for (let i = 1; i <= 100; i++) addBeats(log, [600], 60000 + i * 600 + 20, i === 1);
    const h = spanHrv(timeBeats(log), 0, 121000)!;
    expect(h.rmssd_ms).toBe(0);
  });
  it('steps 60 s windows every 30 s', () => {
    const w = rollingHrv(timeBeats(steady(180000)), 180000);
    expect(w.map((x) => x.start_ms)).toEqual([0, 30000, 60000, 90000, 120000]);
    expect(w.every((x) => x.end_ms - x.start_ms === 60000)).toBe(true);
  });
});

describe('beatQuality', () => {
  it('is high for a clean, whole test and counts a doubled interval as a missed beat', () => {
    const clean = steady(300000);
    expect(beatQuality(clean, timeBeats(clean), 300000).confidence).toBe('high');
    const log = steady(300000);
    log.rr[50] = 1600;
    const q = beatQuality(log, timeBeats(log), 300000);
    expect(q.flagged).toBeGreaterThanOrEqual(1);
    expect(q.longIntervals).toBe(1);
  });
  it('a disconnect alone keeps it from high', () => {
    const log = steady(300000);
    expect(beatQuality(log, timeBeats(log), 300000, 1).confidence).toBe('fair');
  });
});

describe('buildStandExport', () => {
  const START = '2026-12-01T15:00:00.000Z';
  const events: StandEvent[] = [
    { t: 0, kind: 'start' },
    { t: 120000, kind: 'rest_end', how: 'skipped' },
    { t: 135000, kind: 'stand', how: 'auto' },
    { t: 200000, kind: 'disconnect' },
    { t: 203000, kind: 'reconnect' },
    { t: 435000, kind: 'end', how: 'early' },
  ];
  const log = steady(435000);
  const full: Entry = {
    id: 'abc123', type: 'standTest', time: '09:00', startedAt: START, source: 'polar', sourceName: 'Polar H10 12345678',
    baselineHr: 62, peakHr: 104, peakDelta: 42, sustainedDelta: 35, maxHrReached: 104, standAt: 135, endedEarly: true, baselineUnstable: false,
    sampledHr: Array.from({ length: 435 }, (_, i) => ({ t: i + 1, bpm: 75 })),
    standRr: log.rr, standRrArr: log.arr, standSeams: log.seams, standEvents: events,
  };
  const build = (entry: Entry) => {
    const { entry: stripped, waveform } = splitWaveform(entry);
    return buildStandExport({ entry: stripped, waveform, appVersion: '2.1.0', platform: 'ios', utcOffsetMin: -360 }) as any;
  };

  it('the sidecar takes every array, so none reaches the journal', () => {
    for (const f of ['standRr', 'standRrArr', 'standSeams', 'standEvents']) expect(WAVEFORM_FIELDS).toContain(f);
    const { entry } = splitWaveform(full);
    expect(Object.values(entry).some(Array.isArray)).toBe(false);
  });

  it('fills every field the partner schema requires, in its names', () => {
    const d = build(full);
    for (const k of ['schema', 'test_id', 'test_type', 'started_at', 'ended_at', 'utc_offset_min', 'source', 'quality', 'phases', 'summary']) expect(d).toHaveProperty(k);
    expect(d.schema).toBe(STAND_EXPORT_SCHEMA);
    expect(d.schema).toBe('autonomic.mbl.standtest/1');
    expect(d.test_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(d.test_id).toBe(standTestUuid('abc123'));
    expect(d.test_type).toBe('active_stand_test');
    expect(d.source).toEqual({ method: 'bluetooth_chest_strap', model: 'Polar H10 12345678', app: 'Autonomic Journal', app_version: '2.1.0', platform: 'ios' });
    for (const k of ['artifact_pct', 'rr_coverage_ratio', 'strap_disconnects']) expect(typeof d.quality[k]).toBe('number');
    expect(['high', 'medium', 'low']).toContain(d.quality.confidence);
    expect(d.quality.rr_coverage_ratio).toBeGreaterThanOrEqual(0);
    expect(d.quality.rr_coverage_ratio).toBeLessThanOrEqual(1);
    for (const ph of d.phases) {
      for (const k of ['name', 'started_at', 'ended_at', 'hr_mean_bpm', 'rmssd_ms', 'sns_index', 'pns_index']) expect(ph).toHaveProperty(k);
      expect(['completed', 'skipped', 'ended_early']).toContain(ph.outcome);
    }
    expect(Object.keys(d.summary)).toEqual(['baseline_hr_bpm', 'standing_peak_hr_bpm', 'peak_rise_bpm', 'sustained_rise_bpm']);
  });

  it('says when it ran and how each phase ended', () => {
    const d = build(full);
    expect(d.started_at).toBe(START);
    expect(d.ended_at).toBe('2026-12-01T15:07:15.000Z');
    expect(d.utc_offset_min).toBe(-360);
    expect(d.completed_as_planned).toBe(false);
    expect(d.phases.map((s: any) => [s.name, s.duration_s, s.outcome])).toEqual([
      ['supine_rest', 120, 'ended_early'],
      ['stand_transition', 15, 'completed'],
      ['standing', 300, 'ended_early'],
    ]);
    expect(d.phases[1].stand_confirmed_by_user).toBe(false);
    expect(d.phases[0].rmssd_ms).toBeCloseTo(40, 0);
    expect(typeof d.phases[0].pns_index).toBe('number');
    expect(typeof d.phases[2].sns_index).toBe('number');
    expect(d.events[3]).toEqual({ at: '2026-12-01T15:03:20.000Z', offset_ms: 200000, event: 'disconnect' });
    expect(d.quality.strap_disconnects).toBe(1);
  });

  it('carries every interval, timestamped two ways and index-aligned', () => {
    const d = build(full);
    const rr = d.series.rr;
    expect(rr.count).toBe(log.rr.length);
    for (const k of ['offset_ms', 'epoch_ms', 'rr_ms', 'corrected']) expect(rr[k]).toHaveLength(rr.count);
    expect(rr.epoch_ms[5] - rr.offset_ms[5]).toBe(Date.parse(START));
    expect(d.series.hr.bpm).toHaveLength(435);
    expect(d.series.hr.epoch_ms[0]).toBe(Date.parse(START) + 1000);
    expect(d.series.hrv.count).toBe(d.series.hrv.pns_index.length);
    expect(d.quality.rr_intervals).toBe(rr.count);
    expect(d.quality.rr_available_on_request).toBe(true);
  });

  it('a completed test reads as planned', () => {
    const ok = steady(915000);
    const d = build({
      ...full, endedEarly: undefined, standRr: ok.rr, standRrArr: ok.arr, standSeams: [],
      standEvents: [{ t: 0, kind: 'start' }, { t: 300000, kind: 'rest_end', how: 'completed' }, { t: 304000, kind: 'stand', how: 'tapped' }, { t: 904000, kind: 'end', how: 'completed' }],
    });
    expect(d.completed_as_planned).toBe(true);
    expect(d.phases.map((p: any) => p.outcome)).toEqual(['completed', 'completed', 'completed']);
    expect(d.phases[1].stand_confirmed_by_user).toBe(true);
    expect(d.quality.confidence).toBe('high');
  });

  it('a test ended while lying down lists only the phase it reached', () => {
    const d = build({ ...full, standEvents: [{ t: 0, kind: 'start' }, { t: 90000, kind: 'end', how: 'early' }] });
    expect(d.phases.map((p: any) => [p.name, p.outcome])).toEqual([['supine_rest', 'ended_early']]);
  });

  it('places the cuff readings by minute of standing', () => {
    const d = build({ ...full, restSys: 118, restDia: 76, standBp: [{ min: 5, sys: 110, dia: 80 }] } as Entry);
    expect(d.blood_pressure).toEqual([
      { position: 'supine', standing_min: null, systolic_mmhg: 118, diastolic_mmhg: 76 },
      { position: 'standing', standing_min: 5, systolic_mmhg: 110, diastolic_mmhg: 80, offset_ms: 135000 + 300000 },
    ]);
    expect(build(full).blood_pressure).toBeNull();
  });

  it('a test with no beat log cannot fill the required fields, so there is no document', () => {
    const { standRr, standRrArr, standSeams, standEvents, ...old } = full;
    expect(build(old as Entry)).toBeNull();
  });

  it('the test id is stable and never random', () => {
    expect(standTestUuid('abc123')).toBe(standTestUuid('abc123'));
    expect(standTestUuid('abc124')).not.toBe(standTestUuid('abc123'));
  });

  it('holds nothing about the person', () => {
    const text = JSON.stringify(build(full));
    for (const k of ['birthday', 'sex', 'weight', 'height', 'note', 'email']) expect(text).not.toContain(`"${k}"`);
  });
});

describe('stringifyStandExport', () => {
  it('round-trips and keeps number arrays on one line', () => {
    const v = { a: [1, 2, null, 3], b: [{ c: 'x' }], d: [], e: null, f: { g: true } };
    const s = stringifyStandExport(v);
    expect(JSON.parse(s)).toEqual(v);
    expect(s).toContain('"a": [1,2,null,3]');
  });
  it('names the file by the test start in UTC', () => {
    expect(standExportFileName({ id: 'x', type: 'standTest', startedAt: '2026-12-01T15:00:00.000Z' })).toBe('stand-test-20261201-150000Z.json');
  });
});
