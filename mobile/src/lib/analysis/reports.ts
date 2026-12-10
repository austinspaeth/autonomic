/**
 * AI Insights — ported from the PWA's report catalog + buildPrompt. Generates a
 * copyable analysis prompt from the user's data over a range. Pure text, no
 * network. Sections are rendered as the same [stamp]-prefixed lines.
 */
import { standReadingRows } from '../pots/manual';
import { addDays, dateFromKey, fmtNum, fmtTime12, keyOf } from '../dates';
import type { AppState, CustomTypes, DayRecord, Entry } from '../types';
import type { Downturn } from '../scoring/downturn';
import { RECENT_DAYS as STRAIN_RECENT_DAYS, type Strain } from '../scoring/strain';
import { CPAP_INTERRUPTED_AWAKE_MIN, blueZone, dayCleanliness, scoreSet, sleepHours, type DaysMap } from '../scoring/day';
import { ACTIVITY_TYPES, MED_TYPES, READING_TYPES, SYMPTOM_TYPES, TRIGGER_TYPES, bmLabel, entryFields, isDivider } from '../registry';
import { bpBce, bpKerdo, bpKvas, bpMap, bpPP, bpRobinson, hrvComposite, numOr, orthoMaxDelta, type ScoreContext } from '../scoring';
import { estimatedHrMax, hrZones, timeInZones } from '../workoutZones';
import { isTrustedReading } from '../hrvQuality';
import { TREND_METRICS, median as trendMedian, metricSeries, type TrendMetricId } from '../trends';
import { budgetSeries } from '../budget/series';
import { buildBurn } from '../budget/burn';
import { isRestType } from '../budget/load';
import { exertionLine } from '../budget/baseline';
import { typesFor } from '../typeResolve';
import { gutSummaryLine, summarizeGut } from '../digestion';
import { getCycleModel } from '../cycle/ambient';
import { MODE_LABEL } from '../cycle/copy';
import { findCycleInsight } from '../insights/cycle';
import { distNum, distText, distUnit, fieldShown, fieldUnit, fmtHeight, fmtSalt, fmtWater, fmtWeight, paceStr } from '../units';

export type ReportRange = 'day' | 'week' | 'month' | 'year' | 'all';

/**
 * How much of an all-time report keeps per-day detail.
 *
 * Everything older is rolled up to one line per month by `buildMonthlyRollup`.
 * Without that, a three-year journal produces a prompt of several hundred
 * kilobytes: past the context window of most AI tools, painful to paste, and
 * mostly repetition. A monthly median carries the shape of an old year at about
 * a thousandth of the size, and the header says where the rollup starts so
 * nothing is silently dropped.
 */
export const ALL_TIME_DETAIL_DAYS = 365;

const MED_KEYS = new Set(['allegra', 'pepsidAc', 'gaviscon', 'melatonin']);
const rv = (o: unknown, k: string): unknown => { if (!o || typeof o !== 'object') return null; const x = (o as Record<string, unknown>)[k]; return x === undefined || x === null || x === '' ? null : x; };
const stamp = (k: string, t?: string) => `[${k}${t ? ' ' + fmtTime12(t) : ''}]`;
const noteSuffix = (r: { note?: unknown }) => (r && r.note ? ` | Note: ${r.note}` : '');
/** Optional " | Label: value" segment — emitted only when the field is filled. */
const kv = (o: unknown, label: string, k: string, unit = '') => { const v = rv(o, k); return v == null ? '' : ` | ${label}: ${v}${unit}`; };
const orNone = (lines: string[]) => (lines.length ? lines.join('\n') : '(none recorded)');

export function reportDateRange(range: ReportRange, currentKey: string, days?: DaysMap): { keys: string[]; rangeText: string } {
  const tk = keyOf(new Date());
  const longFmt = (k: string) => dateFromKey(k).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  if (range === 'day') return { keys: [currentKey], rangeText: (currentKey === tk ? 'Today, ' : '') + longFmt(currentKey) };
  // All time: from the first logged day to today. `days` is optional so the
  // signature stays backwards compatible; without it, 'all' means the last year.
  if (range === 'all') {
    const logged = days ? Object.keys(days).sort() : [];
    const first = logged.length ? logged[0] : addDays(tk, -364);
    const keys: string[] = [];
    for (let k = first; k <= tk; k = addDays(k, 1)) keys.push(k);
    return { keys, rangeText: keys.length > 1 ? `All time (${longFmt(keys[0])} to ${longFmt(tk)}, ${keys.length} days)` : longFmt(tk) };
  }
  const span = range === 'week' ? 7 : range === 'month' ? 30 : 365;
  const start = new Date(); start.setDate(start.getDate() - (span - 1));
  const keys: string[] = [];
  for (let i = 0; i < span; i++) { const d = new Date(start); d.setDate(d.getDate() + i); keys.push(keyOf(d)); }
  const rangeText = range === 'week' ? `Week of ${longFmt(keys[0])} to ${longFmt(tk)}` : range === 'month' ? `Past 30 days (${longFmt(keys[0])} to ${longFmt(tk)})` : `Past 12 months (${longFmt(keys[0])} to ${longFmt(tk)})`;
  return { keys, rangeText };
}

export function entryCount(days: DaysMap, keys: string[]): number {
  let n = 0;
  keys.forEach((k) => { const d = days[k]; if (!d) return; n += (d.readings || []).length + (d.activities || []).length + (d.meds || []).length + (d.symptoms || []).length; if (d.food && d.food.triggers) n += Object.values(d.food.triggers).filter((v) => v > 0).length; n += ((d.digestion && d.digestion.movements) || []).length; if (d.sleep && (d.sleep.bed || d.sleep.wake)) n += 1; });
  return n;
}
export const hasAnyData = (days: DaysMap, keys: string[]) => entryCount(days, keys) > 0;

function eachEntry(days: DaysMap, keys: string[], pick: (d: DayRecord, k: string) => string[]): string[] {
  const out: string[] = [];
  keys.forEach((k) => { const d = days[k]; if (!d) return; pick(d, k).forEach((s) => out.push(s)); });
  return out;
}

/* ---------- section formatters (subset most reports use) ---------- */
function secHRV(days: DaysMap, keys: string[]) {
  // Rare time-domain metrics + the reading period are appended only when filled.
  const hrvExtras = (r: unknown) => kv(r, 'Mean RR', 'meanRr', ' ms') + kv(r, 'MxDMn', 'mxdmn', ' s') + kv(r, 'Mode', 'mode', ' ms') + kv(r, 'AMo50', 'amo50', '%') + kv(r, 'CV', 'cv', '%') + kv(r, 'Reading type', 'period');
  return orNone(eachEntry(days, keys, (d, k) => {
    const out: string[] = [];
    (d.readings || []).forEach((r) => {
      if (r.type !== 'hrv' && r.type !== 'breathHrv') return;
      if (!isTrustedReading(r)) return; // short imported samples never reach a report
      const vlf = rv(r, 'vlowPower'), lf = rv(r, 'lowPower'), hf = rv(r, 'highPower');
      const total = [vlf, lf, hf].map(Number).filter((n) => !isNaN(n)).reduce((s, n) => s + n, 0);
      const lfn = Number(lf), hfn = Number(hf);
      const lfhf = lf != null && hf != null && !isNaN(lfn) && !isNaN(hfn) && hfn !== 0 ? (lfn / hfn).toFixed(2) : null;
      const head = r.type === 'breathHrv'
        ? `Type: Training, paced ${rv(r, 'style') ?? '4/6'} | HR: ${rv(r, 'hr') ?? '-'}`
        : `Type: ${r.source === 'watch' ? 'Apple Watch' : r.source === 'health' ? 'Imported' : 'Baseline'} | HR: ${rv(r, 'avgHr') ?? '-'}`;
      out.push(`${stamp(k, r.time as string)} ${head} | RMSSD: ${rv(r, 'rmssd') ?? '-'} | pNN50: ${rv(r, 'pnn50') ?? '-'}% | SDNN: ${rv(r, 'sdnn') ?? '-'} | PNS: ${rv(r, 'pns') ?? '-'} | SNS: ${rv(r, 'sns') ?? '-'} | Stress: ${rv(r, 'stressIndex') ?? '-'} | Power: ${total || '-'} | VLF: ${vlf ?? '-'} | LF: ${lf ?? '-'} | HF: ${hf ?? '-'} | LF/HF: ${lfhf ?? '-'} | LF Peak: ${rv(r, 'lfPeak') ?? '-'} Hz | HF Peak: ${rv(r, 'hfPeak') ?? '-'} Hz${hrvExtras(r)}${noteSuffix(r)}`);
    });
    return out;
  }));
}
const secBP = (days: DaysMap, keys: string[]) => orNone(eachEntry(days, keys, (d, k) => (d.readings || []).filter((r) => r.type === 'bp').map((r) => {
  // Derived circulation indexes (same formulas the reading summary shows),
  // emitted only when their raw inputs are filled.
  const sys = rv(r, 'sys'), dia = rv(r, 'dia'), pulse = rv(r, 'pulse');
  let derived = '';
  if (sys != null && dia != null) derived += ` | MAP: ${fmtNum(bpMap(r))} | Pulse pressure: ${fmtNum(bpPP(r))}`;
  if (dia != null && pulse != null) derived += ` | Kerdo: ${fmtNum(bpKerdo(r))}`;
  if (sys != null && pulse != null) derived += ` | Robinson: ${fmtNum(bpRobinson(r))}`;
  if (sys != null && dia != null && pulse != null) derived += ` | BCE: ${fmtNum(bpBce(r))} | Kvas: ${fmtNum(bpKvas(r))}`;
  return `${stamp(k, r.time as string)} BP: ${sys ?? '-'}/${dia ?? '-'} | Pulse: ${pulse ?? '-'} | Type: ${rv(r, 'period') ?? '-'}${derived}${noteSuffix(r)}`;
})));
const secRHR = (days: DaysMap, keys: string[]) => orNone(eachEntry(days, keys, (d, k) => (d.readings || []).filter((r) => r.type === 'restingHr').map((r) => `${stamp(k, r.time as string)} Position: ${rv(r, 'position') ?? '-'} | HR: ${rv(r, 'hr') ?? '-'}${noteSuffix(r)}`)));
function secSleep(days: DaysMap, keys: string[]) {
  const lines: string[] = [];
  keys.forEach((k) => { const d = days[k]; if (!d || !d.sleep) return; const s = d.sleep; const bed = s.bed || ''; if (!bed && !s.wake && !rv(s, 'hrLow') && !rv(s, 'hrHigh')) return; const hrs = sleepHours(days, k); const st = s.stages; const stages = st ? ` | Stages: Deep ${st.deep}m, REM ${st.rem}m, Core ${st.core}m, Awake ${st.awake}m` : ''; lines.push(`[${k}] Bed last night: ${bed ? fmtTime12(bed) : '-'} | Woke this morning: ${s.wake ? fmtTime12(s.wake) : '-'} | Duration: ${hrs != null ? hrs.toFixed(1) + ' hrs' : '-'} | Quality: ${s.quality === 'interrupted' ? 'Interrupted' : 'Good'} | Low HR: ${rv(s, 'hrLow') ?? '-'} | High HR: ${rv(s, 'hrHigh') ?? '-'}${stages}`); });
  return orNone(lines);
}
const secActivities = (days: DaysMap, keys: string[], custom?: CustomTypes) => orNone(eachEntry(days, keys, (d, k) => (d.activities || []).map((a) => { const def = custom?.activities?.[a.type] || ACTIVITY_TYPES[a.type]; const label = (def ? def.label : a.type) + (isRestType(custom?.activities?.[a.type], a.type) ? ' (rest, not exercise)' : ''); const parts: string[] = []; if (def && def.custom === 'bike') { ([['Duration', 'duration', ' min'], ['Distance', 'distance', ` ${distUnit()}`], ['Avg HR', 'avgHr'], ['Max HR', 'maxHr'], ['Min HR', 'minHr'], ['Resistance', 'resistance'], ['HR @60s', 'hr60']] as [string, string, string?][]).forEach(([l, key, unit]) => { const v = key === 'distance' ? (distText(rv(a, key)) || null) : rv(a, key); if (v != null) parts.push(`${l}: ${v}${unit || ''}`); }); const ivs = (a.intervals as { length?: string; resistance?: string; avgHr?: string; maxHr?: string }[]) || []; if (a.interval && ivs.length) parts.push(`Intervals: ${ivs.map((iv, i) => `#${i + 1} ${iv.length || '-'} min, resistance ${iv.resistance || '-'}, avg HR ${iv.avgHr || '-'}, max HR ${iv.maxHr || '-'}`).join('; ')}`); } else if (def) { (def.fields || []).forEach((f) => { if (isDivider(f) || f.type === 'time' || f.type === 'check' || f.key === 'note') return; const val = rv(a, f.key!); if (val != null) parts.push(`${f.label}: ${fieldShown(f.unit, val)}${f.unit ? fieldUnit(f.unit) : ''}`); }); (def.fields || []).filter((f) => f.type === 'check' && a[f.key!]).forEach((f) => parts.push(f.label!)); } if (a.note) parts.push(`Note: ${a.note}`); return `${stamp(k, a.time as string)} ${label}${parts.length ? ' | ' + parts.join(' | ') : ''}`; })));
function secTriggers(days: DaysMap, keys: string[], custom?: CustomTypes) {
  const lines: string[] = [];
  const trigLabel = (t: string) => custom?.triggers?.[t]?.label || TRIGGER_TYPES[t]?.label;
  keys.forEach((k) => { const d = days[k]; if (!d || !d.food) return; const trigs = d.food.triggers || {}; const tlist = Object.keys(trigs).filter((t) => trigs[t] > 0 && trigLabel(t)).map((t) => `${trigLabel(t)}${trigs[t] > 1 ? ` x${trigs[t]}` : ''}`); if (tlist.length) lines.push(`[${k}] Triggers: ${tlist.join(', ')}`); (d.food.triggerLogs || []).forEach((l) => { const names = l.types.map(trigLabel).filter(Boolean); if (names.length && (l.time || l.note)) lines.push(`${stamp(k, l.time)} Logged together: ${names.join(', ')}${l.note ? ' | ' + l.note : ''}`); }); const water = d.food.water; if (water > 0) lines.push(`[${k}] Water: ${fmtWater(water)}`); const salt = d.food.salt || 0; if (salt > 0) lines.push(`[${k}] Salt: ${fmtSalt(salt)} (salt, not sodium)`); });
  return orNone(lines);
}
const secMeds = (days: DaysMap, keys: string[], supplements: boolean, custom?: CustomTypes) => orNone(eachEntry(days, keys, (d, k) => (d.meds || []).filter((m) => (supplements ? !MED_KEYS.has(m.type) : MED_KEYS.has(m.type))).map((m) => { const label = custom?.meds?.[m.type]?.label || MED_TYPES[m.type]?.label || m.type; const bits: string[] = []; if (m.amount) bits.push(String(m.amount)); if (m.note) bits.push(m.note); return `${stamp(k, m.time as string)} ${label}${bits.length ? ' | ' + bits.join(' | ') : ''}`; })));
const secSymptoms = (days: DaysMap, keys: string[], custom?: CustomTypes) => orNone(eachEntry(days, keys, (d, k) => (d.symptoms || []).map((s) => { const def = custom?.symptoms?.[s.type] || SYMPTOM_TYPES[s.type]; const label = def ? def.label : s.type; const parts: string[] = []; if (def) { (def.fields || []).forEach((f) => { if (isDivider(f) || f.type === 'time' || f.type === 'check' || f.key === 'note') return; const v = rv(s, f.key!); if (v != null) parts.push(`${f.label}: ${v}${f.unit ? f.unit : ''}`); }); (def.fields || []).filter((f) => f.type === 'check' && s[f.key!]).forEach((f) => parts.push(f.label!)); } if (s.note) parts.push(`Note: ${s.note}`); return `${stamp(k, s.time as string)} ${label}${parts.length ? ' | ' + parts.join(' | ') : ''}`; })));
const secNotes = (days: DaysMap, keys: string[]) => orNone(eachEntry(days, keys, (d, k) => (d.notes && d.notes.trim() ? [`[${k}] ${d.notes.trim()}`] : [])));
/** The range's totals (../digestion) above the raw entries: frequency, form mix,
 *  straining and the longest run without one are what a reader actually needs,
 *  and an AI left to count them from a list of lines miscounts. */
const secDigestion = (days: DaysMap, keys: string[]) => {
  const lines = eachEntry(days, keys, (d, k) => ((d.digestion && d.digestion.movements) || []).map((m) => `${stamp(k, m.time)} ${bmLabel(m)}${noteSuffix(m)}`));
  const sum = summarizeGut(days, keys);
  return orNone(lines.length && sum ? [gutSummaryLine(sum), ...lines] : lines);
};
/** A stand test's typed-in readings for a report line: a hand-entered test's
 *  heart rate (with any blood pressure) at each mark, or a strap test's
 *  optional blood pressure. Empty when there are none. */
function standReadingsText(r: Entry): string {
  const rows = standReadingRows(r);
  if (!rows.length) return '';
  const hand = Array.isArray(r.standReadings) && r.standReadings.length > 0;
  return hand
    ? ' | Entered by hand: ' + rows.map((x) => `${x.label} ${x.value.replace(' · ', ', BP ')}`).join('; ')
    : ' | Blood pressure (mmHg): ' + rows.map((x) => `${x.label} ${x.value.replace(' mmHg', '')}`).join('; ');
}

const secOrthostatic = (days: DaysMap, keys: string[]) => orNone(eachEntry(days, keys, (d, k) => { const out: string[] = []; (d.readings || []).filter((r) => r.type === 'orthostatic').forEach((r) => out.push(`${stamp(k, r.time as string)} ${rv(r, 'transition') ?? 'Position change'} | Before HR: ${rv(r, 'beforeHr') ?? '-'} | After HR: ${rv(r, 'afterHr') ?? '-'} | HR @1min: ${rv(r, 'hr1min') ?? '-'}${noteSuffix(r)}`)); (d.readings || []).filter((r) => r.type === 'standTest').forEach((r) => out.push(`${stamp(k, r.time as string)} POTS stand test | Baseline HR: ${rv(r, 'baselineHr') ?? '-'} | Peak HR: ${rv(r, 'peakHr') ?? '-'} | Peak Δ: ${rv(r, 'peakDelta') ?? '-'} | Sustained Δ: ${rv(r, 'sustainedDelta') ?? '-'} | Sustained rise ≥30 bpm: ${r.metThreshold ? 'Yes' : 'No'}${kv(r, 'Max HR reached', 'maxHrReached')}${r.endedEarly ? ' | Ended early' : ''}${r.baselineUnstable ? ' | Short resting phase (baseline may be unreliable)' : ''}${standReadingsText(r)}${noteSuffix(r)}`)); (d.symptoms || []).filter((s) => s.type === 'labileHr').forEach((s) => out.push(`${stamp(k, s.time as string)} High HR event | HR: ${rv(s, 'hr') ?? '-'} | Position: ${rv(s, 'position') ?? '-'}${kv(s, 'HR after 5 min rest', 'hr5')}${noteSuffix(s)}`)); return out; }));

/**
 * The pacing budget, per day.
 *
 * Reported in EFFORT MINUTES, the module's own unit, and never as a percentage
 * or a score: a second index competing with the daily score is exactly what
 * `src/lib/budget/` refuses to publish, and a report is not the place to invent
 * one. Three rules carry over from the strip, because an AI reading this will
 * repeat whatever framing it is given:
 *
 *   The budget is a CEILING fitted to this person's own history, not a target
 *   and not a prescription, so the header says so and nothing may read as
 *   "spend more".
 *
 *   UNKNOWN IS UNKNOWN. A day the app never saw (nothing logged, no health
 *   read) is left out rather than reported as a day that cost nothing — a
 *   margin computed from that zero would hand the reader the whole budget as
 *   room the user had spare. A crash-grade day publishes no budget at all and
 *   says which it is.
 *
 *   The outcome column is the +1 AND +2 day window, since PEM is delayed. It
 *   is the only evidence in the report that a given day's spend was actually
 *   affordable, which is why it is worth a column of its own.
 */
/**
 * The pacing section, and the only section that has to teach its own model.
 *
 * Every other section here is a list of things the user measured: a blood
 * pressure is a blood pressure. An "effort minute" is a quantity this app
 * invented, and a reader handed a column of them with no model behind them
 * cannot tell a wrong number from an unfamiliar one — which is exactly what
 * happened when the first version of this section went out. So the header is a
 * SPEC, and every day carries the figures its own cost was computed from, so
 * the arithmetic can be checked line by line rather than taken on trust.
 */
function secPacing(state: AppState, keys: string[], ctx: ScoreContext) {
  const rows = budgetSeries(state, keys, ctx, addDays).filter((r) => r.known);
  if (!rows.length) return '(none recorded)';
  const sign = (v: number) => (v > 0 ? `+${v}` : String(v));
  const types = typesFor(state, 'activities');
  const lineBpm = exertionLine(state.days, keys[keys.length - 1], ctx, addDays);

  const lines = rows.map((r) => {
    const day = state.days[r.dk];
    const load = day?.load;
    const parts: string[] = [
      `Budget: ${r.envelopeMin == null ? 'not published (crash-grade day)' : `${Math.round(r.envelopeMin)}m`}`,
      `Cost: ${Math.round(r.spendMin)}m`,
    ];
    if (r.marginMin != null) parts.push(`Margin: ${sign(Math.round(r.marginMin))}m`);
    parts.push(`Next 2 days: ${r.outcome === 'unknown' ? 'not yet known' : r.outcome}`);
    // The cost, itemised exactly as the app charged it. Without this the
    // effort-minute total is unfalsifiable: a reader cannot tell 250m of
    // upright time from 250m of logged exercise, and the two mean opposite
    // things about the day.
    const burn = buildBurn({ day, types, lineBpm, past: true });
    const items = burn.rows.map((row) => `${row.label} ${row.effortMin < 0 ? '-' : '+'}${Math.abs(Math.round(row.effortMin))}m (${row.detail})`);
    if (items.length) parts.push(`Charged: ${items.join('; ')}`);
    // The raw observations behind those charges, in their own units.
    const obs: string[] = [];
    if (load?.steps != null) obs.push(`${Math.round(load.steps)} steps`);
    if (load?.hrAboveMin != null) obs.push(`${Math.round(load.hrAboveMin)}m above ${load.lineBpm != null ? `${Math.round(load.lineBpm)} bpm` : 'own line'}`);
    if (load?.hrBelowMin != null) obs.push(`${Math.round(load.hrBelowMin)}m settled below own recovery line`);
    if (load?.walkingMin != null) obs.push(`${Math.round(load.walkingMin)}m walking`);
    if (load?.stillUprightMin != null) obs.push(`${Math.round(load.stillUprightMin)}m standing still (inferred from heart rate, estimate)`);
    if (load?.standMin != null) obs.push(`${Math.round(load.standMin)}m watch stand time`);
    if (load?.hrCoverageMin != null) obs.push(`heart rate covered ${Math.round(load.hrCoverageMin)}m of the day`);
    if (obs.length) parts.push(`Observed: ${obs.join(', ')}`);
    parts.push(`Coverage: ${burn.coverage === 'full' ? 'full day of heart rate'
      : burn.coverage === 'partial' ? 'partial heart-rate day'
        : burn.coverage === 'logged-only' ? 'logged activities and steps only'
          : 'nothing measured'}`);
    if (r.learning) parts.push('ceiling still being fitted');
    return `[${r.dk}] ${parts.join(' | ')}`;
  });

  const scored = rows.filter((r) => r.marginMin != null);
  const over = scored.filter((r) => (r.marginMin as number) < 0).length;
  const under = scored.filter((r) => (r.marginMin as number) >= 0);
  const checked = under.filter((r) => r.outcome !== 'unknown');
  const held = checked.filter((r) => r.outcome === 'held').length;
  const avg = scored.length
    ? Math.round(scored.reduce((sum, r) => sum + (r.marginMin as number), 0) / scored.length)
    : null;
  const summary = [
    `${scored.length} day${scored.length === 1 ? '' : 's'} with a budget`,
    `over budget on ${over}`,
    avg != null ? `average margin ${sign(avg)}m` : '',
    checked.length ? `stayed steady over the following two days on ${held} of ${checked.length} under-budget days` : '',
  ].filter(Boolean).join(' | ');

  return `HOW TO READ THIS SECTION. These figures come from this app's pacing model. Do not map them onto calories, METs, exercise minutes or any fitness metric; they are none of those, and treating them as such will produce wrong conclusions.

THE UNIT. One "effort minute" is one minute of moderate effort. A minute of a light activity costs 0.6, moderate 1.0, heavy 1.6, strenuous 2.2, and a minute of restorative activity (lying with legs up, napping, lying down to rest, breathwork, or any activity the person marked as Rest) gives 0.35 back. The spread is deliberately compressed: for this population the cost of being upright and stressed is comparable to the cost of exercise, so standing in a queue and cycling are much closer together here than a metabolic-equivalent table would put them.

WHAT CHARGES A DAY, all in effort minutes, summed:
  1. Logged activities: duration x the weight above, raised by up to 1.5x when the session's average heart rate ran above this person's own exertion line.
  2. Minutes the heart sat above that exertion line, priced by how far above it sat. The line is this person's own 42-day median resting heart rate plus 25 bpm, NOT a fitness zone or a percentage of max: in this population a resting rate of 95 is ordinary, and a textbook threshold would call their whole day a workout. Minutes already inside a logged workout are removed from the top intensity bands first, so nothing is billed twice.
  3. Upright time at 0.2 per minute, which is the real limiter in POTS and what no fitness metric bills for. Measured walking (from step timestamps, overlapping device records merged, never summed) plus, where a heart-rate series exists, standing still INFERRED from the heart sitting in this person's own standing band with no steps. Inferred standing is an estimate and is labelled as one.
  4. A floor from step count, never a sum: if 0.011 per step exceeds everything above, the difference is added so a phone-only day still shows a number.
  5. Restorative entries and minutes the heart spent settled below this person's own recovery line REFUND, capped at a quarter of what the day cost. Sleep is excluded.
Gaps in the heart-rate series longer than 5 minutes are treated as UNOBSERVED, never as rest, and a day with under 2 hours of series is not charged a heart-rate row at all.

THE BUDGET is a CEILING fitted from this person's own history, not a target, a goal, a prescription or a recommendation from a clinician. It starts from a prior set by that day's own autonomic grade and is then pulled toward the 75th percentile of what they have actually absorbed on days that were FOLLOWED by a non-declining window. Held-day spend can only RAISE it; lowering it requires evidence of a dip. It is then corrected slowly against their own record (days under budget that dipped anyway pull it down 5% each, days over budget that held push it up 3%, bounded to 0.7-1.15x), narrowed by that morning's readings against their own 42-day usual, and narrowed further when the previous day ran over. The figure in the Budget column below is the number the app actually showed them that day, after all of that.

"NEXT 2 DAYS" is the verdict: whether the daily autonomic score held over the following two days, which is the delayed window post-exertional symptoms appear in. A verdict read off the next day alone would clear a Tuesday that put this person on the floor on Thursday. "held" means it did not fall more than 10 points and did not reach crash grade; "dipped" means it did.

Severe-grade days publish no budget at all, by design. Days the app had no way to observe are omitted rather than reported as costing nothing, so an absent day is missing data, never a rest day.

SUMMARY: ${summary}
${lines.join('\n')}`;
}

/**
 * The menstrual cycle, for the reports and the doctor summary.
 *
 * One line per CYCLE rather than per day: a reader maps any other section's
 * dates onto phases from the cycle starts, and a year of "day 14, follicular"
 * lines would bury the data that matters. Every ovulation line names its basis,
 * because an estimate counted back from the next period and one read off a
 * temperature rise are different strengths of evidence, and a forecast is
 * never listed at all. The luteal-vs-follicular pattern comes from the same
 * builder as the Insights card, so the two cannot disagree.
 */
function secCycle(state: AppState, keys: string[], ctx: ScoreContext) {
  const model = getCycleModel();
  // Tracking off: no section at all (see the renderer).
  if (!model) return '';
  if (!keys.length) return '(none recorded)';
  const from = keys[0], to = keys[keys.length - 1];
  const cycles = model.cycles.filter((c) => (c.next ?? to) >= from && c.start <= to);
  if (!cycles.length) return '(none recorded)';
  const BASIS: Record<string, string> = {
    temperature: 'from an overnight temperature rise',
    retrospective: 'estimated, counted back 14 days from the next period',
  };
  const lines = cycles.map((c) => {
    const parts = [
      `Cycle start (day 1)`,
      c.length == null ? 'in progress' : c.plausible ? `length ${c.length} days` : `length ${c.length} days (outside 15 to 60, likely unlogged days; excluded from averages)`,
      `period ${c.period.days} day${c.period.days === 1 ? '' : 's'}`,
    ];
    if (c.period.heavyDays) parts.push(`heavy flow on ${c.period.heavyDays} day${c.period.heavyDays === 1 ? '' : 's'}`);
    const ov = model.ovulation[c.start];
    if (ov && ov.basis !== 'calendar') parts.push(`ovulation ${ov.dk} (${BASIS[ov.basis]})`);
    return `[${c.start}] ${parts.join(' | ')}`;
  });
  const spotting = keys.filter((k) => state.days[k]?.cycle?.flow === 'spotting');
  if (spotting.length) lines.push(`Spotting outside a period logged on: ${spotting.join(', ')}`);
  const st = model.stats;
  const summary = [
    `Cycle type chosen by the person: ${MODE_LABEL[model.mode]}`,
    st.n >= 2 ? `median cycle ${Math.round(st.medianLength!)} days (range ${st.minLength} to ${st.maxLength}, ${st.n} recent cycles)` : '',
    st.medianPeriod != null ? `median period ${Math.round(st.medianPeriod)} days` : '',
    st.regular != null ? (st.regular ? 'recent cycles regular (spread 8 days or less)' : 'recent cycles irregular (spread over 8 days)') : '',
  ].filter(Boolean).join(' | ');
  const insight = findCycleInsight(model, state.days, ctx);
  const pattern = insight?.kind === 'ready' && insight.rows.length
    ? `\nPATTERN ACROSS ${insight.cycles} FINISHED CYCLES (luteal side, ovulation to period, against follicular side, period to ovulation; medians, a description not a test): ${insight.rows.map((r) => `${r.label} ${r.text}`).join('; ')}`
    : '';
  return `${summary}${pattern}\n${lines.join('\n')}`;
}

export function makeSectionRenderer(state: AppState, ctx: ScoreContext) {
  const days = state.days;
  const custom = state.customTypes;
  const secScores = (keys: string[]) => { const lines: string[] = []; keys.forEach((k) => { const d = days[k]; if (!d) return; const ss = scoreSet(d.readings || [], d, k, days, ctx); if (ss.score == null) return; lines.push(`[${k}] Autonomic Score: ${ss.score}/100 (confidence ${ss.confidence}%)${blueZone(d.readings || [], ctx) ? ' [BLUE ZONE]' : ''}`); }); return orNone(lines); };
  const secCleanDays = (keys: string[]) => { const lines: string[] = []; keys.forEach((k) => { const c = dayCleanliness(days, k, ctx.protocol, custom); if (!c) return; const missed = c.criteria.filter((x: { pending?: boolean; pass: boolean }) => !x.pending && !x.pass).map((x: { label: string }) => x.label); lines.push(`[${k}] Clean day: ${c.clean ? 'YES' : 'NO'}${missed.length ? ` (missed: ${missed.join(', ')})` : ''}`); }); return orNone(lines); };
  const DEFS: Record<string, [string, (keys: string[]) => string]> = {
    hrv: ['HRV READINGS (training + baseline)', (k) => secHRV(days, k)],
    bp: ['BLOOD PRESSURE READINGS', (k) => secBP(days, k)],
    rhr: ['RESTING HEART RATE', (k) => secRHR(days, k)],
    sleep: ['SLEEP DATA', (k) => secSleep(days, k)],
    activities: ['ACTIVITIES', (k) => secActivities(days, k, custom)],
    triggers: ['TRIGGERS, HYDRATION & SALT', (k) => secTriggers(days, k, custom)],
    meds: ['MEDICATIONS TAKEN', (k) => secMeds(days, k, false, custom)],
    supplements: ['SUPPLEMENTS TAKEN', (k) => secMeds(days, k, true, custom)],
    symptoms: ['SYMPTOMS NOTED', (k) => secSymptoms(days, k, custom)],
    digestion: ['BOWEL MOVEMENTS', (k) => secDigestion(days, k)],
    orthostatic: ['ORTHOSTATIC / HR EVENTS', (k) => secOrthostatic(days, k)],
    scores: ['DAILY AUTONOMIC SCORES', secScores],
    cleanDays: ['CLEAN DAY STATUS', secCleanDays],
    notes: ['DAILY NOTES', (k) => secNotes(days, k)],
    pacing: ['PACING BUDGET (effort minutes)', (k) => secPacing(state, k, ctx)],
    cycle: ['MENSTRUAL CYCLE', (k) => secCycle(state, k, ctx)],
  };
  // A section whose body is EMPTY is left out entirely, title and all: the
  // cycle section says nothing at all for somebody who never turned it on,
  // rather than announcing "(none recorded)" about a feature they do not use.
  return (keys: string[], list: string[]) => list.map((key) => {
    const def = DEFS[key];
    if (!def) return '';
    const body = def[1](keys);
    return body ? `${def[0]}:\n${body}` : '';
  }).filter(Boolean).join('\n\n');
}

export function universalHeader(state: AppState, rangeText: string, ownStructure = false): string {
  return `You are analyzing autonomic and recovery health data logged by a person using Autonomic (autonomic.care), a personal health-tracking app for autonomic recovery. Base every observation on the data provided below. Do not assume a diagnosis, age, sex, or medical history that is not present in the data.

Approach this analysis as an honest friend examining the data carefully - direct and accurate without unnecessary softening or cruelty.

REQUIREMENTS: Be concise, accurate, honest, specific (use actual numbers), research-grounded, and careful with recommendations (note doctor consultation for medications, therapeutic-dose supplements, or major protocol changes). Do not use em dashes anywhere in your response; use commas, colons, parentheses, or separate sentences instead.

${ownStructure ? 'STRUCTURE YOUR RESPONSE: follow the steps and headings in the instructions at the end, which replace the usual analysis structure.' : 'STRUCTURE YOUR RESPONSE: Analysis; Trends Identified; Recovery Position; Projections; Recommendations; Citations.'}
${profileBlock(state.profile)}
PERIOD ANALYZED: ${rangeText}`;
}

export interface ReportCard {
  id: string; icon: string; title: string; desc: string; sections: string[]; focus: string; context?: string; instructions?: string;
  /** The instructions carry their own steps and headings, so the header's
   *  standard "Analysis; Trends; ..." structure is left out rather than fought. */
  ownStructure?: boolean;
}

export const REPORT_CARDS: ReportCard[] = [
  { id: 'overall', icon: 'chart', title: 'Overall Health Report', desc: 'One complete report covering every tracked area, with trends and recommendations.', sections: ['hrv', 'bp', 'rhr', 'sleep', 'activities', 'triggers', 'meds', 'supplements', 'symptoms', 'digestion', 'orthostatic', 'pacing', 'cycle', 'scores', 'cleanDays'], focus: 'Provide a comprehensive, well-structured analysis covering every tracked area of health for this period and how they interact.', instructions: 'Produce one well-organized report that addresses each of these areas as its own clearly labeled section, in this order: (1) HRV and autonomic function; (2) Recovery trajectory and realistic timeline; (3) Triggers and setbacks; (4) Sleep and its next-day impact; (5) Cardiovascular function (BP, resting HR, orthostatic response); (6) POTS and orthostatic patterns; (7) MCAS and histamine patterns; (8) Crash patterns and how to prevent them, including how the pacing budget and the measured daily load behaved in the days before each one; (9) Best days and what made them work; (10) Long COVID recovery position versus research benchmarks; (11) How the menstrual cycle moves these numbers, only if cycle data is present. For each area, use the actual numbers, note the trend, and give specific recommendations. Skip any area that has no supporting data rather than speculating. Close with an integrated summary of what is working, what is not, and the top priorities.' },
  { id: 'hrv', icon: 'heartPulse', title: 'HRV Deep Dive', desc: 'Autonomic analysis: RMSSD, power distribution, frequency peaks.', sections: ['hrv', 'scores'], focus: 'Deep analysis of autonomic nervous system function based on HRV data.', context: 'General reference: the LF (baroreflex) peak is typically targeted around 0.08–0.10 Hz.', instructions: 'Analyze current autonomic function, recovery trajectory, baroreflex training, imbalances. Cite HRV research.' },
  { id: 'trajectory', icon: 'trendUp', title: 'Recovery Trajectory', desc: 'Where you are in recovery and projected timeline.', sections: ['scores', 'hrv', 'rhr', 'sleep', 'symptoms', 'activities', 'cleanDays'], focus: 'Analyze position in long COVID recovery and provide realistic projections.', instructions: 'Position in recovery, markers achieved/needed, realistic timeline, accelerating/slowing factors. Cite recovery research.' },
  { id: 'triggers', icon: 'triangle', title: 'Trigger Analysis', desc: 'Trigger exposures, activities and patterns causing setbacks.', sections: ['triggers', 'activities', 'symptoms', 'digestion', 'hrv', 'scores'], focus: 'Identify specific triggers causing setbacks based on data patterns.', instructions: 'Identify triggers, magnitude, recovery time, compound effects. Cite relevant histamine/MCAS research where the data supports it.' },
  { id: 'sleep', icon: 'moon', title: 'Sleep Impact Report', desc: 'How sleep patterns affect autonomic function.', sections: ['sleep', 'hrv', 'scores'], focus: 'Correlate each night with the next morning HRV and the day score.', instructions: 'Sleep quality patterns, next-day impact, optimal parameters. Cite sleep/HRV research.' },
  { id: 'cardio', icon: 'heart', title: 'Cardiovascular Analysis', desc: 'BP, HR and orthostatic patterns.', sections: ['bp', 'rhr', 'orthostatic', 'activities'], focus: 'Analyze cardiovascular function from BP, HR and orthostatic responses.', instructions: 'BP regulation, HR response, orthostatic function, exercise tolerance. Cite POTS/dysautonomia research.' },
  { id: 'pots', icon: 'standing', title: 'POTS/Orthostatic Patterns', desc: 'Orthostatic events and POTS severity.', sections: ['orthostatic', 'rhr', 'bp', 'symptoms', 'cycle'], focus: 'Examine orthostatic responses and POTS-related patterns.', context: 'POTS indicators: HR increase >30 bpm standing; asymmetric perfusion.', instructions: 'POTS severity, tolerance trends, triggers, recovery time. Cite POTS research; medication suggestions need a specialist.' },
  { id: 'mcas', icon: 'cell', title: 'MCAS Pattern Analysis', desc: 'Histamine reactions and MCAS symptom patterns.', sections: ['symptoms', 'triggers', 'digestion', 'meds', 'scores'], focus: 'Identify mast cell activation patterns and triggers.', instructions: 'Reaction frequency/severity, triggers, and any treatment effectiveness visible in the data. Discuss MCAS research; prescriptions need physician guidance.' },
  { id: 'crash', icon: 'trendDown', title: 'Crash Pattern Analysis', desc: 'What precedes crashes and how to prevent them.', sections: ['scores', 'hrv', 'activities', 'pacing', 'triggers', 'symptoms', 'sleep', 'cycle'], focus: 'Identify what precedes crashes and how to prevent them.', instructions: 'Crash precipitants, warning signs, recovery time, prevention. Cite PEM/pacing research.' },
  { id: 'bestdays', icon: 'star', title: 'Best Days Analysis', desc: 'What made your best days work.', sections: ['scores', 'sleep', 'triggers', 'activities', 'hrv', 'cleanDays'], focus: 'Determine what made the best days possible and how to replicate them.', instructions: 'Common factors, replicable conditions, a best-day formula. Focus on actionable insights.' },
  { id: 'longcovid', icon: 'virus', title: 'Long COVID Recovery Insights', desc: 'Where you are vs research benchmarks.', sections: ['scores', 'hrv', 'symptoms', 'rhr', 'sleep', 'activities'], focus: 'Position within long COVID recovery research and benchmarks.', instructions: 'Position in spectrum, comparison to trajectories, outlook. Heavily cite 2023–2026 research.' },
  { id: 'doctor', icon: 'clipboard', title: 'Medical Summary For Doctor', desc: 'A print-ready clinical document (PDF) with your data in tables, ready to share with your doctor.', sections: ['hrv', 'bp', 'rhr', 'sleep', 'symptoms', 'digestion', 'orthostatic', 'meds', 'supplements', 'pacing', 'scores'], focus: 'Generate a structured medical summary suitable for sharing with providers.', instructions: 'Summarize recent metrics/trends, persisting symptoms, and notable concerns from the data, plus questions for a physician. Professional tone; do not assert diagnoses not present in the data.' },
];

/**
 * The three AI reports that write something a person USES rather than an
 * analysis they read: a script for an appointment, a look back at what led up
 * to each crash, and a plain statement of what the illness costs them day to
 * day. Offered beside the original three in the AI report list (Insights sheet
 * and Report tab), built through `buildPrompt` like every other card.
 *
 * What they deliberately do NOT do is the Insights tab's job: none of them asks
 * the AI to find what is linked to what, because the on-device engine answers
 * that with corrections an AI reading raw rows will not apply.
 */
export const APPOINTMENT_CARD: ReportCard = {
  ownStructure: true,
  id: 'appointment', icon: 'stethoscope', title: 'Prepare For My Appointment', desc: 'Questions to ask, what to lead with, and which kind of doctor may help.',
  sections: ['scores', 'hrv', 'bp', 'rhr', 'orthostatic', 'sleep', 'symptoms', 'triggers', 'digestion', 'meds', 'supplements', 'pacing', 'cycle'],
  focus: 'Help this person prepare for an upcoming medical appointment so they leave having said what matters and asked what they needed to.',
  instructions: `Start by asking me two short questions and wait for my answers before writing anything else: (1) what kind of doctor or clinician I am seeing (for example primary care, cardiology, neurology, an autonomic or POTS clinic, allergy and immunology, gastroenterology, sleep medicine, rheumatology, or I do not know yet), and (2) what I most want out of this visit.

If I do not know which kind of doctor to see, suggest the one to three specialties whose territory my logged data most clearly falls into, and say which numbers or patterns point there (for example a sustained heart rate rise on standing points toward cardiology, electrophysiology or an autonomic clinic; flushing, hives and food or heat reactions toward allergy and immunology; persistent gut symptoms toward gastroenterology; disrupted sleep toward sleep medicine). Present this as "worth asking your primary care doctor about a referral to", never as a diagnosis, and say plainly that a primary care doctor is a reasonable first stop when unsure.

Then produce, tailored to that doctor:
1. OPENING STATEMENT: three or four sentences I can say in the first minute, covering what is happening, for how long, and what has changed, using my real numbers.
2. TOP CONCERNS: my three most important issues in priority order, each with the one or two numbers from my log that show it.
3. QUESTIONS TO ASK: eight to twelve specific questions grounded in my data, including questions about tests that might be appropriate for this specialty. Phrase them as my questions, not as instructions to the doctor.
4. NUMBERS TO HAVE READY: a short table of the measurements this kind of doctor is most likely to ask about (for example stand test results, blood pressure, resting heart rate, medication names and doses), with dates.
5. WHAT TO BRING: a short checklist.
Keep the whole thing short enough to read in the waiting room. Do not suggest starting, stopping or changing any medication or supplement; if one seems relevant, turn it into a question for the doctor.`,
};

export const CRASH_CARD: ReportCard = {
  ownStructure: true,
  id: 'crashReview', icon: 'trendDown', title: 'Crash Analysis', desc: 'What the days before each crash had in common.',
  sections: ['scores', 'hrv', 'rhr', 'sleep', 'activities', 'pacing', 'triggers', 'symptoms', 'orthostatic', 'cycle'],
  focus: 'Look back at each crash (a stretch of clearly worse days, by score, symptoms or both) and describe what the days leading up to it held.',
  context: 'Post-exertional malaise (PEM) commonly arrives 24 to 72 hours after the exertion that caused it, sometimes later. The day before a crash is often NOT where its cause sits.',
  instructions: `1. CRASHES FOUND: list each crash you can identify in the data with its dates, how deep it went (scores, symptoms) and how long recovery took. If none are clear, say so and stop.
2. THE LEAD-UP: for each crash, describe the three to five days BEFORE it began: activity and pacing spend against the budget, sleep, triggers, symptoms, HRV and resting heart rate, and cycle phase when present. Look first at 24 to 72 hours before onset, not only the day before.
3. WHAT THEY SHARE: describe anything that recurs across several lead-ups, saying how many of the crashes it appears before. With fewer than three crashes, say that this is too few to call a pattern.
4. EARLY WARNING SIGNS: any measurement that moved before the person felt the crash (for example HRV falling or resting heart rate rising a day or two early).
5. WHAT TO TRY: two to four practical pacing suggestions that follow from what the data shows, framed as things to try and watch, not as rules.
Describe what happened before each crash; do not claim any one thing caused it. Where the data is thin, say so.`,
};

export const IMPACT_CARD: ReportCard = {
  ownStructure: true,
  id: 'impact', icon: 'user', title: 'Impact Statement', desc: 'What daily life costs, in writing, for work, school or a disability application.',
  sections: ['scores', 'symptoms', 'activities', 'pacing', 'sleep', 'orthostatic', 'rhr', 'meds', 'cycle'],
  focus: 'Write a factual statement of how this person\'s health affects their daily functioning, built only from what they logged.',
  instructions: `Start by asking me who the statement is for (an employer or workplace adjustment request, a school or university, a disability or insurance application, a doctor writing a supporting letter, or something else) and wait for my answer, then write it for that reader.

Write in the first person, in plain language, under these headings:
1. MY CONDITION IN BRIEF: one short paragraph. Name a diagnosis only if it appears in my notes; otherwise describe the symptoms.
2. HOW OFTEN I AM AFFECTED: counts from the log, such as how many days in the period were bad, how many days each main symptom was logged, and how often I crashed and how long recovery took.
3. WHAT I CAN AND CANNOT DO: what a typical day allows, using the pacing budget and measured activity (for example how many minutes of effort a day I can usually manage, and what happens after I exceed it), and how standing, sleep and symptoms limit me.
4. HOW IT VARIES: how unpredictable good and bad days are, since that matters as much as the average.
5. WHAT HELPS: adjustments that would let me do more, grounded in the patterns above (for example rest breaks, seated work, flexible hours, remote work).
6. ABOUT THIS DATA: one sentence that this is self-tracked with consumer devices over the stated period.
Use only what is in the data. Never exaggerate, never minimize, never invent a limitation that was not logged, and give the actual numbers so a reader can check them. No medical advice.`,
};

/** Every data section, in a stable order — used by the "Data export only" item. */
const ALL_SECTION_KEYS = ['scores', 'hrv', 'bp', 'rhr', 'sleep', 'orthostatic', 'activities', 'triggers', 'meds', 'supplements', 'symptoms', 'digestion', 'pacing', 'cycle', 'cleanDays', 'notes'];

/* ---------- all-time rollup ---------- */

/** Metrics summarised per month, in the order they appear on the line. */
const ROLLUP_METRICS: TrendMetricId[] = [
  'score', 'rmssd', 'sdnn', 'restingHr', 'sys', 'dia', 'sleepDuration', 'sleepingHr', 'waterIntake',
  'saltIntake', 'bmCount', 'stoolForm',
];
/** Metrics whose month value is a TOTAL rather than a median. */
const ROLLUP_TOTALS: TrendMetricId[] = ['symptomLoad', 'cleanDays'];

/**
 * Split an all-time key range into the recent stretch that keeps per-day detail
 * and the older stretch that gets rolled up.
 */
export function splitAllTime(keys: string[]): { older: string[]; recent: string[] } {
  if (keys.length <= ALL_TIME_DETAIL_DAYS) return { older: [], recent: keys };
  const cut = keys.length - ALL_TIME_DETAIL_DAYS;
  return { older: keys.slice(0, cut), recent: keys.slice(cut) };
}

/**
 * One line per calendar month: how much was logged and where the numbers sat.
 *
 * Medians rather than means, and computed through `metricSeries` and the trend
 * registry rather than by hand, so a month in this summary is aggregated exactly
 * the way the same month would be anywhere else in the app. A summary that
 * disagreed with the charts would be worse than no summary.
 */
export function buildMonthlyRollup(state: AppState, ctx: ScoreContext, keys: string[]): string {
  if (!keys.length) return '';
  const months: string[] = [];
  const byMonth = new Map<string, string[]>();
  keys.forEach((k) => {
    const m = k.slice(0, 7);
    if (!byMonth.has(m)) { byMonth.set(m, []); months.push(m); }
    (byMonth.get(m) as string[]).push(k);
  });

  const lines = months.map((m) => {
    const mk = byMonth.get(m) as string[];
    const logged = mk.filter((k) => state.days[k] && entryCount(state.days, [k]) > 0).length;
    if (!logged) return '';
    const series = metricSeries(state.days, mk, [...ROLLUP_METRICS, ...ROLLUP_TOTALS], ctx);
    const parts: string[] = [`days logged: ${logged}`];
    ROLLUP_METRICS.forEach((id) => {
      const vals = (series[id] || []).filter((v): v is number => v != null);
      if (!vals.length) return;
      const def = TREND_METRICS[id];
      parts.push(`${def.label} ${def.fmt(trendMedian(vals))} ${def.unit} (n=${vals.length})`);
    });
    ROLLUP_TOTALS.forEach((id) => {
      const vals = (series[id] || []).filter((v): v is number => v != null);
      if (!vals.length) return;
      const def = TREND_METRICS[id];
      parts.push(`${def.label} ${Math.round(vals.reduce((s, v) => s + v, 0))} total`);
    });
    return `[${m}] ${parts.join(' | ')}`;
  }).filter(Boolean);

  if (!lines.length) return '';
  const first = months[0], last = months[months.length - 1];
  return `MONTHLY SUMMARY (${first} to ${last} — older data, condensed to one line per month; medians unless marked total):\n${lines.join('\n')}`;
}

/**
 * The data body for a report: the rollup for anything beyond
 * ALL_TIME_DETAIL_DAYS, then the per-day sections for the rest.
 *
 * Every builder goes through this so the three of them cannot disagree about
 * where the detail stops.
 */
function renderBody(state: AppState, ctx: ScoreContext, keys: string[], sections: string[], range: ReportRange): string {
  const render = makeSectionRenderer(state, ctx);
  if (range !== 'all') return render(keys, sections);
  const { older, recent } = splitAllTime(keys);
  const rollup = buildMonthlyRollup(state, ctx, older);
  const detail = render(recent, sections);
  if (!rollup) return detail;
  const from = recent.length ? recent[0] : keys[keys.length - 1];
  return `${rollup}\n\nDAY-BY-DAY DETAIL (from ${from} onward):\n\n${detail}`;
}

/**
 * Raw data export: just the rendered data sections for the period, with no
 * prompt framing (no persona, focus, or instructions) — the numbers only.
 */
export function buildDataExport(state: AppState, ctx: ScoreContext, range: ReportRange, currentKey: string): string {
  const { keys: allKeys, rangeText } = reportDateRange(range, currentKey, state.days);
  const keys = allKeys.filter((k) => state.days[k]).sort();
  return `DATA EXPORT\nSOURCE: Autonomic (autonomic.care), a personal health-tracking app for autonomic recovery\nPERIOD: ${rangeText}\n${profileBlock(state.profile)}\n${renderBody(state, ctx, keys, ALL_SECTION_KEYS, range)}`;
}

/**
 * Investigation prompt behind the Outlook downturn warning: the last two weeks
 * of every data section, the detected slide, and a structured ask to rank what
 * could explain the drop (oncoming sickness, triggers, overexertion, sleep,
 * protocol, stress) with evidence for and against each.
 */
export function buildDownturnPrompt(state: AppState, ctx: ScoreContext, dk: string, w: Downturn): { prompt: string; rangeText: string } {
  const DAYS = 14;
  const start = addDays(dk, -(DAYS - 1));
  const longFmt = (k: string) => dateFromKey(k).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  const rangeText = `Past ${DAYS} days (${longFmt(start)} to ${longFmt(dk)})`;
  const allKeys: string[] = [];
  for (let i = 0; i < DAYS; i++) allKeys.push(addDays(start, i));
  const keys = allKeys.filter((k) => state.days[k]);
  const render = makeSectionRenderer(state, ctx);

  const findings = w.factors.length
    ? w.factors.map((f) => `- ${f.label} (${f.value}): ${f.detail}`).join('\n')
    : '- Nothing found: no triggers, protocol breaks, heavy activity, or short sleep were logged in the slide window.';

  return {
    rangeText,
    prompt: `You are analyzing autonomic and recovery health data logged by a person using Autonomic (autonomic.care), a personal health-tracking app for autonomic recovery. Base every observation on the data provided below. Do not assume a diagnosis, age, sex, or medical history that is not present in the data.

Approach this analysis as an honest friend examining the data carefully - direct and accurate without unnecessary softening or cruelty.

REQUIREMENTS: Be concise, accurate, honest, specific (use actual numbers), research-grounded, and careful with recommendations (note doctor consultation for medications, therapeutic-dose supplements, or major protocol changes). Do not use em dashes anywhere in your response; use commas, colons, parentheses, or separate sentences instead.
${profileBlock(state.profile)}
SITUATION: The app's trend detection flagged a downturn ending ${longFmt(dk)}. The daily autonomic score fell about ${w.drop} points below its recent baseline over roughly ${w.spanDays} days (severity: ${w.severity === 'alert' ? 'high' : 'moderate'}). The app scanned the slide window and found:
${findings}

FOCUS: Work out what is most likely driving this drop. Examine ALL of the data below, not just the flagged window: compare the slide days against the earlier baseline days, and look for patterns the simple scan above cannot see (delayed trigger effects, cumulative load, circadian drift, subtle vital-sign shifts).

ANALYSIS REQUESTED:
1. THE SLIDE IN NUMBERS: Describe what actually changed across the slide days versus baseline: HRV (RMSSD, power, frequency balance), resting HR, BP, sleep, symptoms. Use the actual values.
2. CANDIDATE EXPLANATIONS, RANKED: Evaluate each hypothesis with the evidence for and against it from the data: (a) oncoming illness or infection; (b) trigger exposure, including delayed or cumulative effects from before the window; (c) overexertion or post-exertional response; (d) sleep debt or disrupted sleep; (e) protocol lapses; (f) stress or other unlogged load; (g) where a MENSTRUAL CYCLE section is present, cycle timing, judged against how far the score has dipped at the same point in past cycles. Name the most likely explanation and say how confident the data lets you be.
3. SICKNESS CHECK: Autonomic shifts often precede symptoms. State which specific markers in this data do or do not look like a prodromal illness pattern (for example rising resting and sleeping HR, falling HRV with no matching load, worsening despite clean behavior).
4. WHAT TO WATCH: The 2 or 3 measurements over the next 48 to 72 hours that would best confirm or rule out your leading explanation, with the thresholds that would change the verdict.
5. WHAT TO DO NOW: Concrete rest-first guidance for the next few days, sized to the severity above. Note explicitly when symptoms or readings would warrant contacting a doctor.

DATA FOR PERIOD (${rangeText}):

${render(keys, ['scores', 'hrv', 'rhr', 'bp', 'sleep', 'activities', 'triggers', 'meds', 'supplements', 'symptoms', 'digestion', 'orthostatic', 'cycle', 'cleanDays', 'notes'])}`,
  };
}

/**
 * Investigation prompt behind the STRAIN warning, the sibling of
 * buildDownturnPrompt above.
 *
 * The ask is a different one, and the difference is the whole point: the score
 * has NOT broken here, so the question is not "what explains the drop" but "is
 * this the start of something, or is it noise". It therefore hands over a
 * longer window (the markers are compared against a six-week baseline, so a
 * fortnight would not contain the comparison the app made) and asks explicitly
 * for the case AGAINST the flag as well as for it.
 */
export function buildStrainPrompt(state: AppState, ctx: ScoreContext, dk: string, w: Strain): { prompt: string; rangeText: string } {
  const DAYS = 35;
  const start = addDays(dk, -(DAYS - 1));
  const longFmt = (k: string) => dateFromKey(k).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  const rangeText = `Past ${DAYS} days (${longFmt(start)} to ${longFmt(dk)})`;
  const allKeys: string[] = [];
  for (let i = 0; i < DAYS; i++) allKeys.push(addDays(start, i));
  const keys = allKeys.filter((k) => state.days[k]);
  const render = makeSectionRenderer(state, ctx);

  const findings = w.signals.map((f) => `- ${f.label} (${f.value}): ${f.detail}`).join('\n');

  return {
    rangeText,
    prompt: `You are analyzing autonomic and recovery health data logged by a person using Autonomic (autonomic.care), a personal health-tracking app for autonomic recovery. Base every observation on the data provided below. Do not assume a diagnosis, age, sex, or medical history that is not present in the data.

Approach this analysis as an honest friend examining the data carefully - direct and accurate without unnecessary softening or cruelty.

REQUIREMENTS: Be concise, accurate, honest, specific (use actual numbers), research-grounded, and careful with recommendations (note doctor consultation for medications, therapeutic-dose supplements, or major protocol changes). Do not use em dashes anywhere in your response; use commas, colons, parentheses, or separate sentences instead.
${profileBlock(state.profile)}
SITUATION: The daily autonomic score has NOT fallen, but the app flagged early signs of strain on ${longFmt(dk)} (severity: ${w.severity === 'alert' ? 'high' : 'moderate'}). It compared the last ${STRAIN_RECENT_DAYS} days against the six weeks before them, using medians on each side, and found these markers moved away from this person's own baseline:
${findings}

FOCUS: Decide whether this is the early phase of a real decline or ordinary variation. Weigh the evidence both ways and say which it is.

ANALYSIS REQUESTED:
1. VERDICT FIRST: Is this a genuine early warning or noise? Give the single most likely reading of it and how confident the data supports being.
2. THE CASE FOR: Which of the flagged markers are corroborated elsewhere in the data (HRV, resting and sleeping HR, BP, sleep duration and quality, symptoms, standing responses), and what pattern do they form together.
3. THE CASE AGAINST: What in the data argues this is normal variation: sparse readings, a single outlier session, a known one-off exposure, measurement conditions, or a marker that has swung this far before without anything following.
4. LIKELY DRIVERS, RANKED: Evaluate accumulated load or post-exertional response, oncoming illness, sleep debt, dehydration or low blood volume, trigger exposure, and stress. Use the actual numbers and dates.
5. WHAT TO WATCH: The 2 or 3 measurements over the next 48 to 72 hours that would confirm or clear this, with the specific values that would change the verdict.
6. WHAT TO DO NOW: Concrete pacing guidance sized to the severity, aimed at preventing a crash rather than treating one. Note explicitly when readings or symptoms would warrant contacting a doctor.

DATA FOR PERIOD (${rangeText}):

${render(keys, ['scores', 'hrv', 'rhr', 'bp', 'sleep', 'activities', 'triggers', 'meds', 'supplements', 'symptoms', 'digestion', 'orthostatic', 'cycle', 'cleanDays', 'notes'])}`,
  };
}

/** Age in whole years from the profile birthday (never the raw date), or null. */
function profileAge(profile: AppState['profile']): number | null {
  if (!profile || !profile.birthday) return null;
  const b = new Date(profile.birthday);
  if (isNaN(b.getTime())) return null;
  const now = new Date();
  let a = now.getFullYear() - b.getFullYear();
  if (now.getMonth() < b.getMonth() || (now.getMonth() === b.getMonth() && now.getDate() < b.getDate())) a--;
  return a >= 0 && a < 130 ? a : null;
}

/**
 * The self-entered profile as one prompt line ("Age: 35 | Sex: Male"), or ''
 * when nothing is filled in. Every prompt tells the model not to ASSUME an age
 * or sex, so each one that has them must actually SAY them, or a model reading
 * RMSSD 24 cannot know it belongs to a 60-year-old. Age only, never the date.
 */
export function profileLine(profile: AppState['profile']): string {
  const age = profileAge(profile);
  return [
    age != null ? `Age: ${age}` : '',
    profile && profile.sex ? `Sex: ${profile.sex}` : '',
    // Without this a model reads a paced floor as a resting rate that never settles.
    profile && profile.pacemaker ? 'Has a pacemaker (its lower rate sets a heart-rate floor; resting and overnight HR are not graded)' : '',
    // Without this a model reads a CPAP user's many brief wakes as broken sleep.
    profile && profile.cpap ? `Uses a CPAP (brief wakes are expected; a night counts as interrupted only past ${CPAP_INTERRUPTED_AWAKE_MIN} min awake)` : '',
  ].filter(Boolean).join(' | ');
}

/** `profileLine` as a prompt block, with the blank lines around it; '' if empty. */
export function profileBlock(profile: AppState['profile']): string {
  const who = profileLine(profile);
  return who ? `\nPROFILE (self-entered): ${who}\n` : '';
}

/** Human label for an entry's capture source (device name wins when stamped). */
const CAPTURE_SOURCE: Record<string, string> = { polar: 'Bluetooth heart-rate strap', watch: 'Apple Watch', garmin: 'Garmin watch', camera: 'Phone-camera PPG', manual: 'Manual entry', health: 'Imported from the platform health store' };
const sourceLine = (r: Entry): string | null => (r.sourceName as string) || (r.source ? CAPTURE_SOURCE[r.source as string] : null);

/**
 * Single-event insight prompt behind "Get AI Insights" on the POTS deep dives
 * (orthostatic episode + guided stand test): every recorded field of the one
 * event, the HR trace when captured (downsampled), and the recent orthostatic
 * history for trend context, with a structured ask to judge the event against
 * the POTS-range criteria and explain what the response pattern suggests.
 */
export function buildEventInsightPrompt(
  days: DaysMap, profile: AppState['profile'], r: Entry, dk: string,
  hrCurve?: { t: number; bpm: number }[] | null,
): { prompt: string; rangeText: string } {
  const isTest = r.type === 'standTest';
  const longFmt = (k: string) => dateFromKey(k).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  const rangeText = `${longFmt(dk)}${r.time ? ' · ' + fmtTime12(r.time as string) : ''}`;
  const signed = (v: number) => (v > 0 ? `+${v}` : String(v));
  const line = (label: string, v: unknown, unit = '') => (v == null || v === '' ? null : `${label}: ${v}${unit}`);
  const source = sourceLine(r);

  // Blood pressure typed in during the test (a strap test's optional cuff
  // readings, or alongside a hand-entered test's heart rate).
  const typedRows = isTest ? standReadingRows(r) : [];
  const handTyped = Array.isArray(r.standReadings) && r.standReadings.length > 0;
  const hasBp = isTest && (r.restSys != null || (Array.isArray(r.standBp) && r.standBp.length > 0)
    || (handTyped && (r.standReadings as { sys?: number }[]).some((x) => x.sys != null)));

  let lines: (string | null)[];
  if (isTest) {
    const peakDelta = numOr(r.peakDelta), sustained = numOr(r.sustainedDelta);
    lines = [
      line('Supine baseline HR (last two minutes lying down)', numOr(r.baselineHr), ' bpm'),
      line('Peak standing HR', numOr(r.peakHr), ' bpm'),
      line('Largest single rise above baseline (peak delta)', peakDelta != null ? signed(peakDelta) : null, ' bpm'),
      line('Sustained rise (final-minute standing average vs baseline)', sustained != null ? signed(sustained) : null, ' bpm'),
      `App flag - sustained rise of 30 bpm or more: ${r.metThreshold ? 'Yes' : 'No'}`,
      line('Max HR reached during the test', numOr(r.maxHrReached), ' bpm'),
      r.endedEarly ? 'The test was ended early' : null,
      r.baselineUnstable ? 'Short resting phase: the baseline may be unreliable' : null,
      typedRows.length
        ? (handTyped
          ? `Readings entered by hand (heart rate, with blood pressure where given): ${typedRows.map((x) => `${x.label} ${x.value.replace(' · ', ', BP ')}`).join('; ')}`
          : `Blood pressure entered during the test (mmHg, from the user's own cuff): ${typedRows.map((x) => `${x.label} ${x.value.replace(' mmHg', '')}`).join('; ')}`)
        : null,
      line('Capture source', source),
      line('User note', r.note),
    ];
  } else {
    const before = numOr(r.beforeHr), after = numOr(r.afterHr), min1 = numOr(r.hr1min);
    const maxDelta = orthoMaxDelta(r, hrCurve && hrCurve.length >= 2 ? hrCurve : null);
    const rec = after != null && min1 != null ? min1 - after : null;
    lines = [
      line('Transition', (rv(r, 'transition') as string) ?? 'Position change'),
      line('HR before (pre-episode baseline)', before, ' bpm'),
      line('HR during the episode', after, ' bpm'),
      line('HR one minute after', min1, ' bpm'),
      line('Max change from baseline', maxDelta != null ? signed(maxDelta) : null, ' bpm'),
      line('Recovery delta (HR at one minute vs during; negative means it settled back down)', rec != null ? signed(rec) : null, ' bpm'),
      line('Capture source', source),
      line('User note', r.note),
    ];
  }

  // The per-second HR trace, thinned to ~150 points so the prompt stays small.
  let curveBlock = '';
  if (hrCurve && hrCurve.length >= 2) {
    const step = Math.max(1, Math.ceil(hrCurve.length / 150));
    const pts = hrCurve.filter((_, i) => i % step === 0).map((s) => `${Math.round(s.t)}s:${s.bpm}`).join(', ');
    const markers = (isTest
      ? [line('Stood up at', numOr(r.standAt), 's')]
      : [line('Episode began at', numOr(r.transitionAt), 's'), line('Transition completed at', numOr(r.completedAt), 's')]
    ).filter(Boolean).join(' | ');
    curveBlock = `\n\nHEART-RATE TRACE (seconds from start : bpm${step > 1 ? `, showing 1 of every ${step} samples` : ''}; total length ${Math.round(hrCurve[hrCurve.length - 1].t)}s):\n${markers ? markers + '\n' : ''}${pts}`;
  }

  // Same-kind results from the surrounding month, so one event is never read
  // in isolation (trends matter more than any single episode).
  const HIST_DAYS = 30;
  const histKeys: string[] = [];
  for (let i = 0; i < HIST_DAYS; i++) histKeys.push(addDays(dk, -(HIST_DAYS - 1) + i));
  const hist = secOrthostatic(days, histKeys.filter((k) => days[k]));

  const who = profileLine(profile);
  const eventName = isTest
    ? 'guided POTS stand test (a timed lie-then-stand heart-rate test)'
    : 'orthostatic episode (a logged heart-rate event around a position change)';

  return {
    rangeText,
    prompt: `You are analyzing a single ${eventName} recorded on ${rangeText} by a person using Autonomic (autonomic.care), a personal health-tracking app for autonomic recovery. Base every observation on the data provided below. Do not assume a diagnosis or medical history that is not present in the data.

Approach this as an honest friend examining the data carefully - direct and accurate without unnecessary softening or cruelty.

REQUIREMENTS: Be concise, accurate, honest, specific (use actual numbers), research-grounded, and careful with recommendations (note doctor consultation for medications, therapeutic-dose supplements, or major protocol changes). Do not use em dashes anywhere in your response; use commas, colons, parentheses, or separate sentences instead.

REFERENCE CRITERIA: The common adult POTS-range criterion is a sustained heart-rate rise of 30 bpm or more (40 or more for ages 12 to 19) within 10 minutes of standing, without the blood-pressure drop that defines orthostatic hypotension. ${hasBp
    ? 'Blood pressure was entered during this test (see EVENT DATA). Orthostatic hypotension is classically a sustained drop of 20 mmHg or more systolic, or 10 mmHg or more diastolic, within 3 minutes of standing. Judge the readings against that, keeping in mind they were taken only at the times listed, so a drop that happened and recovered between them would not be captured, and home cuff readings carry their own error.'
    : 'This capture is heart-rate only: it contains no blood-pressure data, so orthostatic hypotension can be neither confirmed nor ruled out here.'} A single event is a data point, not a diagnosis; trends across repeated events under similar conditions matter most.
${who ? `\nPROFILE (self-entered): ${who}\n` : ''}
EVENT DATA:
${lines.filter(Boolean).join('\n')}${curveBlock}

RECENT ORTHOSTATIC HISTORY (past 30 days, includes this event):
${hist}

ANALYSIS REQUESTED:
1. THE EVENT IN NUMBERS: Walk through what was recorded: baseline, the rise, the peak, and how the heart rate settled. Use the actual values.
2. CRITERIA CHECK: State clearly whether this ${isTest ? 'test' : 'episode'} meets, approaches, or stays below the POTS-range criterion above, and exactly what a single ${hasBp ? 'result' : 'heart-rate-only result'} can and cannot establish.${hasBp ? ' Include what the blood pressure readings show: how they moved from lying down to standing, and whether they suggest orthostatic hypotension at the times measured.' : ''}
3. RESPONSE PATTERN: What the shape of the response suggests (speed of the rise, peak timing, whether and how quickly it settled, and the trace shape if provided). Also weigh benign or situational explanations worth considering, such as deconditioning, dehydration, heat, a recent meal, anxiety, illness, or medication effects.
4. TREND: Compare this event against the recent history above. Is the response better, worse, or consistent, and what does the pattern across events suggest?
5. WHAT TO DO NEXT: How to repeat the measurement under similar conditions for a fair comparison, what context is worth logging alongside it, and which specific findings here would be worth bringing to a doctor.

End your response by reminding the user that this is not a medical diagnosis, and that they should talk with their doctor if they are concerned or if symptoms persist or worsen.`,
  };
}

/** "Label: value" parts for any reading, straight from its registry field
 *  schema — shared by the generic single-reading prompt and its history. */
function genericReadingParts(r: Entry): string[] {
  const parts: string[] = [];
  entryFields(READING_TYPES[r.type]).forEach((f) => {
    if (isDivider(f) || f.type === 'time' || f.key === 'note') return;
    if (f.type === 'check') { if (r[f.key!]) parts.push(f.label!); return; }
    const v = rv(r, f.key!);
    if (v != null) parts.push(`${f.label}: ${v}${f.unit ? ' ' + f.unit : ''}`);
  });
  return parts;
}

/** Per-type framing for the single-reading prompt below. */
const READING_INSIGHT: Record<string, { kind: string; histTitle: string; reference?: string }> = {
  hrv: {
    kind: 'baseline HRV (heart-rate variability) reading, taken breathing naturally',
    histTitle: 'HRV',
    reference: 'REFERENCE NOTES: RMSSD and pNN50 reflect vagal (parasympathetic) tone; SDNN reflects overall variability. The LF (baroreflex) peak is typically targeted around 0.08 to 0.10 Hz. Paced breathing concentrates power in the LF band by design, so training (paced 4/6) readings read differently from baseline ones. HRV is highly individual: comparison against this person\'s own recent readings matters more than population norms.',
  },
  bp: {
    kind: 'blood-pressure reading',
    histTitle: 'BLOOD PRESSURE',
    reference: 'REFERENCE NOTES: The derived indexes are computed by the app from this reading: MAP (diastolic plus a third of pulse pressure), pulse pressure (systolic minus diastolic), Kerdo vegetative index (positive suggests sympathetic dominance, negative parasympathetic), Robinson index (systolic x pulse / 100, a proxy for myocardial oxygen demand), BCE (pulse pressure x pulse, a circulation-strain marker), and the Kvas endurance coefficient (pulse x 10 / pulse pressure; around 16 is typical).',
  },
  restingHr: {
    kind: 'resting-heart-rate reading',
    histTitle: 'RESTING HEART RATE',
    reference: 'REFERENCE NOTES: Resting heart rate depends on position (laying reads lower than sitting), so weigh the recorded position. A gradually falling resting HR usually accompanies improving autonomic recovery; a sustained unexplained rise alongside symptoms deserves attention.',
  },
};
READING_INSIGHT.breathHrv = { ...READING_INSIGHT.hrv, kind: 'training HRV reading, taken at paced 4/6 (resonance) breathing' };

/**
 * Single-reading insight prompt behind "Get AI Insights on this reading" on
 * the reading summaries (HRV, blood pressure, resting HR, and any other
 * reading type; the POTS deep dives use buildEventInsightPrompt instead):
 * every recorded field plus the app-derived values, the artifact-corrected RR
 * trace when one was captured (thinned), and the recent same-type history so
 * one reading is never read in isolation.
 */
export function buildReadingInsightPrompt(
  days: DaysMap, profile: AppState['profile'], ctx: ScoreContext, r: Entry, dk: string,
  rr?: number[] | null,
): { prompt: string; rangeText: string } {
  const longFmt = (k: string) => dateFromKey(k).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  const rangeText = `${longFmt(dk)}${r.time ? ' · ' + fmtTime12(r.time as string) : ''}`;
  const line = (label: string, v: unknown, unit = '') => (v == null || v === '' ? null : `${label}: ${v}${unit}`);
  const meta = READING_INSIGHT[r.type] || { kind: `${READING_TYPES[r.type]?.label ?? r.type} reading`, histTitle: (READING_TYPES[r.type]?.label ?? r.type).toUpperCase() };
  const isHrv = r.type === 'hrv' || r.type === 'breathHrv';

  let lines: (string | null)[];
  if (isHrv) {
    const { score } = hrvComposite(r, ctx);
    const vlf = numOr(r.vlowPower), lf = numOr(r.lowPower), hf = numOr(r.highPower);
    const total = [vlf, lf, hf].some((v) => v != null) ? [vlf, lf, hf].reduce((a, b) => a! + (b || 0), 0) : null;
    const lfhf = lf != null && hf != null && hf !== 0 ? (lf / hf).toFixed(2) : null;
    lines = [
      r.type === 'breathHrv' ? line('Breathing style', r.style) : null,
      line('Reading type', r.period),
      line('Capture source', sourceLine(r)),
      line('HR', numOr(r.type === 'breathHrv' ? r.hr : r.avgHr), ' bpm'),
      line('App composite HRV score for this reading', score, '/100'),
      line('SDNN', numOr(r.sdnn), ' ms'),
      line('RMSSD', numOr(r.rmssd), ' ms'),
      line('pNN50', numOr(r.pnn50), '%'),
      line('Mean RR', numOr(r.meanRr), ' ms'),
      line('MxDMn', numOr(r.mxdmn), ' s'),
      line('Mode', numOr(r.mode), ' ms'),
      line('AMo50', numOr(r.amo50), '%'),
      line('CV', numOr(r.cv), '%'),
      line('PNS index', numOr(r.pns)),
      line('SNS index', numOr(r.sns)),
      line('Stress index', numOr(r.stressIndex)),
      line('Total power', total != null ? Math.round(total) : null, ' ms²'),
      line('VLF power', vlf, ' ms²'),
      line('LF power', lf, ' ms²'),
      line('HF power', hf, ' ms²'),
      line('LF/HF ratio', lfhf),
      line('LF peak', numOr(r.lfPeak), ' Hz'),
      line('HF peak', numOr(r.hfPeak), ' Hz'),
      line('User note', r.note),
    ];
  } else if (r.type === 'bp') {
    const sys = numOr(r.sys), dia = numOr(r.dia), pulse = numOr(r.pulse);
    lines = [
      line('Blood pressure', sys != null || dia != null ? `${sys ?? '-'}/${dia ?? '-'}` : null, ' mmHg'),
      line('Pulse', pulse, ' bpm'),
      line('Reading type', r.period),
      sys != null && dia != null ? line('MAP (mean arterial pressure)', fmtNum(bpMap(r)), ' mmHg') : null,
      sys != null && dia != null ? line('Pulse pressure', fmtNum(bpPP(r)), ' mmHg') : null,
      dia != null && pulse != null ? line('Kerdo index', fmtNum(bpKerdo(r))) : null,
      sys != null && pulse != null ? line('Robinson index', fmtNum(bpRobinson(r))) : null,
      sys != null && dia != null && pulse != null ? line('BCE index', fmtNum(bpBce(r))) : null,
      sys != null && dia != null && pulse != null ? line('Kvas coefficient', fmtNum(bpKvas(r))) : null,
      line('User note', r.note),
    ];
  } else if (r.type === 'restingHr') {
    lines = [
      line('Resting HR', numOr(r.hr), ' bpm'),
      line('Position', (r.position as string) || 'Laying'),
      line('User note', r.note),
    ];
  } else {
    lines = [...genericReadingParts(r), line('User note', r.note)];
  }

  // The cleaned beat-to-beat series, thinned to ~200 values so the prompt
  // stays small while keeping the shape of the tachogram.
  let rrBlock = '';
  if (isHrv && rr && rr.length >= 8) {
    const step = Math.max(1, Math.ceil(rr.length / 200));
    const pts = rr.filter((_, i) => i % step === 0).map((v) => Math.round(v)).join(', ');
    rrBlock = `\n\nBEAT-TO-BEAT (RR) INTERVALS (artifact-corrected, in ms, in order${step > 1 ? `; showing 1 of every ${step} of ${rr.length} intervals` : ''}):\n${pts}`;
  }

  // Same-type readings from the surrounding month, so one reading is never
  // read in isolation (trends matter more than any single reading).
  const HIST_DAYS = 30;
  const histKeys: string[] = [];
  for (let i = 0; i < HIST_DAYS; i++) histKeys.push(addDays(dk, -(HIST_DAYS - 1) + i));
  const keys = histKeys.filter((k) => days[k]);
  const hist = isHrv ? secHRV(days, keys)
    : r.type === 'bp' ? secBP(days, keys)
    : r.type === 'restingHr' ? secRHR(days, keys)
    : orNone(eachEntry(days, keys, (d, k) => (d.readings || []).filter((x) => x.type === r.type).map((x) => { const parts = genericReadingParts(x); return `${stamp(k, x.time as string)} ${READING_TYPES[x.type]?.label ?? x.type}${parts.length ? ' | ' + parts.join(' | ') : ''}${noteSuffix(x)}`; })));

  const who = profileLine(profile);

  return {
    rangeText,
    prompt: `You are analyzing a single ${meta.kind} recorded on ${rangeText} by a person using Autonomic (autonomic.care), a personal health-tracking app for autonomic recovery. Base every observation on the data provided below. Do not assume a diagnosis or medical history that is not present in the data.

Approach this as an honest friend examining the data carefully - direct and accurate without unnecessary softening or cruelty.

REQUIREMENTS: Be concise, accurate, honest, specific (use actual numbers), research-grounded, and careful with recommendations (note doctor consultation for medications, therapeutic-dose supplements, or major protocol changes). Do not use em dashes anywhere in your response; use commas, colons, parentheses, or separate sentences instead.
${meta.reference ? `\n${meta.reference}\n` : ''}
A single reading is a data point, not a diagnosis; trends across readings taken under similar conditions matter most.
${who ? `\nPROFILE (self-entered): ${who}\n` : ''}
READING DATA:
${lines.filter(Boolean).join('\n')}${rrBlock}

RECENT ${meta.histTitle} HISTORY (past 30 days, includes this reading):
${hist}

ANALYSIS REQUESTED:
1. THE READING IN NUMBERS: Walk through what was recorded and what stands out. Use the actual values.
2. INTERPRETATION: What this reading suggests about the current autonomic and cardiovascular state, and how confident a single reading lets you be.
3. CONTEXT AND CONFOUNDERS: Benign or situational explanations worth considering, such as time of day, measurement conditions, hydration, a recent meal, caffeine, stress, poor sleep, illness, or medication effects.
4. TREND: Compare this reading against the recent history above. Is it better, worse, or consistent, and what does the pattern suggest?
5. WHAT TO DO NEXT: How to take comparable readings for a fair trend, what context is worth logging alongside them, and which specific findings here, if any, would be worth bringing to a doctor.

End your response by reminding the user that this is not a medical diagnosis, and that they should talk with their doctor if they are concerned or if symptoms persist or worsen.`,
  };
}

/**
 * Single-workout insight prompt behind "Get AI Insights on this workout" on
 * the imported-workout report: the workout's fields plus derived pace and
 * curve-filled HR stats, time in the estimated exercise zones, the full HR
 * trace (thinned), and the recent activity history for training-load context.
 */
export function buildWorkoutInsightPrompt(
  days: DaysMap, profile: AppState['profile'], custom: CustomTypes | undefined, r: Entry, dk: string,
  hrCurve?: { t: number; bpm: number }[] | null,
): { prompt: string; rangeText: string } {
  const longFmt = (k: string) => dateFromKey(k).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  const rangeText = `${longFmt(dk)}${r.time ? ' · ' + fmtTime12(r.time as string) : ''}`;
  const line = (label: string, v: unknown, unit = '') => (v == null || v === '' ? null : `${label}: ${v}${unit}`);
  const def = custom?.activities?.[r.type] || ACTIVITY_TYPES[r.type];
  const label = def?.label || r.type;
  const curve = hrCurve && hrCurve.length >= 2 ? hrCurve : null;

  // HR stats prefer the imported fields; a trace with missing fields fills in
  // (same rule as the workout report itself).
  const bpms = curve ? curve.map((s) => s.bpm) : null;
  const avg = numOr(r.avgHr) ?? (bpms ? Math.round(bpms.reduce((s, v) => s + v, 0) / bpms.length) : null);
  const lo = numOr(r.minHr) ?? (bpms ? Math.min(...bpms) : null);
  const hi = numOr(r.maxHr) ?? (bpms ? Math.max(...bpms) : null);
  const duration = numOr(r.duration), distance = numOr(r.distance);
  // "10:24 /mi", with the same plausibility guard as the report.
  const pace = duration != null && distance != null ? paceStr(duration, distance) : null;

  // Any other filled fields the type defines (resistance, intervals notes, …),
  // beyond the ones already rendered above.
  const covered = new Set(['duration', 'distance', 'avgHr', 'minHr', 'maxHr', 'note']);
  const extras: string[] = [];
  entryFields(def).forEach((f) => {
    if (isDivider(f) || f.type === 'time' || !f.key || covered.has(f.key)) return;
    if (f.type === 'check') { if (r[f.key]) extras.push(f.label!); return; }
    const v = rv(r, f.key);
    if (v != null) extras.push(`${f.label}: ${fieldShown(f.unit, v)}${f.unit ? ' ' + fieldUnit(f.unit) : ''}`);
  });

  const lines = [
    line('Workout type', label),
    line('Capture source', sourceLine(r)),
    line('Duration', duration, ' min'),
    line('Distance', distNum(distance), ` ${distUnit()}`),
    line('Pace', pace),
    line('Avg HR', avg, ' bpm'),
    line('Min HR', lo, ' bpm'),
    line('Max HR', hi, ' bpm'),
    ...extras,
    line('User note', r.note),
  ];

  // Time in the five %-of-max zones, when an age gives us a max to anchor on.
  const age = profileAge(profile);
  const hrMax = estimatedHrMax(age, profile ? profile.sex : null);
  let zoneBlock = '';
  if (curve && hrMax != null) {
    const zones = hrZones(hrMax);
    const secs = timeInZones(curve, zones);
    const fmtSec = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);
    const rows = zones.map((z, i) => `Z${z.z} ${z.label} (${isFinite(z.to) ? `${z.from}–${z.to}` : `${z.from}+`} bpm): ${secs[i] > 0 ? fmtSec(secs[i]) : '-'}`);
    zoneBlock = `\n\nTIME IN EXERCISE ZONES (zones from an age-estimated max HR of ${hrMax} bpm, Tanaka 208 - 0.7 x age, or Gulati 206 - 0.88 x age for women; boundaries are approximate):\n${rows.join('\n')}`;
  }

  // The HR trace, thinned to ~150 points so the prompt stays small.
  let curveBlock = '';
  if (curve) {
    const step = Math.max(1, Math.ceil(curve.length / 150));
    const pts = curve.filter((_, i) => i % step === 0).map((s) => `${Math.round(s.t)}s:${s.bpm}`).join(', ');
    curveBlock = `\n\nHEART-RATE TRACE (seconds from start : bpm${step > 1 ? `, showing 1 of every ${step} samples` : ''}; total length ${Math.round(curve[curve.length - 1].t)}s; gaps mean sensor dropout):\n${pts}`;
  }

  // The surrounding month of activities, so effort is judged against the
  // recent training load rather than in isolation.
  const HIST_DAYS = 30;
  const histKeys: string[] = [];
  for (let i = 0; i < HIST_DAYS; i++) histKeys.push(addDays(dk, -(HIST_DAYS - 1) + i));
  const hist = secActivities(days, histKeys.filter((k) => days[k]), custom);

  const who = profileLine(profile);

  return {
    rangeText,
    prompt: `You are analyzing a single recorded workout (${label}) from ${rangeText}, imported from a health platform by a person using Autonomic (autonomic.care), a personal health-tracking app for autonomic recovery (dysautonomia, POTS, long COVID, ME/CFS style presentations). Base every observation on the data provided below. Do not assume a diagnosis, fitness level, or medical history that is not present in the data.

Approach this as an honest friend examining the data carefully - direct and accurate without unnecessary softening or cruelty.

REQUIREMENTS: Be concise, accurate, honest, specific (use actual numbers), research-grounded, and careful with recommendations (note doctor consultation for medications, therapeutic-dose supplements, or major protocol changes). Do not use em dashes anywhere in your response; use commas, colons, parentheses, or separate sentences instead.

CONTEXT: For people tracking autonomic recovery, exercise is a double-edged tool: appropriately dosed activity supports recovery, while overexertion can trigger post-exertional symptom flares (PEM) or crashes that show up hours to days later. Judge this workout with that lens, not a pure performance lens. A single workout is a data point; the pattern across sessions matters most.
${who ? `\nPROFILE (self-entered): ${who}\n` : ''}
WORKOUT DATA:
${lines.filter(Boolean).join('\n')}${zoneBlock}${curveBlock}

RECENT ACTIVITY HISTORY (past 30 days, includes this workout):
${hist}

ANALYSIS REQUESTED:
1. THE WORKOUT IN NUMBERS: Walk through what was recorded: duration, distance and pace if present, and how the heart rate behaved (where it sat, peaks, drift over the session, recovery between efforts if the trace shows any). Use the actual values.
2. EFFORT ASSESSMENT: Where the effort actually sat (zones if provided), whether the intensity looks light, moderate, or hard for this person's data, and any signs of cardiovascular strain such as upward HR drift at steady effort or a HR that looks high for the apparent workload.
3. AUTONOMIC LENS: What this session could mean for autonomic recovery: was the dose likely restorative or risky for post-exertional flare, and what confounders could color the numbers (heat, hydration, caffeine, stress, illness, terrain, or sensor dropout).
4. TREND: Compare this workout against the recent activity history above: frequency, intensity, and load progression. Is the pattern building sensibly, flat, or spiking?
5. WHAT TO DO NEXT: What to watch in the day or two after this workout (for example next-morning HRV, resting HR, and symptoms), what context is worth logging alongside workouts, and which findings here, if any, would be worth discussing with a doctor.

End your response by reminding the user that this is not a medical diagnosis, and that they should talk with their doctor if they are concerned or if symptoms persist or worsen.`,
  };
}

/**
 * The "Medical Summary For Doctor" report. Unlike the other cards this does not
 * route through universalHeader's "honest friend" persona: it asks the AI to
 * build a polished, print-ready clinical document (ideally a PDF artifact) that
 * a patient can hand to their physician, with the data laid out in scannable
 * tables. Neutral clinical tone, observations only, no diagnoses.
 */
export function buildDoctorPrompt(state: AppState, ctx: ScoreContext, range: ReportRange, currentKey: string): string {
  const { keys: allKeys, rangeText } = reportDateRange(range, currentKey, state.days);
  const keys = allKeys.filter((k) => state.days[k]).sort();
  const sections = ['scores', 'hrv', 'bp', 'rhr', 'orthostatic', 'sleep', 'symptoms', 'digestion', 'cycle', 'meds', 'supplements', 'pacing', 'notes'];
  const sparse = hasAnyData(state.days, keys) && entryCount(state.days, keys) < 4 ? '\nNOTE: Limited data was logged for this period, so keep the document brief and flag the small sample.\n' : '';

  // Self-entered demographics give the clinician context; age is derived from
  // the birthday so the document never has to show a raw date of birth.
  const prof = state.profile || ({} as AppState['profile']);
  const a = profileAge(prof);
  const demographics = [a != null ? `Age: ${a}` : '', prof.sex ? `Sex: ${prof.sex}` : '', fmtHeight(prof.height) ? `Height: ${fmtHeight(prof.height)}` : '', fmtWeight(prof.weight) ? `Weight: ${fmtWeight(prof.weight)}` : ''].filter(Boolean).join(' | ') || 'not provided';

  return `You are a clinical health writer preparing a concise, professional medical summary for a physician. The data below was self-tracked by a patient using Autonomic (autonomic.care), a personal app for autonomic recovery (dysautonomia, POTS, long COVID, ME/CFS style presentations), captured with consumer devices: phone-camera or chest-strap PPG for HRV, a home blood-pressure cuff, and wearable sleep tracking. Base every statement strictly on the data provided. Do not invent, assume, or diagnose anything that is not present in the data.

YOUR OUTPUT: Produce a polished, print-ready clinical summary DOCUMENT the patient can hand to or email their doctor. Create it as a downloadable artifact, preferably a PDF; if PDF generation is unavailable, produce a clean, print-styled HTML document sized for US Letter. It must look professional: clear typographic hierarchy, restrained color, generous white space, and DATA PRESENTED IN TABLES wherever possible so a busy clinician can scan it in under two minutes. Right-align numeric columns and keep tables clean with subtle rules, not heavy borders.

TONE & RULES: Neutral, clinical, and objective. Report measured values and observed patterns, not diagnoses or treatment advice. Use standard medical shorthand (HRV, RMSSD, SDNN, pNN50, LF/HF, RHR, SBP/DBP, MAP, bpm). Convert the [YYYY-MM-DD] stamps into readable dates. Where a metric has a widely accepted reference range you may include a clearly labeled reference column, but do NOT characterize the patient's values as normal or abnormal beyond what the data plainly shows. Do not use em dashes; use commas, colons, parentheses, or separate sentences.

DOCUMENT STRUCTURE (each item a titled section; use tables unless noted):
1. HEADER: Title "Patient Health Tracking Summary", the reporting period (${rangeText}), the date prepared, a "Patient (self-entered): ${demographics}" line, and a one-line note that the data is patient self-tracked with consumer devices.
2. AT A GLANCE: A short bulleted clinical snapshot (5 to 8 bullets) of the most decision-relevant findings: predominant symptoms, the autonomic/HRV trend, resting HR and BP behavior, orthostatic findings, sleep, and any red flags. This is read first, so lead with what matters most.
3. VITALS & AUTONOMIC METRICS: A table with columns Metric | Latest | Period Avg | Range (min to max) | Readings (n) | Trend. Include a row for every metric with data: HRV RMSSD, SDNN, pNN50, LF/HF, resting HR (split by position when available), systolic BP, diastolic BP, MAP, pulse pressure, sleeping HR (low/high), and the daily autonomic score. Compute the averages, ranges, and counts from the readings below; show trend as a short arrow or word (rising, stable, falling).
4. ORTHOSTATIC / POTS ASSESSMENT: A table of every stand test and orthostatic reading: Date | Baseline HR | Peak HR | Peak delta (bpm) | Sustained delta (bpm) | Sustained rise >=30 bpm | Notes. Follow it with one neutral line stating whether the recorded responses meet the common orthostatic tachycardia threshold (sustained HR rise >=30 bpm on standing, >=40 bpm if under 20 years old), without rendering a diagnosis.
5. SYMPTOM SUMMARY: A table Symptom | Occurrences | Typical severity | Dates / pattern | Notes, most frequent first.
6. SLEEP SUMMARY: A table of nightly duration, quality, HR range, and stages when present, plus a one-line period average.
7. BOWEL HABITS: Include only if bowel movements were logged. A table Measure | Value with rows for movements per tracked day, days with a movement (of days tracked), the form mix by Bristol range (Hard 1 to 2, Formed 3 to 4, Loose 5 to 6, Diarrhea 7), straining (mild and severe counts) and the longest run without one, taken from the SUMMARY line of the bowel movement data. Observations only; do not label the pattern as constipation, diarrhea or any other condition.
8. MENSTRUAL CYCLE: Include only if cycle data is present. A table Cycle start | Length (days) | Period (days) | Heavy-flow days | Ovulation (with its basis), most recent first, then the median cycle and period length. If the data includes a PATTERN line, add a small table Measure | Luteal vs follicular with its rows, and one neutral sentence that hormonal shifts across the cycle are known to move HRV, heart rate and orthostatic tolerance. Present ovulation estimates as estimates. Observations only: do not characterize the cycle as normal or abnormal and do not suggest a diagnosis.
9. MEDICATIONS & SUPPLEMENTS: A table Name | Dose / amount | How often logged | Notes.
10. ACTIVITY & PACING: Include only if pacing data is present. A table Date | Budget (effort min) | Measured load (effort min) | Margin | Following 2 days | Steps, then one neutral line on how often the day's measured load stayed within the app's fitted budget. State plainly that the budget is a personalized ceiling the app fits from this patient's own history and is not a clinical target or a prescribed activity limit.
11. TRENDS & TRAJECTORY: A brief objective narrative (3 to 6 sentences) of how the metrics moved across the period, using actual numbers. Observations only, no advice.
12. QUESTIONS FOR THE VISIT: A short bulleted list of specific, data-grounded questions the patient may want to raise (for example about an orthostatic finding, an HRV trend, or a symptom cluster). Phrase them as the patient's questions, not as clinical recommendations.
13. METHODOLOGY & LIMITATIONS: A brief closing footnote naming the data source and noting that consumer-device measurements and self-reported symptoms have accuracy limits and are not a substitute for clinical measurement.

Omit any section or table row that has no supporting data rather than showing blanks or speculating. Keep the finished document tight enough to print on two to three pages.
${sparse}
PATIENT-TRACKED DATA (${rangeText}):

${renderBody(state, ctx, keys, sections, range)}`;
}

export function buildPrompt(state: AppState, ctx: ScoreContext, cards: ReportCard[], range: ReportRange, currentKey: string): string {
  const { keys: allKeys, rangeText } = reportDateRange(range, currentKey, state.days);
  const keys = allKeys.filter((k) => state.days[k]).sort();
  const header = universalHeader(state, rangeText, cards.length === 1 && !!cards[0].ownStructure);
  const sparse = hasAnyData(state.days, keys) && entryCount(state.days, keys) < 4 ? '\n\nNOTE: Limited data available for this period, analysis may be less comprehensive.\n' : '';
  if (cards.length === 1) {
    const card = cards[0];
    let body = `FOCUS: ${card.focus}`;
    if (card.context) body += `\n\n${card.context}`;
    body += `\n\nDATA FOR PERIOD:\n\n${renderBody(state, ctx, keys, [...card.sections, 'notes'], range)}`;
    if (card.instructions) body += `\n\n${card.instructions}`;
    return `${header}${sparse}\n\n${body}`;
  }
  const sectionKeys: string[] = [];
  cards.forEach((c) => c.sections.forEach((s) => { if (!sectionKeys.includes(s)) sectionKeys.push(s); }));
  sectionKeys.push('notes');
  const titles = cards.map((c) => c.title);
  const intro = `This is a CUSTOM, MULTI-PART report covering ${cards.length} focus areas:\n${titles.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n\nAddress each as its own labeled section, in order. The shared data below covers all areas. End with an integrated summary.`;
  const data = `SHARED DATA FOR PERIOD:\n\n${renderBody(state, ctx, keys, sectionKeys, range)}`;
  const focusBlocks = cards.map((c, i) => { let b = `=== ${i + 1}. ${c.title.toUpperCase()} ===\nFOCUS: ${c.focus}`; if (c.context) b += `\n\n${c.context}`; if (c.instructions) b += `\n\nANALYSIS REQUESTED:\n${c.instructions}`; return b; }).join('\n\n');
  return `${header}${sparse}\n\n${intro}\n\n${data}\n\nFOCUS AREAS:\n\n${focusBlocks}`;
}
