/* App usage: the web dashboard's App usage page, rebuilt for a phone.
 *
 * Three sections, kept apart because they answer questions about different
 * spans of time, and mixing them is how a 30-day average once sat beside a
 * one-day count with nothing but a date in a label to tell them apart:
 *
 *   ON <DAY>      the selected day (the date header)
 *   THIS RANGE    the filter bar's range, ending on that day
 *   ALL INSTALLS  cohorts born in the range, aged against that day
 *
 * The maths is lib/usage.ts, a port of the web's analytics.js. The platform
 * filter slices every route by store, except the cards that ARE the store
 * split (they would have nothing left to compare).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View, ScrollView } from 'react-native';
import { SymbolView } from 'expo-symbols';
import * as Haptics from 'expo-haptics';
import { ConvertButton, pingPlanName, pingTime, SaleFromPingSheet, subscribePings, type SubPing } from './AddSheet';
import { Chips, WeekdayChart, BarChart } from '../components/charts';
import { Lines, OverlayBars, StackedBars, type Key } from '../components/series';
import { MetricTiles, type Change, type Comparison, type MetricSpec } from '../components/MetricTiles';
import { Card, Divider, Segmented } from '../components/ui';
import { DeepDive, DeepDiveGrid } from '../components/DeepDive';
import { useData } from '../lib/data';
import { api, type CancelRow, type HeardText } from '../lib/api';
import { addDays, dayDate, easternClock, easternDay, shortDate } from '../lib/dates';
import { garminShapeLabel, garminWatches, type GarminWatch } from '../lib/usage';
import { DOOR_OFFER_LABEL, OFFER_FAIL_OUTCOMES, OFFER_LABEL, offerFailureBreakdown } from '../lib/offerFailures';
import { buildPace, TYPICAL_DAY } from '../lib/pace';
import { int } from '../lib/format';
import { bookOn, ledger, proRetention } from '../lib/sales';
import type { PingKind } from '../lib/types';
import {
  ageNorm,
  cohortNorm,
  activation,
  activeByCohort,
  activeOn,
  boundaryTransition,
  buildIndex,
  buildsOver,
  captureFunnel,
  captureOutcomes,
  cohortHeat,
  cohortSize,
  compareVersions,
  conversion,
  curve,
  doorsOver,
  entry,
  eventAges,
  failPctFor,
  faultDay,
  known,
  knownTotal,
  measureRate,
  measuringCurve,
  MILESTONES,
  SMALL_COHORT,
  newOn,
  offerFunnel,
  reviewAsks,
  heardFrom,
  HEARD_ANSWERS,
  paceDay,
  pctChange,
  platformsOver,
  presenceAt,
  presenceByWeek,
  presenceCurve,
  rangeDays,
  retentionAt,
  saveFunnel,
  shapeLabel,
  retentionByInstallWeekday,
  returningOn,
  sensorMixByAge,
  slotOn,
  slotsOver,
  splitFor,
  tiersOver,
  totalOn,
  type CaptureOutcomes,
  type PlatformKey,
  type UsageIndex,
} from '../lib/usage';
import { DIG_LINES, DO_LINES, LOG_LINES } from '../lib/lines';
import { C, num } from '../theme';

/* ------------------------------------------------------------ labels */

const SENSORS: Key[] = [
  { key: 'W', label: 'Apple Watch', color: '#3987e5' },
  { key: 'G', label: 'Garmin', color: '#d55181' },
  { key: 'B', label: 'Chest strap', color: '#199e70' },
  { key: 'F', label: 'Camera', color: '#d95926' },
  { key: '?', label: 'Unknown', color: C.unknown },
];
const WALLS: Key[] = [
  { key: 'R', label: 'Progress range', color: '#3987e5' },
  { key: 'I', label: 'Insights', color: '#d95926' },
  { key: 'P', label: 'POTS', color: '#199e70' },
  { key: 'B', label: 'Pacing', color: '#c98500' },
  { key: 'O', label: 'Outlook AI', color: '#d55181' },
  { key: 'M', label: 'Metric AI', color: '#008300' },
  { key: 'N', label: 'Insights AI', color: '#e66767' },
  { key: 'T', label: 'Report tab AI', color: '#9085e9' },
  { key: 'S', label: 'Settings (went looking)', color: '#8a8a90' },
  { key: '?', label: 'Unknown', color: C.unknown },
];
/* The door a sale came through: the walls above, plus the three offer cards. */
const DOORS: Key[] = [
  ...WALLS.filter((w) => w.key !== '?').map((w) => (w.key === 'S' ? { ...w, label: 'Settings upgrade' } : w)),
  { key: 'A', label: DOOR_OFFER_LABEL.A, color: '#5ac8fa' },
  { key: 'F', label: DOOR_OFFER_LABEL.F, color: '#8b5cf6' },
  { key: 'H', label: DOOR_OFFER_LABEL.H, color: '#ff9f0a' },
];
const doorName = (L: string) => DOORS.find((d) => d.key === L)?.label ?? L;
const TIERS: Key[] = [
  { key: 'P', label: 'Pro', color: '#c98500' },
  { key: 'T', label: 'Trial', color: '#199e70' },
  { key: 'F', label: 'Free', color: '#8a8a90' },
  { key: '?', label: 'Not stated', color: C.unknown },
];
const STORES: Key[] = [
  { key: 'I', label: 'iOS', color: C.ios },
  { key: 'A', label: 'Android', color: C.android },
  { key: 'U', label: 'No store', color: C.unknown },
];
/* The plan letter a subscribe ping carries. A ping from a build older than
   the letter has none, and is its own grey band rather than a guess. */
const SUB_PLANS: Key[] = [
  { key: 'Y', label: 'Annual', color: '#199e70' },
  { key: 'F', label: 'Annual sale', color: '#c98500' },
  { key: 'P', label: 'Promo annual', color: '#d95926' },
  { key: 'M', label: 'Monthly', color: C.series },
  { key: '?', label: 'Older build', color: C.unknown },
];
const subPlans = (e: { total: number; slots: Record<string, number> } | undefined) => {
  const out: Record<string, number> = { Y: 0, F: 0, P: 0, M: 0, '?': 0 };
  let named = 0;
  Object.entries(e?.slots ?? {}).forEach(([k, n]) => {
    if (k in out && k !== '?') {
      out[k] += n;
      named += n;
    }
  });
  // Whatever carried no readable letter, so the bar still sums to the day.
  out['?'] = Math.max(0, (e?.total ?? 0) - named);
  return out;
};
const WHO: Key[] = [
  { key: 'back', label: 'Returning', color: C.series },
  { key: 'fresh', label: 'First run', color: '#199e70' },
];
const OUTCOMES: Key[] = [
  { key: 'acc', label: 'Accepted', color: '#199e70' },
  { key: 'dis', label: 'Dismissed', color: '#d95926' },
  { key: 'ign', label: 'Ignored', color: '#8a8a90' },
];
const VERSION_RING = ['#2563eb', '#199e70', '#c98500', '#d95926', '#d55181', '#8b5cf6', '#e66767', '#008300'];

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WD_MON = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const pct = (v: number | null | undefined, digits = 0) => (v === null || v === undefined ? '–' : `${v.toFixed(digits)}%`);
const pts = (v: number | null) => (v === null ? '–' : `${v > 0 ? '+' : ''}${v.toFixed(1)} pts`);
const lettersOf = (keys: Key[], counts: Record<string, number>) => keys.filter((k) => counts[k.key]);

/* ---------------------------------------------------------- scaffolding */

function Note({ children }: { children: ReactNode }) {
  return <Text style={s.note}>{children}</Text>;
}

function Rows({ rows }: { rows: { label: string; value: string; sub?: string }[] }) {
  return (
    <View style={s.rows}>
      {rows.map((r, i) => (
        <View key={r.label}>
          {i ? <Divider /> : null}
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Text style={s.rowLabel}>{r.label}</Text>
              {r.sub ? <Text style={s.rowSub}>{r.sub}</Text> : null}
            </View>
            <Text style={[s.rowValue, num]}>{r.value}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

/* Times are the phone's own zone; the DAY is US Eastern, the server's bucket. */
const stampAt = (x: { day: string; at: string | null } | null) =>
  !x ? 'never' : x.at
    ? `${new Date(x.at).toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${new Date(x.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : shortDate(x.day);

/**
 * Each Garmin model the app has heard from: readings that arrived beside
 * readings the watch gave up on, and when each last happened. The question
 * this answers is "which watches work", which nothing capped per install per
 * day can.
 */
function GarminCard({ watches, days, xLabel }: { watches: GarminWatch[]; days: string[]; xLabel: (d: string) => string }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!watches.length) {
    return (
      <Card title="Garmin watches">
        <Note>No Garmin watch has reported in this range. Counted from the build that reports each arrival and each no-signal failure by model.</Note>
      </Card>
    );
  }
  const total = watches.reduce((t, w) => t + w.readings, 0);
  const failed = watches.reduce((t, w) => t + w.failed, 0);
  return (
    <Card>
      <OverlayBars
        title="Garmin watches"
        back={{ key: 'try', label: 'Readings + failures', color: '#d95926' }}
        front={{ key: 'ok', label: 'Readings', color: '#199e70' }}
        rows={days.map((d) => {
          const r = watches.reduce((t, w) => t + (w.byDay.find((x) => x.day === d)?.readings ?? 0), 0);
          const f = watches.reduce((t, w) => t + (w.byDay.find((x) => x.day === d)?.failed ?? 0), 0);
          return { x: d, back: r + f, front: r };
        })}
        xLabel={xLabel}
        summary={`${int(total)} readings · ${int(failed)} failed`}
      />
      <View style={s.rows}>
        {watches.map((w, i) => {
          const isOpen = open === w.name;
          const tries = w.readings + w.failed;
          return (
            <View key={w.name}>
              {i ? <Divider /> : null}
              <Pressable onPress={() => setOpen(isOpen ? null : w.name)} style={s.row}>
                <View style={{ flex: 1 }}>
                  <Text style={s.rowLabel}>{w.name}</Text>
                  <Text style={s.rowSub}>
                    {w.failed ? `${int(w.failed)} failed, ${pct((w.failed / tries) * 100)}` : 'no failures'}
                    {` · last reading ${stampAt(w.lastReading)}`}
                  </Text>
                </View>
                <Text style={[s.rowValue, num, w.readings ? null : { color: C.down }]}>{int(w.readings)}</Text>
              </Pressable>
              {isOpen ? (
                <View style={{ paddingBottom: 10 }}>
                  <Rows
                    rows={[
                      { label: 'Readings', value: int(w.readings), sub: `${int(w.readingInstalls)} install-days${w.late ? ` · ${int(w.late)} delivered after their day` : ''}` },
                      { label: 'Failed on the watch', value: int(w.failed), sub: `${int(w.failedInstalls)} install-days · last ${stampAt(w.lastFailure)}` },
                      ...w.shapes.slice(0, 6).map((sh) => ({ label: garminShapeLabel(sh.msg), value: `${int(sh.n)}×`, sub: sh.msg })),
                    ]}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
      <Note>
        A reading is one that reached the phone; a failure is one the watch gave up on after 75 seconds with no beat-to-beat. Pulse but no beats is the sensor's fast mode not engaging on that model. Tap a watch for what its failures looked like.
      </Note>
    </Card>
  );
}

/**
 * One sensor's readings, per ATTEMPT: how many began, and what became of the
 * ones that did not turn into an entry. The pings cannot say this (they count
 * people, once a day); this counts every try.
 */
function CaptureCard({ title, o, other, days, xLabel }: { title: string; o: CaptureOutcomes; other?: { label: string; o: CaptureOutcomes }; days: string[]; xLabel: (d: string) => string }) {
  const [all, setAll] = useState(false);
  const of = (n: number) => (o.attempts.n ? `${pct((n / o.attempts.n) * 100, 1)} of attempts` : undefined);
  const store = (k: 'I' | 'A', label: string) =>
    o.attempts[k] ? [{ label, value: pct(failPctFor(o, k), 1), sub: `${int(o.failed[k])} of ${int(o.attempts[k])} attempts did not save` }] : [];
  const shapes = all ? o.shapes : o.shapes.slice(0, 5);
  if (!o.attempts.n) {
    return (
      <Card title={title}>
        <Note>
          {o.first ? 'No attempts in this range.' : 'No build that counts attempts has reported yet. It starts with the release that carries this.'}
          {o.legacyRefusedInstalls ? ` Older builds reported a refused reading on ${int(o.legacyRefusedInstalls)} install-days here, with no attempt count to set it against.` : ''}
        </Note>
      </Card>
    );
  }
  return (
    <Card>
      <OverlayBars
        title={title}
        back={{ key: 'try', label: 'Attempts', color: '#d95926' }}
        front={{ key: 'ok', label: 'Saved', color: '#199e70' }}
        rows={o.byDay.map((d) => ({ x: d.day, back: o.first && d.day >= o.first ? d.attempts : null, front: o.first && d.day >= o.first ? d.landed : null }))}
        xLabel={xLabel}
        summary={`${pct(o.failPct)} failed`}
      />
      <Rows
        rows={[
          { label: 'Did not become a reading', value: pct(o.failPct, 1), sub: `${int(o.failed.n)} of ${int(o.attempts.n)} attempts` },
          ...store('I', 'iOS'),
          ...store('A', 'Android'),
          ...(other && other.o.attempts.n ? [{ label: other.label, value: pct(other.o.failPct, 1), sub: `${int(other.o.failed.n)} of ${int(other.o.attempts.n)} attempts` }] : []),
        ]}
      />
      <Text style={s.subHead}>What became of the failures</Text>
      <Rows
        rows={[
          { label: 'Refused at the end', value: int(Math.max(0, o.refused.n - o.salvaged.n)), sub: of(Math.max(0, o.refused.n - o.salvaged.n)) },
          { label: 'Stopped early by the app', value: int(o.abandonedBy.signal), sub: of(o.abandonedBy.signal) },
          { label: 'Gave up (Having issues?)', value: int(o.abandonedBy.user), sub: of(o.abandonedBy.user) },
          { label: 'Finished in the first 45s', value: int(o.abandonedBy.early), sub: of(o.abandonedBy.early) },
          { label: 'Closed mid-reading', value: int(o.vanished.n), sub: of(o.vanished.n) },
        ].filter((r) => r.value !== '0')}
      />
      {o.salvaged.n ? <Note>{int(o.salvaged.n)} more were refused and then kept by the user (Save anyway). Those count as saved.</Note> : null}
      {shapes.length ? (
        <>
          <Text style={s.subHead}>What they looked like</Text>
          <Rows
            rows={shapes.map((g) => ({
              label: shapeLabel(g.tag, g.msg),
              value: `${int(g.n)}×`,
              sub: `${g.msg.split(' ').slice(1).join(' ')} · iOS ${int(g.I)} · Android ${int(g.A)}`,
            }))}
          />
          {o.shapes.length > 5 ? (
            <Pressable onPress={() => setAll(!all)} hitSlop={8}>
              <Text style={[s.note, { color: C.text }]}>{all ? 'Show fewer' : `Show all ${o.shapes.length}`}</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
      <Note>
        Every attempt counts, not one per person per day, so someone who fails five times and then gets a reading is five failures and one save.
        {o.first && days[0] < o.first ? ` Counted from ${shortDate(o.first)}, when builds began reporting attempts.` : ''}
        {o.legacyRefusedInstalls ? ` Older builds also reported a refusal on ${int(o.legacyRefusedInstalls)} install-days, left out of the rate.` : ''}
      </Note>
    </Card>
  );
}

/* ------------------------------------------------------------- view */

export type UsageRange = '7' | '30' | '90' | 'all';

export function UsageView({ dk, isToday, range, platform }: { dk: string; isToday: boolean; range: UsageRange; platform: PlatformKey }) {
  const { snap } = useData();
  const ix = useMemo(() => buildIndex(snap?.pings, platform, dk), [snap, platform, dk]);
  const [growthMode, setGrowthMode] = useState<'count' | 'share'>('count');
  const [buildMode, setBuildMode] = useState<'count' | 'share'>('count');
  const [curveMode, setCurveMode] = useState<'all' | 'split'>('all');
  const [trendAge, setTrendAge] = useState<'1' | '3' | '7' | '14'>('3');
  const [weekdayMetric, setWeekdayMetric] = useState<'downloads' | 'fresh' | 'back' | 'hrv' | 'ledger' | 'sub'>('fresh');

  const ctx = useMemo(() => {
    const last = ix.last ?? dk;
    const first = ix.first ?? last;
    let from = range === 'all' ? first : addDays(last, -(Number(range) - 1));
    if (from < first) from = first;
    const days = rangeDays(from, last);
    const prevTo = addDays(from, -1);
    const prevFrom = addDays(prevTo, -(days.length - 1));
    const prevDays = range !== 'all' && prevFrom >= first ? rangeDays(prevFrom, prevTo) : null;
    const cohorts = ix.cohorts.filter((c) => c >= from && c <= last);
    return { last, from, days, prevDays, cohorts };
  }, [ix, dk, range]);

  const rangeSub = `${shortDate(ctx.from)} – ${shortDate(ctx.last)} · ${ctx.days.length} days`;
  const releases = (snap?.load?.events || []).filter((e) => e.category === 'RELEASE').map((e) => ({ date: e.date, label: e.title }));

  if (!ix.last) {
    return (
      <Card>
        <Note>No usage data yet.</Note>
      </Card>
    );
  }

  return (
    <>
      <TodaySection ix={ix} ctx={ctx} isToday={isToday && ctx.last === dk} at={snap?.at ?? null} />
      <GrowthCard ix={ix} days={ctx.days} mode={growthMode} setMode={setGrowthMode} />
      {/* The range's own numbers live on their own cards, so this screen stays
          about the day. Each is built only while it is open. */}
      <DeepDiveGrid>
        <DeepDive icon="chart.bar.xaxis" title="Usage over range" sub={rangeSub}>
          <RangeSection ix={ix} ctx={ctx} buildMode={buildMode} setBuildMode={setBuildMode} weekdayMetric={weekdayMetric} setWeekdayMetric={setWeekdayMetric} part="usage" />
        </DeepDive>
        <DeepDive icon="arrow.triangle.2.circlepath" title="Retention over range" sub={rangeSub}>
          <LifeSection part="retention" ix={ix} ctx={ctx} curveMode={curveMode} setCurveMode={setCurveMode} trendAge={trendAge} setTrendAge={setTrendAge} releases={releases} />
        </DeepDive>
        <DeepDive icon="waveform.path.ecg" title="Measures over range" sub={rangeSub}>
          <RangeSection ix={ix} ctx={ctx} buildMode={buildMode} setBuildMode={setBuildMode} weekdayMetric={weekdayMetric} setWeekdayMetric={setWeekdayMetric} part="measures" />
          <LifeSection part="measures" ix={ix} ctx={ctx} curveMode={curveMode} setCurveMode={setCurveMode} trendAge={trendAge} setTrendAge={setTrendAge} releases={releases} />
        </DeepDive>
        <DeepDive icon="exclamationmark.triangle" title="Crashes and errors" sub={rangeSub}>
          <RangeSection ix={ix} ctx={ctx} buildMode={buildMode} setBuildMode={setBuildMode} weekdayMetric={weekdayMetric} setWeekdayMetric={setWeekdayMetric} part="errors" />
        </DeepDive>
      </DeepDiveGrid>
    </>
  );
}

type Ctx = { last: string; from: string; days: string[]; prevDays: string[] | null; cohorts: string[] };

/**
 * One day against everything it can fairly be held up to: the day before, the
 * same weekday last week, its trailing week and the range, each printing the
 * number it is measured against, then where the day sits in the range (its
 * high and low, with their dates). An unknown baseline drops its row.
 */
function dayDeltas(
  ix: UsageIndex,
  day: string,
  days: string[],
  f: (d: string) => number | null,
  neutral: boolean,
  fmt: (n: number) => string = (n) => (Number.isInteger(n) ? int(n) : n.toFixed(1)),
): Comparison[] {
  const now = f(day);
  if (now === null) return [];
  const mean = (ds: string[]) => {
    const vals = ds.map(f).filter((v): v is number => v !== null);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  const wk = addDays(day, -7);
  const week = Array.from({ length: 7 }, (_, i) => addDays(day, -1 - i));
  const row = (label: string, base: number | null): Comparison | null => {
    const p = pctChange(now, base);
    return p === null ? null : { label, change: { value: now, base, neutral }, format: fmt };
  };
  const seen = days.map((d) => ({ d, v: f(d) })).filter((x): x is { d: string; v: number } => x.v !== null);
  const high = seen.reduce<{ d: string; v: number } | null>((m, x) => (!m || x.v > m.v ? x : m), null);
  const low = seen.reduce<{ d: string; v: number } | null>((m, x) => (!m || x.v < m.v ? x : m), null);
  return [
    row('vs the day before', f(addDays(day, -1))),
    row(`vs ${WD[new Date(`${wk}T12:00:00Z`).getUTCDay()]} last week`, f(wk)),
    row('vs the 7 days before', mean(week)),
    row('vs the range average', mean(days)),
    seen.length > 1 && high ? { label: 'Range high', value: `${fmt(high.v)} · ${shortDate(high.d)}` } : null,
    seen.length > 1 && low ? { label: 'Range low', value: `${fmt(low.v)} · ${shortDate(low.d)}` } : null,
  ].filter((x): x is Comparison => !!x);
}

/** Headline change for a one-day card: against the day before. */
function vsDayBefore(f: (d: string) => number | null, day: string, neutral: boolean): Change {
  const now = f(day);
  const before = f(addDays(day, -1));
  return now === null || pctChange(now, before) === null ? null : { value: now, base: before, neutral };
}

/** A range total against the previous window of the same length (null if any day is unknown). */
function rangeChange(ctx: Ctx, f: (d: string) => number | null): Change {
  if (!ctx.prevDays) return null;
  const sum = (ds: string[]) => {
    let t = 0;
    for (const d of ds) {
      const v = f(d);
      if (v === null) return null;
      t += v;
    }
    return t;
  };
  const now = sum(ctx.days);
  const before = sum(ctx.prevDays);
  return now === null || pctChange(now, before) === null ? null : { value: now, base: before };
}

const series = (days: string[], f: (d: string) => number | null) => days.map((d) => ({ day: d, value: f(d) ?? 0 }));
const parts = (keys: Key[], counts: Record<string, number>) =>
  keys.filter((k) => counts[k.key]).map((k) => ({ key: k.key, label: k.label, value: counts[k.key], color: k.color }));

/* ============================================================ ON <DAY> */

/** Pro retention on the day: of the subscriptions still on the book (the
 *  ledger), the share that opened the app that day (the open route's tier
 *  letter). Who is still PAYING is the ledger's survival, kept in the rows. */
function proRetentionSpec(ix: UsageIndex, ctx: Ctx, day: string, l: ReturnType<typeof ledger>): MetricSpec {
  const r = proRetention(l, day);
  const before = proRetention(l, addDays(day, -30)).whole.pct;
  const proIn = (d: string) => (known(ix, 'open', d) ? entry(ix, 'open', d)?.tiers.P ?? 0 : null);
  const inApp = (d: string) => {
    const p = proIn(d);
    const book = bookOn(l, d).active;
    return p === null || !book ? null : Math.min(100, (p / book) * 100);
  };
  /** Average daily share of the book in the app over the last n days (unknown days left out). */
  const avgIn = (n: number) => {
    const vs = Array.from({ length: n }, (_, i) => inApp(addDays(day, -i))).filter((v): v is number => v !== null);
    return vs.length ? vs.reduce((t, v) => t + v, 0) / vs.length : null;
  };
  const lapsed = (n: number) => Array.from({ length: n }, (_, i) => addDays(day, -i)).reduce((t, d) => t + (known(ix, 'lap', d) ? totalOn(ix, 'lap', d) : 0), 0);
  const surv = (n: number) => r.at[n];
  const p = proIn(day);
  const book = bookOn(l, day).active;
  const now = inApp(day);
  const prev = inApp(addDays(day, -1));
  return {
    key: 'proRetention',
    label: 'Pro retention',
    value: pct(now),
    aside: p === null ? undefined : `${int(p)} of ${int(book)}`,
    change: now !== null && prev !== null ? { value: now, base: prev } : null,
    note: 'Of the subscriptions still on the book this day (the sales ledger), the share that opened the app, from the pings: one open per install per day, counted by its Pro tier. Still paying is the ledger alone: of every subscription ever started, the share not yet cancelled. D30/60/90 count only subscriptions at least that old.',
    comparisons: [
      { label: 'Still paying', value: r.whole.pct === null ? '–' : `${pct(r.whole.pct)} · ${int(r.whole.kept)} of ${int(r.whole.started)}` },
      ...[30, 60, 90].map((n) => ({ label: `D${n} retention`, value: surv(n).pct === null ? '–' : `${pct(surv(n).pct)} · ${int(surv(n).kept)} of ${int(surv(n).started)}` })),
      { label: 'Still paying 30 days earlier', value: pct(before) },
      ...[30, 60, 90].map((n) => ({ label: `Pro in the app, avg day, last ${n}`, value: pct(avgIn(n)) })),
      ...[30, 60, 90].map((n) => ({ label: `Lapses reported, last ${n} days`, value: int(lapsed(n)) })),
    ],
    chart: { title: 'Pro in the app over the range', series: series(ctx.days, inApp), format: (v: number) => pct(v), color: '#c98500' },
  };
}

function TodaySection({ ix, ctx, isToday, at }: { ix: UsageIndex; ctx: Ctx; isToday: boolean; /** When the counts were read. */ at: number | null }) {
  const day = ctx.last;
  const { snap } = useData();
  const specs = useMemo<MetricSpec[]>(() => {
    // Coloured even on today, as asked; the note below says why today reads low.
    const d7 = (f: (d: string) => number | null, fmt?: (n: number) => string) => dayDeltas(ix, day, ctx.days, f, false, fmt);
    /** The same rows for a second figure on a card, each label led by its name. */
    const named = (name: string, f: (d: string) => number | null, fmt?: (n: number) => string) =>
      d7(f, fmt).map((c) => ({ ...c, label: `${name} ${c.label.charAt(0).toLowerCase()}${c.label.slice(1)}` }));
    const headline = (f: (d: string) => number | null) => vsDayBefore(f, day, false);
    const active = activeOn(ix, day);
    const fresh = newOn(ix, day);
    const sub = entry(ix, 'sub', day);
    const hrvKnown = known(ix, 'hrv', day);
    const readings = totalOn(ix, 'hrv', day);
    const hrvE = entry(ix, 'hrv', day);
    const share = (d: string) => (known(ix, 'hrv', d) && activeOn(ix, d) ? (totalOn(ix, 'hrv', d) / activeOn(ix, d)) * 100 : null);
    const firstRunReadings = hrvE?.cohorts[day] ?? 0;
    const sameDayActs = known(ix, 'act', day) ? entry(ix, 'act', day)?.cohorts[day] ?? 0 : 0;
    const f = faultDay(ix, day);
    const chart = (title: string, fn: (d: string) => number | null, color?: string) => ({
      title,
      series: series(ctx.days, fn),
      format: int,
      color,
    });
    /* Pace, for today only: a finished day has nothing left to be on track
       for. The clock is when the counts were READ, not when they are looked
       at, so a stale snapshot is not held to a later hour. */
    const pace = (who: 'all' | 'fresh', color?: string) => {
      if (!isToday || at === null || easternDay(at) !== day) return null;
      const before = ctx.days.filter((d) => d < day);
      const yd = addDays(day, -1);
      const model = buildPace({
        now: who === 'fresh' ? fresh : active,
        clock: easternClock(at),
        today: paceDay(ix, day, who).hours,
        yesterday: ix.first && yd >= ix.first ? paceDay(ix, yd, who) : null,
        range: before.map((d) => paceDay(ix, d, who)),
        history: Array.from({ length: 28 }, (_, i) => addDays(day, -1 - i))
          .filter((d) => !!ix.first && d >= ix.first)
          .map((d) => paceDay(ix, d, who)),
        prior: TYPICAL_DAY[who],
      });
      return model ? { model, color } : null;
    };
    const V = sub?.evidence.V ?? 0;
    const S = sub?.evidence.S ?? 0;
    return [
      {
        key: 'active',
        label: 'In the app',
        value: int(active),
        change: headline((d) => activeOn(ix, d)),
        pace: pace('all'),
        comparisons: d7((d) => activeOn(ix, d)),
        splits: [
          { title: 'Who', parts: parts(WHO, { back: Math.max(0, active - fresh), fresh }), format: int },
          { title: 'Store', parts: parts(STORES, entry(ix, 'open', day)?.platforms ?? {}), format: int },
          { title: 'Status', parts: parts(TIERS, entry(ix, 'open', day)?.tiers ?? {}), format: int },
        ],
        chart: chart('Over the range', (d) => activeOn(ix, d)),
      },
      {
        key: 'installs',
        label: 'Installs',
        value: int(fresh),
        change: headline((d) => newOn(ix, d)),
        note: 'First runs: installs the counter had never seen before.',
        pace: pace('fresh', '#199e70'),
        comparisons: d7((d) => newOn(ix, d)),
        splits: [{ title: 'Store', parts: parts(STORES, entry(ix, 'open', day)?.fresh ?? {}), format: int }],
        chart: chart('Over the range', (d) => newOn(ix, d), '#199e70'),
      },
      {
        key: 'subs',
        label: 'Subscriptions reported',
        value: int(sub?.total ?? 0),
        change: headline((d) => totalOn(ix, 'sub', d)),
        note: [
          known(ix, 'rst', day) ? `${int(totalOn(ix, 'rst', day))} restored` : null,
          known(ix, 'lap', day) ? `${int(totalOn(ix, 'lap', day))} lapsed` : null,
        ]
          .filter(Boolean)
          .join(' · ') || undefined,
        comparisons: d7((d) => totalOn(ix, 'sub', d)),
        splits: [
          { title: 'Store', parts: parts(STORES, sub?.platforms ?? {}), format: int },
          {
            title: 'How it was known',
            parts: [
              { key: 'V', label: 'Within 1h of a tap', value: V, color: '#199e70' },
              { key: 'S', label: 'No tap', value: S, color: '#c98500' },
              { key: 'O', label: 'Older build', value: Math.max(0, (sub?.total ?? 0) - V - S), color: C.unknown },
            ],
            format: int,
          },
        ],
        body: (
          <>
            <SubsList day={day} platform={ix.platform} />
            {/* In place of the plain bar chart: the same days, split by plan. */}
            <StackedBars
              title="Over the range"
              keys={SUB_PLANS}
              rows={ctx.days.map((d) => ({ x: d, values: known(ix, 'sub', d) ? subPlans(entry(ix, 'sub', d)) : null }))}
              xLabel={dayDate}
              height={96}
              summary={`${int(ctx.days.reduce((t, d) => t + totalOn(ix, 'sub', d), 0))} reported`}
            />
          </>
        ),
      },
      {
        key: 'act',
        label: 'First readings',
        value: int(totalOn(ix, 'act', day)),
        // Of the installs that first ran on this day, how many took a first reading on it.
        aside: fresh ? `/ ${pct((sameDayActs / fresh) * 100)}` : undefined,
        change: headline((d) => knownTotal(ix, 'act', d)),
        comparisons: [
          ...d7((d) => knownTotal(ix, 'act', d)),
          ...(fresh ? [{ label: `By that day's installs`, value: `${int(sameDayActs)} of ${int(fresh)}` }] : []),
        ],
        splits: [{ title: 'Sensor', parts: parts(SENSORS, entry(ix, 'act', day)?.slots ?? {}), format: int }],
        chart: chart('Over the range', (d) => knownTotal(ix, 'act', d)),
      },
      {
        key: 'hrv',
        label: 'Measured',
        value: hrvKnown ? int(readings) : '–',
        // The same people as a share of everyone in the app that day.
        aside: share(day) === null ? undefined : `/ ${pct(share(day))}`,
        change: headline((d) => knownTotal(ix, 'hrv', d)),
        note: 'Installs that completed an HRV reading that day, and their share of everyone in the app. A share of people, not of opens.',
        comparisons: [
          ...d7((d) => knownTotal(ix, 'hrv', d)),
          { label: 'Share of active', value: pct(share(day)) },
          ...named('Share', share, (v) => pct(v)),
          ...(fresh ? [{ label: 'Of first runs', value: pct((firstRunReadings / fresh) * 100) }] : []),
          ...(returningOn(ix, day) ? [{ label: 'Of returning', value: pct((Math.max(0, readings - firstRunReadings) / returningOn(ix, day)) * 100) }] : []),
        ],
        splits: [
          { title: 'Store', parts: parts(STORES, hrvE?.platforms ?? {}), format: int },
          ...(ix.hrvMethodFirst && day >= ix.hrvMethodFirst ? [{ title: 'Sensor', parts: parts(SENSORS, hrvE?.slots ?? {}), format: int }] : []),
        ],
        chart: { ...chart('Over the range', (d) => knownTotal(ix, 'hrv', d)), unknownBefore: ix.firstDay.hrv },
      },
      proRetentionSpec(ix, ctx, day, ledger(snap?.load?.sales, snap?.load?.churn, ix.platform)),
      {
        key: 'crash',
        label: 'Crashes / errors',
        value: `${int(f.crashInstalls)} / ${int(f.installs)}`,
        change: headline((d) => faultDay(ix, d).installs),
        note: `Install-days, not phones. Errors count crashes too: ${int(f.occurrences)} occurrences across ${f.signatures} distinct failures, ${int(f.crashOccurrences)} of them crashes${active ? ` (${pct((f.crashInstalls / active) * 100, 1)} of actives)` : ''}.`,
        comparisons: [
          ...named('Crashes', (d) => faultDay(ix, d).crashInstalls),
          ...named('Errors', (d) => faultDay(ix, d).installs),
        ],
        splits: [
          { title: 'Crashes by store', parts: parts(STORES, f.crashPlatforms), format: int },
          { title: 'Errors by store', parts: parts(STORES, f.platforms), format: int },
        ],
        chart: chart('Errors over the range', (d) => faultDay(ix, d).installs, '#e66767'),
      },
    ];
  }, [ix, ctx, day, isToday, at, snap]);

  const ages = useMemo(() => activeByCohort(ix, day), [ix, day]);
  const [whoMode, setWhoMode] = useState<'basic' | 'expanded' | 'status'>('basic');
  const activeTotal = ages.reduce((t, a) => t + a.count, 0);
  const byStatus = whoMode === 'status';

  return (
    <>
      <MetricTiles specs={specs} />
      <Card>
        <StackedBars
          title="Who is using it"
          right={
            <View style={{ width: 214 }}>
              <Segmented
                compact
                options={[
                  { key: 'basic', label: 'Basic' },
                  { key: 'expanded', label: 'Expanded' },
                  { key: 'status', label: 'Status' },
                ]}
                value={whoMode}
                onChange={setWhoMode}
              />
            </View>
          }
          keys={
            byStatus
              ? TIERS
              : [
                  { key: 'trial', label: 'In trial (D0–14)', color: '#199e70' },
                  { key: 'past', label: 'Past trial (D15+)', color: '#c98500' },
                ]
          }
          rows={ages.map((a) => ({ x: `D${a.age}`, values: byStatus ? a.tiers : a.age <= 14 ? { trial: a.count, past: 0 } : { trial: 0, past: a.count } }))}
          format={int}
          summary={`${int(activeTotal)} by install age`}
          // By status the bar is read part by part, so the chart's own per-key line does it.
          readout={byStatus ? undefined : (i) => `D${ages[i].age} / ${int(ages[i].count)} ${ages[i].count === 1 ? 'visitor' : 'visitors'}`}
          detail={whoMode === 'expanded' ? (i) => <CohortBar ix={ix} row={ages[i]} day={day} days={ctx.days} total={activeTotal} /> : undefined}
        />
        <Note>That day's actives by how old their install is. Dominated by the youngest bars means activity is propped up by acquisition; a long tail means older installs keep coming back.</Note>
      </Card>
    </>
  );
}

/* The subscriptions reported on one day, one row per purchase: when that
   install first ran, the store, when it came in, the plan, a check when the store confirmed it
   within an hour of a buy tap, and a button that drafts it into the ledger as
   a sale (the price is the one thing a ping cannot carry). A purchase already
   in the ledger reads Converted. */
function SubsList({ day, platform }: { day: string; platform: UsageIndex['platform'] }) {
  const { snap } = useData();
  const [draft, setDraft] = useState<SubPing | null>(null);
  const rows = useMemo(() => {
    const letter = platform === 'ios' ? 'I' : platform === 'android' ? 'A' : null;
    const out: { key: string; ping: SubPing; verified: boolean; converted: boolean; door: string | null }[] = [];
    subscribePings(snap)
      .filter((p) => p.date === day && (!letter || p.store === letter))
      .forEach((p) => {
        // One row per purchase. Which unit of a shared ping is which is not
        // knowable, so the recorded and the verified ones are listed first.
        for (let i = 0; i < p.count; i++) out.push({ key: `${p.ping}#${i}`, ping: p, verified: i < p.verified, converted: i < p.count - p.remaining, door: p.doors[i] ?? null });
      });
    return out;
  }, [snap, day, platform]);

  return (
    <View style={{ gap: 8 }}>
      <Text style={s.subHead}>Reported on {shortDate(day)}</Text>
      {!rows.length ? <Text style={s.subEmpty}>None reported that day.</Text> : null}
      {rows.map((r) => (
        <View key={r.key} style={s.subRow}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={s.subTitleRow}>
              <Text style={s.subTitle} numberOfLines={1}>
                {pingPlanName(r.ping.planLetter)}
              </Text>
              {r.verified ? <SymbolView name="checkmark.circle.fill" size={14} tintColor={C.up} /> : null}
            </View>
            <Text style={[s.subMeta, num]} numberOfLines={1}>
              Installed {shortDate(r.ping.cohort)} · {r.ping.store === 'I' ? 'iOS' : r.ping.store === 'A' ? 'Android' : 'No store'}
              {pingTime(r.ping) ? ` · ${pingTime(r.ping)}` : ''}
            </Text>
            {r.door ? (
              <Text style={s.subMeta} numberOfLines={1}>
                Bought from {doorName(r.door)}
              </Text>
            ) : null}
          </View>
          <ConvertButton converted={r.converted} onConvert={() => setDraft(r.ping)} />
        </View>
      ))}
      {rows.some((r) => r.verified) ? <Text style={s.subEmpty}>A check means the store confirmed it within an hour of a buy tap.</Text> : null}
      <SaleFromPingSheet ping={draft} onClose={() => setDraft(null)} />
    </View>
  );
}

/* Everything known about one bar of "Who is using it": one cohort on one day.
   It has TWO normals, hence two blocks. Down the cohort's own life: is it
   fading, and how much of what installed is left. Across cohorts at the same
   AGE: is a day-N bar this tall usually. Neither answers the other. The web
   dashboard shows the same thing in its hover card. */
function CohortBar({ ix, row, day, days, total }: { ix: UsageIndex; row: { age: number; cohort: string; count: number }; day: string; days: string[]; total: number }) {
  const norm = cohortNorm(ix, row.cohort, day, days);
  const ages = ageNorm(ix, row.age, day, row.cohort);
  const D = `D${row.age}`;
  const whole = (v: number | null | undefined) => (v === null || v === undefined || !isFinite(v) ? null : `${Math.round(v)}%`);
  /* "was → is", and a percentage only once the base can carry one: a cohort
     is a handful of installs, and one person to two is not "+100%". */
  const move = (label: string, before: number | null | undefined, note?: string): [string, ReactNode, string?] | null => {
    if (before === null || before === undefined || !isFinite(before)) return null;
    const p = pctChange(norm.now, before);
    const was = before >= 10 || before === Math.round(before) ? int(before) : before.toFixed(1);
    return [
      label,
      <>
        {was} → {int(norm.now)}
        {p === null || Math.abs(p) < 0.5 ? null : <Text style={{ color: p > 0 ? C.up : C.down }}> {p > 0 ? '▲' : '▼'} {Math.abs(p).toFixed(0)}%</Text>}
      </>,
      note,
    ];
  };
  const sameDays = norm.range && norm.all && norm.range.days === norm.all.days;
  const mine = [
    norm.size
      ? (['Still here', `${int(norm.now)} of ${int(norm.size)} · ${whole(norm.retained)}`] as [string, ReactNode])
      : (['Still here', int(norm.now), 'installed before the counter'] as [string, ReactNode, string]),
    move('vs the day before', norm.prev),
    move('vs its own average', norm.all?.avg, norm.all ? `over ${int(norm.all.days)} ${norm.all.days === 1 ? 'day' : 'days'}` : undefined),
    sameDays ? null : move('vs its average in range', norm.range?.avg, norm.range ? `over ${int(norm.range.days)} ${norm.range.days === 1 ? 'day' : 'days'}` : undefined),
    norm.peak ? (['Its best day', int(norm.peak.count), `on D${norm.peak.age}`] as [string, ReactNode, string]) : null,
  ];
  const ret = ages.retention;
  const theirs =
    !ages.cohorts && ages.yesterday === null
      ? [['No other cohort', `has reached ${D} yet`] as [string, ReactNode]]
      : [
          move(`The ${D} bar yesterday`, ages.yesterday),
          move(`The usual ${D} bar`, ages.median, ages.cohorts ? `median of ${int(ages.cohorts)}` : undefined),
          ret && ret.available
            ? ([
                `${D} retention`,
                norm.retained === null ? whole(ret.pct) : `${whole(norm.retained)} vs ${whole(ret.pct)}`,
                norm.retained === null ? 'typical · this one never counted' : 'typical',
              ] as [string, ReactNode, string])
            : null,
        ];
  const block = (title: string, lines: ([string, ReactNode, string?] | null)[]) => (
    <View style={s.cbBlock}>
      <Text style={s.cbGroup}>{title}</Text>
      {lines.map((l) =>
        l ? (
          <View key={l[0]} style={s.cbLine}>
            <Text style={s.cbLabel}>{l[0]}</Text>
            <Text style={[s.cbValue, num]}>
              {l[1]}
              {l[2] ? <Text style={s.cbNote}> {l[2]}</Text> : null}
            </Text>
          </View>
        ) : null,
      )}
    </View>
  );
  return (
    <View style={s.cb}>
      <Text style={s.cbHead}>
        {shortDate(row.cohort)} · {row.age} {row.age === 1 ? 'day' : 'days'} old
      </Text>
      <Text style={[s.cbSub, num]}>
        {int(row.count)} of {int(total)} active installs on {shortDate(day)}
      </Text>
      {block(`This cohort${norm.size ? ` · ${int(norm.size)} installed` : ''}`, mine)}
      {block(`${D} across cohorts`, theirs)}
    </View>
  );
}

/* Returning against first runs across the range. On the main screen, under
   the day's own chart, because it is the one range chart read every visit. */
/** The words behind "Other", newest first, inside the platform filter.
 *  Fetched on its own (authenticated, never on the shared report). Deliberately
 *  NOT clipped to the date range: there are only ever a handful, and a short
 *  range used to hide every one of them, which read as the list being gone.
 *  The ones that arrived inside the range are counted in the heading. */
function HeardTexts({ days, platform }: { days: string[]; platform: PlatformKey }) {
  const [rows, setRows] = useState<HeardText[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    api.heardFrom()
      .then((r) => { if (live) setRows(r.rows || []); })
      .catch(() => { if (live) { setRows([]); setFailed(true); } });
    return () => { live = false; };
  }, []);
  if (!rows) return null;
  const first = days[0];
  const last = days[days.length - 1];
  const letter = platform === 'ios' ? 'I' : platform === 'android' ? 'A' : null;
  const shown = rows.filter((r) => !r.dev && (!letter || r.platform === letter));
  const dayOf = (r: HeardText) => (r.at ? easternDay(Date.parse(r.at)) : null);
  const inRange = shown.filter((r) => {
    const d = dayOf(r);
    return !!d && (!first || d >= first) && (!last || d <= last);
  }).length;
  return (
    <>
      <Divider />
      <Text style={[s.subHead, { marginTop: 10, marginBottom: 2 }]}>
        In their words{shown.length ? ` \u00b7 ${int(shown.length)} all time, ${int(inRange)} in range` : ''}
      </Text>
      {failed ? (
        <Note>Could not load the typed answers.</Note>
      ) : shown.length ? (
        <Rows
          rows={shown.slice(0, 50).map((r) => {
            const d = dayOf(r);
            return {
              label: `\u201c${r.text}\u201d`,
              value: r.platform === 'I' ? 'iOS' : r.platform === 'A' ? 'Android' : '?',
              sub: [d ? shortDate(d) : null, r.version ? `v${r.version}` : null].filter(Boolean).join(' \u00b7 ') || undefined,
            };
          })}
        />
      ) : (
        <Note>Nobody has typed an Other answer yet.</Note>
      )}
    </>
  );
}

/** Notes written on the review card instead of a review, newest first, in
 *  full. Like the Other answers, never clipped to the range: they are few,
 *  and each one is worth reading. */
function ReviewNotes({ days, platform }: { days: string[]; platform: PlatformKey }) {
  const [rows, setRows] = useState<HeardText[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    api.reviewNotes()
      .then((r) => { if (live) setRows(r.rows || []); })
      .catch(() => { if (live) { setRows([]); setFailed(true); } });
    return () => { live = false; };
  }, []);
  if (!rows) return null;
  const first = days[0];
  const last = days[days.length - 1];
  const letter = platform === 'ios' ? 'I' : platform === 'android' ? 'A' : null;
  const shown = rows.filter((r) => !r.dev && (!letter || r.platform === letter));
  const dayOf = (r: HeardText) => (r.at ? easternDay(Date.parse(r.at)) : null);
  const inRange = shown.filter((r) => {
    const d = dayOf(r);
    return !!d && (!first || d >= first) && (!last || d <= last);
  }).length;
  return (
    <>
      <Divider />
      <Text style={[s.subHead, { marginTop: 10, marginBottom: 2 }]}>
        {`Notes instead of a review${shown.length ? ` \u00b7 ${int(shown.length)} all time, ${int(inRange)} in range` : ''}`}
      </Text>
      {failed ? (
        <Note>Could not load the notes.</Note>
      ) : shown.length ? (
        shown.slice(0, 50).map((r, i) => {
          const d = dayOf(r);
          const meta = [d ? shortDate(d) : null, r.platform === 'I' ? 'iOS' : r.platform === 'A' ? 'Android' : null, r.version ? `v${r.version}` : null]
            .filter(Boolean).join(' \u00b7 ');
          return (
            <View key={`${r.at}-${i}`} style={{ paddingVertical: 8 }}>
              <Text style={{ color: C.text, fontSize: 14, lineHeight: 20 }}>{`\u201c${r.text}\u201d`}</Text>
              {meta ? <Text style={{ color: C.dim, fontSize: 12, marginTop: 3 }}>{meta}</Text> : null}
            </View>
          );
        })
      ) : (
        <Note>
          No typed notes yet. Until the in-app note box, &quot;Send me a note&quot; opened email, so the taps counted above went to your inbox and
          their text was never stored here.
        </Note>
      )}
    </>
  );
}

const CANCEL_REASON_ROWS = [
  { L: 'E', label: 'Too expensive' },
  { L: 'N', label: 'Not using it' },
  { L: 'T', label: 'Technical issue' },
  { L: 'A', label: 'Not accurate' },
  { L: 'M', label: 'Missing a feature' },
  { L: 'O', label: 'Using another app' },
  { L: 'B', label: 'Feeling better' },
  { L: 'R', label: 'Other' },
  { L: 'W', label: 'Rather not say' },
] as const;
const CANCEL_LABEL: Record<string, string> = Object.fromEntries(CANCEL_REASON_ROWS.map((r) => [r.L, r.label]));

/** Why subscribers start to cancel: the reasons (counters, per install-day),
 *  what the follow-up card got them to do, and the words + device reports
 *  (authenticated, fetched on their own). */
function CancelCard({ ix, days }: { ix: UsageIndex; days: string[] }) {
  const c = slotsOver(ix, 'cxl', days);
  const shown = c.S || 0;
  const reasons = CANCEL_REASON_ROWS.reduce((a, r) => a + (c[r.L] || 0), 0);
  const [rows, setRows] = useState<CancelRow[] | null>(null);
  useEffect(() => {
    let live = true;
    api.cancels().then((r) => { if (live) setRows(r.rows || []); }).catch(() => { if (live) setRows([]); });
    return () => { live = false; };
  }, []);
  const first = days[0];
  const last = days[days.length - 1];
  const letter = ix.platform === 'ios' ? 'I' : ix.platform === 'android' ? 'A' : null;
  const words = (rows || []).filter((r) => {
    if (r.dev) return false;
    if (letter && r.platform !== letter) return false;
    const d = r.at ? easternDay(Date.parse(r.at)) : null;
    return !!d && (!first || d >= first) && (!last || d <= last);
  });
  return (
    <Card title="Why they cancel">
      {shown || reasons ? (
        <>
          <Rows
            rows={[
              { label: 'Opened the cancel survey', value: int(shown), sub: `${int(reasons)} gave a reason · ${int(c.X || 0)} closed it` },
              ...CANCEL_REASON_ROWS.filter((r) => c[r.L]).map((r) => ({
                label: r.label,
                value: `${int(c[r.L])}${reasons ? ` · ${pct((c[r.L] / reasons) * 100, 0)}` : ''}`,
              })),
            ]}
          />
          <Divider />
          <Rows
            rows={[
              { label: 'Tapped the promo year', value: int(c.P || 0) },
              { label: 'Turned on the daily reminder', value: int(c.D || 0) },
              { label: 'Emailed for help', value: int(c.H || 0) },
              { label: 'Went on to the store', value: int(c.C || 0) },
            ]}
          />
        </>
      ) : (
        <Note>Nobody has opened the cancel survey in this range. It ships in 2.2; the lambda must be deployed first.</Note>
      )}
      {words.length ? (
        <>
          <Divider />
          {words.slice(0, 30).map((r, i) => <CancelWords key={`${r.at}-${i}`} row={r} />)}
        </>
      ) : null}
      <Note>
        Counts are installs per day, by letter. Typed answers and device reports (technical and accuracy reasons) are listed newest first; reports hold the
        phone&apos;s build and its redacted error log, never health data.
      </Note>
    </Card>
  );
}

function CancelWords({ row }: { row: CancelRow }) {
  const [open, setOpen] = useState(false);
  const spec = row.report?.specs || {};
  const device = [spec.manufacturer, spec.model, spec.os && `${spec.os} ${spec.osVersion || ''}`.trim(), spec.appVersion && `v${spec.appVersion}`]
    .filter(Boolean).join(' · ');
  const errors = row.report?.errors || [];
  const when = row.at ? shortDate(easternDay(Date.parse(row.at))) : '';
  return (
    <Pressable onPress={() => errors.length && setOpen((o) => !o)} style={{ paddingVertical: 8 }}>
      <Text style={{ color: C.text, fontSize: 14, fontWeight: '600' }}>
        {CANCEL_LABEL[row.reason || ''] || row.reason}
        <Text style={{ color: C.dim, fontWeight: '400' }}>{`  ${when} · ${row.platform === 'I' ? 'iOS' : row.platform === 'A' ? 'Android' : '?'}${row.cohort ? ` · installed ${shortDate(row.cohort)}` : ''}`}</Text>
      </Text>
      {row.text ? <Text style={{ color: C.text, fontSize: 14, marginTop: 3 }}>{`\u201c${row.text}\u201d`}</Text> : null}
      {row.report ? (
        <Text style={{ color: C.dim, fontSize: 12, marginTop: 3 }}>
          {`${device || 'Device unknown'} · ${errors.length ? `${errors.length} logged error${errors.length === 1 ? '' : 's'}${open ? '' : ' (tap)'}` : 'no logged errors'}`}
        </Text>
      ) : null}
      {open ? errors.slice().reverse().map((e, i) => (
        <Text key={i} style={{ color: e.fatal ? C.down : C.dim, fontSize: 12, marginTop: 2 }}>
          {`${e.tag}${e.n > 1 ? ` ×${e.n}` : ''}${e.ageDays !== null ? ` · ${e.ageDays}d ago` : ''}: ${e.msg}`}
        </Text>
      )) : null}
    </Pressable>
  );
}

function GrowthCard({ ix, days, mode, setMode }: { ix: UsageIndex; days: string[]; mode: 'count' | 'share'; setMode: (m: 'count' | 'share') => void }) {
  const growth = days.map((d) => ({ x: d, values: { back: returningOn(ix, d), fresh: newOn(ix, d) } }));
  return (
    <Card>
      <Segmented
        options={[
          { key: 'count', label: 'Count' },
          { key: 'share', label: 'Share' },
        ]}
        value={mode}
        onChange={setMode}
      />
      <StackedBars
        title="Growth & usage"
        keys={WHO}
        rows={growth}
        xLabel={dayDate}
        percent={mode === 'share'}
        summary={`avg ${int(growth.reduce((t, r) => t + r.values.back + r.values.fresh, 0) / Math.max(1, days.length))}/day`}
      />
      <Note>Returning is the line to watch: first runs rise and fall with the store, but only returning activity means the app is holding anyone.</Note>
    </Card>
  );
}

/* ========================================================= THIS RANGE */

function RangeSection({
  ix,
  ctx,
  buildMode,
  setBuildMode,
  weekdayMetric,
  setWeekdayMetric,
  part,
}: {
  /** Which card this is: general usage, the readings, or crashes and errors. */
  part: 'usage' | 'measures' | 'errors';
  ix: UsageIndex;
  ctx: Ctx;
  buildMode: 'count' | 'share';
  setBuildMode: (m: 'count' | 'share') => void;
  weekdayMetric: 'downloads' | 'fresh' | 'back' | 'hrv' | 'ledger' | 'sub';
  setWeekdayMetric: (m: 'downloads' | 'fresh' | 'back' | 'hrv' | 'ledger' | 'sub') => void;
}) {
  const { snap } = useData();
  const { days } = ctx;
  const n = days.length;
  const xl = dayDate;

  const specs = useMemo<MetricSpec[]>(() => {
    const avg = (ds: string[], f: (d: string) => number) => (ds.length ? ds.reduce((t, d) => t + f(d), 0) / ds.length : 0);
    const avgChange = (f: (d: string) => number): Change => {
      if (!ctx.prevDays) return null;
      const prev = avg(ctx.prevDays, f);
      return prev ? { value: avg(days, f), base: prev } : null;
    };
    const mr = measureRate(ix, days);
    const mrPrev = ctx.prevDays ? measureRate(ix, ctx.prevDays) : null;
    const subs = days.reduce((t, d) => t + totalOn(ix, 'sub', d), 0);
    const ev = days.reduce((a, d) => {
      const e = entry(ix, 'sub', d);
      a.V += e?.evidence.V ?? 0;
      a.S += e?.evidence.S ?? 0;
      return a;
    }, { V: 0, S: 0 });
    const installs = days.reduce((t, d) => t + newOn(ix, d), 0);
    const chart = (fn: (d: string) => number | null, color?: string) => ({ title: 'Per day', series: series(days, fn), format: int, color });
    const all: MetricSpec[] = [
      {
        key: 'back',
        label: 'Returning / day',
        value: int(avg(days, (d) => returningOn(ix, d))),
        change: avgChange((d) => returningOn(ix, d)),
        note: 'The line to watch: first runs follow the store, only returning activity means the product is holding anyone.',
        comparisons: ctx.prevDays ? [{ label: `Previous ${n} days`, value: int(avg(ctx.prevDays, (d) => returningOn(ix, d))) }] : [],
        chart: chart((d) => returningOn(ix, d)),
      },
      {
        key: 'installs',
        label: 'Installs in range',
        value: int(installs),
        change: rangeChange(ctx, (d) => newOn(ix, d)),
        splits: [{ title: 'Store', parts: parts(STORES, platformsOver(ix, 'open', days, true)), format: int }],
        chart: chart((d) => newOn(ix, d), '#199e70'),
      },
      {
        key: 'subs',
        label: 'Subscriptions reported',
        value: int(subs),
        change: rangeChange(ctx, (d) => totalOn(ix, 'sub', d)),
        comparisons: [
          { label: 'Restored', value: int(days.reduce((t, d) => t + totalOn(ix, 'rst', d), 0)) },
          { label: 'Lapsed', value: int(days.reduce((t, d) => t + totalOn(ix, 'lap', d), 0)) },
        ],
        splits: [
          { title: 'Store', parts: parts(STORES, platformsOver(ix, 'sub', days)), format: int },
          {
            title: 'How it was known',
            parts: [
              { key: 'V', label: 'Within 1h of a tap', value: ev.V, color: '#199e70' },
              { key: 'S', label: 'No tap', value: ev.S, color: '#c98500' },
              { key: 'O', label: 'Older build', value: Math.max(0, subs - ev.V - ev.S), color: C.unknown },
            ],
            format: int,
          },
        ],
        chart: chart((d) => totalOn(ix, 'sub', d), '#199e70'),
      },
      {
        key: 'active',
        label: 'Active / day',
        value: int(avg(days, (d) => activeOn(ix, d))),
        change: avgChange((d) => activeOn(ix, d)),
        chart: chart((d) => activeOn(ix, d)),
      },
      {
        key: 'act',
        label: 'First readings in range',
        value: int(days.reduce((t, d) => t + totalOn(ix, 'act', d), 0)),
        change: rangeChange(ctx, (d) => knownTotal(ix, 'act', d)),
        splits: [{ title: 'Sensor', parts: parts(SENSORS, slotsOver(ix, 'act', days)), format: int }],
        chart: chart((d) => knownTotal(ix, 'act', d)),
      },
      {
        key: 'rate',
        label: 'Measured per active day',
        value: pct(mr.pct),
        change: null,
        note: `${int(mr.readings)} readings over ${int(mr.active)} active install-days${mr.blind ? `; ${mr.blind} days before the reading counter are left out` : ''}.`,
        comparisons: [{ label: `vs previous ${n} days`, value: mrPrev && mr.pct !== null && mrPrev.pct !== null ? pts(mr.pct - mrPrev.pct) : '–' }],
        chart: {
          title: 'Per day',
          series: series(days, (d) => (known(ix, 'hrv', d) && activeOn(ix, d) ? (totalOn(ix, 'hrv', d) / activeOn(ix, d)) * 100 : null)),
          format: (v: number) => pct(v),
          unknownBefore: ix.firstDay.hrv,
        },
      },
    ];
    // First readings and the measuring rate belong with the readings.
    return all.filter((t) => (t.key === 'act' || t.key === 'rate') === (part === 'measures'));
  }, [ix, ctx, days, n, part]);

  const actSlots = slotsOver(ix, 'act', days);
  const hrvSlots = slotsOver(ix, 'hrv', days.filter((d) => !!ix.hrvMethodFirst && d >= ix.hrvMethodFirst));
  const mr = measureRate(ix, days);
  const knownHrv = days.filter((d) => known(ix, 'hrv', d));
  const half = Math.ceil(knownHrv.length / 2);
  const halves = knownHrv.length >= 6 ? [measureRate(ix, knownHrv.slice(0, half)), measureRate(ix, knownHrv.slice(half))] : null;
  const funnel = captureFunnel(ix, days);
  const saves = saveFunnel(ix, days);
  const camera = captureOutcomes(ix.report, days, ix.platform, 'camera');
  const strap = captureOutcomes(ix.report, days, ix.platform, 'polar');
  const garmin = garminWatches(ix.report, days, ix.platform);
  const sold = doorsOver(ix, days);
  const payDays = days.filter((d) => known(ix, 'pay', d));
  const pays = payDays.reduce((t, d) => t + totalOn(ix, 'pay', d), 0);
  const payActive = payDays.reduce((t, d) => t + activeOn(ix, d), 0);
  const walls = slotsOver(ix, 'pay', days);
  const wallTotal = Object.entries(walls).reduce((t, [k, v]) => (k === 'S' ? t : t + v), 0);
  const topWall = WALLS.filter((w) => w.key !== 'S' && w.key !== '?').sort((a, b) => (walls[b.key] || 0) - (walls[a.key] || 0))[0];
  const proShare = (k: PingKind) => {
    const t = tiersOver(ix, k, days);
    const named = (t.P || 0) + (t.T || 0) + (t.F || 0);
    return named ? ((t.P || 0) / named) * 100 : null;
  };
  const builds = buildsOver(ix, days);
  const versions = Object.keys(builds).sort(compareVersions);
  const topVersions = versions.filter((v) => v !== '?').slice(0, 6);
  const vKeys: Key[] = [
    ...topVersions.map((v, i) => ({ key: v, label: `v${v}`, color: VERSION_RING[i % VERSION_RING.length] })),
    { key: 'other', label: 'Older', color: '#6c6c72' },
    { key: '?', label: 'Not stated', color: '#2e2e33' },
  ];
  const offers = offerFunnel(ix, days);
  const ra = reviewAsks(ix, days);
  const hf = heardFrom(ix, days);
  const fdays = days.map((d) => ({ d, f: faultDay(ix, d) }));
  const lineRows = (lines: { kind: PingKind; L?: string; label: string }[]) =>
    lines
      .map((ln) => {
        const ds = days.filter((d) => known(ix, ln.kind, d));
        const total = ds.reduce((t, d) => t + (ln.L ? slotOn(ix, ln.kind, d, ln.L) : totalOn(ix, ln.kind, d)), 0);
        const act = ds.reduce((t, d) => t + activeOn(ix, d), 0);
        return { label: ln.label, value: int(total), sub: act ? `${pct((total / act) * 100, 1)} of active install-days` : undefined, total };
      })
      .filter((r) => r.total > 0)
      // Most first: each card is a ranking of what people did.
      .sort((a, b) => b.total - a.total);
  const firstFailures = days.reduce((t, d) => t + (knownTotal(ix, 'err', d) ?? 0), 0);
  const plat = platformsOver(ix, 'open', days);

  // Weekday pattern: Monday-first averages, with the most recent of each.
  const weekdayValue = (d: string): number | null => {
    switch (weekdayMetric) {
      case 'downloads': {
        const es = (snap?.load?.entries || []).filter((e) => e.date === d && (ix.platform === 'all' || e.platform === ix.platform));
        return es.length ? es.reduce((t, e) => t + (e.downloads || 0), 0) : null;
      }
      case 'fresh':
        return newOn(ix, d);
      case 'back':
        return returningOn(ix, d);
      case 'hrv':
        return knownTotal(ix, 'hrv', d);
      case 'ledger':
        return (snap?.load?.sales || [])
          .filter((x) => x.date === d && !x.refunded && (ix.platform === 'all' || x.platform === ix.platform))
          .reduce((t, x) => t + x.qty, 0);
      default:
        return totalOn(ix, 'sub', d);
    }
  };
  const wd = WD_MON.map(() => ({ sum: 0, count: 0, last: null as number | null, lastDate: null as string | null }));
  days.forEach((d) => {
    const v = weekdayValue(d);
    if (v === null) return;
    const w = wd[(new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7];
    w.sum += v;
    w.count += 1;
    w.last = v;
    w.lastDate = d;
  });
  const wdRet = retentionByInstallWeekday(ix, ctx.cohorts, 7);

  return (
    <>
      <Text style={[s.rangeSub, num]}>
        {shortDate(ctx.from)} – {shortDate(ctx.last)} · {n} days{part === 'errors' ? ' · install-days, not phones' : ''}
      </Text>
      {part === 'errors' ? null : <MetricTiles specs={specs} />}

      {part === 'measures' ? (
        <>
      <Card>
        <StackedBars
          title="How the first reading is taken"
          keys={lettersOf(SENSORS, actSlots)}
          rows={days.map((d) => ({ x: d, values: known(ix, 'act', d) ? entry(ix, 'act', d)?.slots ?? {} : null }))}
          xLabel={xl}
          summary={`${int(Object.values(actSlots).reduce((a, b) => a + b, 0))} first readings`}
        />
        <Note>Which sensor the activating reading used. Apple Watch exists on iPhone only, so filter to iOS to read its share honestly.</Note>
      </Card>

      <Card>
        <StackedBars
          title="How readings are taken"
          keys={lettersOf(SENSORS, hrvSlots)}
          rows={days.map((d) => ({ x: d, values: ix.hrvMethodFirst && d >= ix.hrvMethodFirst ? entry(ix, 'hrv', d)?.slots ?? {} : null }))}
          xLabel={xl}
          summary={`${int(Object.values(hrvSlots).reduce((a, b) => a + b, 0))} install-days`}
        />
        <Note>Each install counts once a day, under the sensor of that day's first reading.</Note>
      </Card>

      <Card>
        <OverlayBars
          title="Opened vs measured"
          back={{ key: 'open', label: 'Opened', color: C.series }}
          front={{ key: 'hrv', label: 'Measured', color: '#5ac8fa' }}
          rows={days.map((d) => ({ x: d, back: activeOn(ix, d), front: knownTotal(ix, 'hrv', d) }))}
          xLabel={xl}
          summary={pct(mr.pct)}
        />
        <Rows
          rows={[
            { label: 'Measured per active day', value: pct(mr.pct, 1), sub: `${int(mr.readings)} readings / ${int(mr.active)} actives` },
            ...(halves && halves[0].pct !== null && halves[1].pct !== null
              ? [{ label: 'Second half vs first', value: pts(halves[1].pct - halves[0].pct) }]
              : []),
          ]}
        />
        <Note>The gap between the bars is people launching the app without using it, the shape that precedes churn.</Note>
      </Card>

      <Card>
        <OverlayBars
          title="Started vs completed"
          back={{ key: 'cap', label: 'Started', color: '#d95926' }}
          front={{ key: 'hrv', label: 'Completed', color: '#199e70' }}
          rows={days.map((d) => ({ x: d, back: knownTotal(ix, 'cap', d), front: known(ix, 'cap', d) ? knownTotal(ix, 'hrv', d) : null }))}
          xLabel={xl}
          summary={pct(funnel.pct)}
        />
        <Rows
          rows={SENSORS.filter((k) => k.key !== '?')
            .map((k) => ({ k, f: captureFunnel(ix, days, k.key) }))
            .filter((x) => x.f.started > 0)
            .sort((a, b) => b.f.started - a.f.started)
            .map(({ k, f }) => ({ label: k.label, value: pct(f.pct), sub: `${int(f.completed)} of ${int(f.started)} completed` }))}
        />
        <Note>A start with no completion is the app asking for something the person could not give it: a strap that would not pair, a session too long.</Note>
      </Card>

      <Card>
        <OverlayBars
          title="Completed vs saved"
          back={{ key: 'hrv', label: 'Completed', color: '#199e70' }}
          front={{ key: 'sav', label: 'Saved', color: '#5ac8fa' }}
          rows={days.map((d) => ({ x: d, back: known(ix, 'sav', d) ? knownTotal(ix, 'hrv', d) : null, front: knownTotal(ix, 'sav', d) }))}
          xLabel={xl}
          summary={pct(saves.pct)}
        />
        <Rows
          rows={SENSORS.filter((k) => k.key !== '?')
            .map((k) => ({ k, f: saveFunnel(ix, days, k.key) }))
            .filter((x) => x.f.completed > 0 || x.f.saved > 0)
            .sort((a, b) => b.f.completed - a.f.completed)
            .map(({ k, f }) => ({ label: k.label, value: pct(f.pct), sub: `${int(f.saved)} saved, ${int(f.completed)} completed` }))}
        />
        <Note>
          Completed is a reading that ran to its end, before anything judged it. Saved is an entry in the journal. The gap is readings the app declined.
          {ix.firstDay.sav ? '' : ' No build sending the saved counter has reported yet.'}
        </Note>
      </Card>

      <CaptureCard title="Camera readings, per attempt" o={camera} other={{ label: 'Chest strap, same measure', o: strap }} days={days} xLabel={xl} />
      <GarminCard watches={garmin} days={days} xLabel={xl} />
        </>
      ) : part === 'errors' ? (
        <>
      <Card>
        <StackedBars
          title="Crashes a day"
          keys={STORES}
          rows={fdays.map(({ d, f }) => ({ x: d, values: f.crashPlatforms }))}
          xLabel={xl}
          summary={int(fdays.reduce((t, x) => t + x.f.crashInstalls, 0))}
        />
        <Note>Uncaught failures: the app went down in front of somebody.</Note>
      </Card>
      <Card>
        <StackedBars
          title="Failures a day"
          keys={STORES}
          rows={fdays.map(({ d, f }) => ({ x: d, values: f.platforms }))}
          xLabel={xl}
          summary={int(fdays.reduce((t, x) => t + x.f.installs, 0))}
        />
        <Note>Every reported failure, crashes plus everything the app caught and handled.</Note>
      </Card>
        </>
      ) : (
        <>

      <Card>
        <OverlayBars
          title="Opened vs paywalled"
          back={{ key: 'open', label: 'Opened', color: C.series }}
          front={{ key: 'pay', label: 'Paywalled', color: '#c98500' }}
          rows={days.map((d) => ({ x: d, back: activeOn(ix, d), front: knownTotal(ix, 'pay', d) }))}
          xLabel={xl}
          summary={payActive ? pct((pays / payActive) * 100, 1) : '–'}
        />
        <Rows
          rows={[
            { label: 'Met the paywall', value: payActive ? pct((pays / payActive) * 100, 1) : '–', sub: `${int(pays)} of ${int(payActive)} active install-days` },
            { label: 'Subscriptions those days', value: int(payDays.reduce((t, d) => t + totalOn(ix, 'sub', d), 0)) },
          ]}
        />
      </Card>

      <Card>
        <StackedBars
          title="Which wall they meet first"
          keys={lettersOf(WALLS, walls)}
          rows={days.map((d) => ({ x: d, values: known(ix, 'pay', d) ? entry(ix, 'pay', d)?.slots ?? {} : null }))}
          xLabel={xl}
          summary={topWall && walls[topWall.key] ? `${topWall.label} ${pct((walls[topWall.key] / Math.max(1, wallTotal)) * 100)}` : ''}
        />
        <Note>The first wall each install met that day: the app's front door to Pro, not how often each feature is locked. Settings is somebody who went looking.</Note>
      </Card>

      <Card title="Which door sold it">
        {sold.known ? (
          <Rows
            rows={DOORS.filter((k) => sold.doors[k.key])
              .sort((a, b) => sold.doors[b.key] - sold.doors[a.key])
              .map((k) => {
                const met = k.key === 'A' || k.key === 'F' || k.key === 'H' ? offerFunnel(ix, days, k.key).shown : walls[k.key] || 0;
                return {
                  label: k.label,
                  value: int(sold.doors[k.key]),
                  sub: met ? `${int(met)} install-days ${k.key === 'A' || k.key === 'F' || k.key === 'H' ? 'were shown it' : 'met it first'}` : undefined,
                };
              })}
          />
        ) : (
          <Note>{sold.first ? 'No sale in this range named its door.' : 'No sale has named its door yet. Builds from this release on send it.'}</Note>
        )}
        {sold.unknown ? <Note>{int(sold.unknown)} more {sold.unknown === 1 ? 'sale' : 'sales'} in this range did not say: an older build, or a payment that cleared with no buy tap behind it.</Note> : null}
        <Note>The paywall a sale was bought from, by the locked thing that raised it, or the offer card it came from. Sales are every purchase; the count beside each is install-days, so read it as scale, not as a rate.</Note>
      </Card>

      <Card>
        <StackedBars title="Who is in the app" keys={lettersOf(TIERS, tiersOver(ix, 'open', days))} rows={days.map((d) => ({ x: d, values: entry(ix, 'open', d)?.tiers ?? null }))} xLabel={xl} />
        <Rows
          rows={[
            { label: 'Pro share of actives', value: pct(proShare('open'), 1) },
            { label: 'Pro share of people measuring', value: pct(proShare('hrv'), 1) },
            { label: 'Pro share of people meeting walls', value: pct(proShare('pay'), 1) },
          ]}
        />
      </Card>

      <Card>
        <Segmented
          options={[
            { key: 'count', label: 'Count' },
            { key: 'share', label: 'Share' },
          ]}
          value={buildMode}
          onChange={setBuildMode}
        />
        <StackedBars
          title={buildMode === 'share' ? 'How fast a release spreads' : 'What they are running'}
          keys={vKeys}
          rows={days.map((d) => {
            const b = entry(ix, 'open', d)?.builds;
            if (!b) return { x: d, values: null };
            const v: Record<string, number> = {};
            Object.entries(b).forEach(([ver, c]) => {
              const k = ver === '?' ? '?' : topVersions.includes(ver) ? ver : 'other';
              v[k] = (v[k] || 0) + c;
            });
            return { x: d, values: v };
          })}
          xLabel={xl}
          percent={buildMode === 'share'}
          summary={topVersions[0] ? `v${topVersions[0]} ${pct(((builds[topVersions[0]] || 0) / Math.max(1, Object.values(builds).reduce((a, b) => a + b, 0))) * 100)}` : ''}
        />
        <Note>Active installs by app version: the difference between shipped and fixed. An OTA update shows as a near-vertical edge in Share.</Note>
      </Card>

      <Card title="Offers">
        <StackedBars
          title="What became of them"
          keys={OUTCOMES}
          rows={days.map((d) => {
            const f = offerFunnel(ix, [d]);
            return { x: d, values: f.shown || f.accepted || f.dismissed ? { acc: f.accepted, dis: f.dismissed, ign: f.ignored } : null };
          })}
          xLabel={xl}
          summary={`${int(offers.shown)} raised`}
        />
        <Rows
          rows={[
            { label: 'Raised', value: int(offers.shown) },
            { label: 'Accepted', value: `${int(offers.accepted)} · ${pct(offers.acceptPct)}`, sub: 'The buy button was tapped, not a purchase' },
            ...(['A', 'F', 'H'] as const)
              .map((L) => ({ L, f: offerFunnel(ix, days, L) }))
              .filter((x) => x.f.shown > 0)
              .sort((a, b) => b.f.shown - a.f.shown)
              .map(({ L, f }) => ({ label: OFFER_LABEL[L], value: `${pct(f.acceptPct)} accepted`, sub: `${int(f.shown)} shown · ${int(f.dismissed)} dismissed` })),
            /* Buy taps that did not become a subscription, per door (the
               paywall included), by outcome. A cancel is not a failure. */
            ...offerFailureBreakdown(ix.report, days, ix.platform).map((g) => ({
              label: `${g.name}: did not complete`,
              value: int(g.attempts),
              sub: [
                OFFER_FAIL_OUTCOMES.filter((o) => g.outcomes[o]).map((o) => `${int(g.outcomes[o] || 0)} ${o}`).join(' · '),
                g.codes.length ? `top errors: ${g.codes.slice(0, 3).map((c) => `${c.code} ${int(c.attempts)}`).join(', ')}` : '',
              ].filter(Boolean).join(' · '),
            })),
          ]}
        />
      </Card>

      <Card title="Review asks">
        <OverlayBars
          title="Offered vs intent"
          back={{ key: 'off', label: 'Offered', color: '#c98500' }}
          front={{ key: 'int', label: 'Intent', color: '#199e70' }}
          rows={days.map((d) => {
            const r = reviewAsks(ix, [d]);
            return { x: d, back: r.known ? r.offered : null, front: r.cardKnown ? r.intent : null };
          })}
          xLabel={xl}
          summary={ra.known ? `${int(ra.offered)} offered` : ''}
        />
        {ra.known ? (
          <Rows
            rows={[
              { label: 'Offered a review', value: int(ra.offered), sub: `${int(ra.card)} in-app card · ${int(ra.prompt)} store prompt` },
              { label: 'Intent', value: `${int(ra.intent)} · ${pct(ra.intentPct, 1)}`, sub: 'Tapped through to a review or a note, of the cards raised' },
              { label: 'Left a review', value: int(ra.review) },
              { label: 'Sent a note instead', value: int(ra.note), sub: 'Tapped the note button; older builds open email' },
              { label: 'Dismissed the card', value: int(ra.dismissed) },
              { label: 'Neither', value: int(ra.ignored), sub: 'Card raised, nothing tapped' },
            ]}
          />
        ) : (
          <Note>Neither review counter has reported yet. Builds from the release that added them send both.</Note>
        )}
        <ReviewNotes days={days} platform={ix.platform} />
        <Note>
          The in-app card is the app's own, so it reports what was tapped. The store prompt is only ever counted as ASKED: no store says whether the sheet
          appeared, and iOS swallows every ask past three a year. One install meets one of the two asks ever, so the two add up, but intent is a share of the
          cards alone.
          {ra.promptKnown ? '' : ' No store prompt has been asked in this range.'}
        </Note>
      </Card>

      <Card title="How they found us">
        {hf.known && (hf.shown || hf.answered) ? (
          <>
            <Rows
              rows={[
                { label: 'Asked', value: int(hf.shown), sub: `${int(hf.answered)} answered · ${pct(hf.answeredPct, 0)} · ${int(hf.dismissed)} closed it` },
                ...HEARD_ANSWERS.map((a) => {
                  const n = hf.answers[a.L] || 0;
                  const plat = hf.byPlatform[a.L];
                  const split = plat
                    ? a.L === 'A' ? `${int(plat.I)} App Store · ${int(plat.A)} Google Play` : `${int(plat.I)} iOS · ${int(plat.A)} Android`
                    : undefined;
                  return { label: a.label, value: `${int(n)}${hf.answered ? ` · ${pct((n / hf.answered) * 100, 0)}` : ''}`, sub: split };
                }),
              ]}
            />
            {hf.byInstallWeek.length ? (
              <>
                <Divider />
                <Rows
                  rows={hf.byInstallWeek.map((w) => ({
                    label: `Installed week of ${shortDate(w.week)}`,
                    value: int(w.total),
                    sub: HEARD_ANSWERS.filter((a) => w.answers[a.L]).map((a) => `${a.label} ${int(w.answers[a.L])}`).join(' · '),
                  }))}
                />
              </>
            ) : null}
          </>
        ) : (
          <Note>Nobody has been asked in this range yet. The card ships in 2.2; the lambda must be deployed first.</Note>
        )}
        <HeardTexts days={days} platform={ix.platform} />
        <Note>
          Asked once per install, after its first reading, on a calm Journal. Answers are counted by when they arrived; the weeks below are when each
          install first ran. The platform split ignores the filter.
        </Note>
      </Card>

      <CancelCard ix={ix} days={days} />

      <Card title="What people do in there">
        <Rows
          rows={[...lineRows(DO_LINES), { label: 'Installs reporting a first failure', value: int(firstFailures), total: firstFailures }].sort((a, b) => b.total - a.total)}
        />
        <Note>Each line is a headcount for that one thing; somebody who did two of them is in both.</Note>
      </Card>

      <Card title="What they log">
        {lineRows(LOG_LINES).length ? <Rows rows={lineRows(LOG_LINES)} /> : <Note>Nothing logged in this range.</Note>}
        <Note>Logged by hand only: edits, live captures and health imports are not counted.</Note>
      </Card>

      <Card title="What they dig into">
        {lineRows(DIG_LINES).length ? <Rows rows={lineRows(DIG_LINES)} /> : <Note>Nothing in this range.</Note>}
      </Card>


      <Card>
        <StackedBars title="iOS vs Android" keys={STORES} rows={days.map((d) => ({ x: d, values: entry(ix, 'open', d)?.platforms ?? null }))} xLabel={xl} />
        <Rows
          rows={[
            { label: 'iOS share', value: plat.I + plat.A ? pct((plat.I / (plat.I + plat.A)) * 100) : '–' },
            { label: 'Android share', value: plat.I + plat.A ? pct((plat.A / (plat.I + plat.A)) * 100) : '–' },
            { label: 'Named a store', value: plat.I + plat.A + plat.U ? pct(((plat.I + plat.A) / (plat.I + plat.A + plat.U)) * 100) : '–' },
          ]}
        />
        <Note>Always unfiltered: it is what the platform filter is a slice of.</Note>
      </Card>

      <Card title="Weekday pattern">
        <Chips
          options={[
            { key: 'fresh', label: 'First runs' },
            { key: 'back', label: 'Returning' },
            { key: 'hrv', label: 'Readings' },
            { key: 'downloads', label: 'Downloads' },
            { key: 'ledger', label: 'Purchases' },
            { key: 'sub', label: 'Subscribe pings' },
          ]}
          value={weekdayMetric}
          onChange={setWeekdayMetric}
        />
        <WeekdayChart stats={wd.map((w) => ({ avg: w.count ? w.sum / w.count : null, count: w.count, last: w.last, lastDate: w.lastDate }))} />
        <Text style={s.subhead}>D7 retention by install weekday</Text>
        <Rows
          rows={WD_MON.map((w, i) => ({
            label: w,
            value: wdRet[i].available ? pct(wdRet[i].pct) : '–',
            sub: `${int(wdRet[i].installs)} installs${wdRet[i].immature ? ` · ${wdRet[i].immature} too young` : ''}`,
          }))}
        />
      </Card>
        </>
      )}
    </>
  );
}

/* ======================================================= ALL INSTALLS */

function LifeSection({
  part,
  ix,
  ctx,
  curveMode,
  setCurveMode,
  trendAge,
  setTrendAge,
  releases,
}: {
  /** Which card this is: the retention charts, or the measuring ones. */
  part: 'retention' | 'measures';
  ix: UsageIndex;
  ctx: Ctx;
  curveMode: 'all' | 'split';
  setCurveMode: (m: 'all' | 'split') => void;
  trendAge: '1' | '3' | '7' | '14';
  setTrendAge: (a: '1' | '3' | '7' | '14') => void;
  releases: { date: string; label: string }[];
}) {
  const { cohorts } = ctx;
  const installs = cohorts.reduce((t, c) => t + cohortSize(ix, c), 0);

  const specs = useMemo<MetricSpec[]>(() => {
    const tile = (key: string, label: string, r: ReturnType<typeof retentionAt>, note: string): MetricSpec => ({
      key,
      label,
      value: r.available ? pct(r.pct) : '–',
      note,
      comparisons: [
        { label: 'Installs counted', value: int(r.of) },
        { label: 'Of them', value: int(r.kept) },
        ...(r.immature ? [{ label: 'Cohorts too young', value: int(r.immature) }] : []),
        ...(r.small && r.available ? [{ label: 'Sample', value: 'small' }] : []),
      ],
    });
    const all = [
      tile('d1', 'D1 retention', retentionAt(ix, cohorts, 1), 'Opened the app exactly one day after installing.'),
      tile('d7', 'D7 retention', retentionAt(ix, cohorts, 7), 'Opened on exactly day 7.'),
      tile('d14', 'D14 retention', retentionAt(ix, cohorts, 14), 'The last day of the trial.'),
      tile('d30', 'D30 retention', retentionAt(ix, cohorts, 30), 'Opened on exactly day 30.'),
      tile('a0', 'Activated on day 0', activation(ix, cohorts, 0), 'Took a first reading the day they installed.'),
      tile('a7', 'Activated by D7', activation(ix, cohorts, 7), 'Took a first reading within a week.'),
      tile('c7', 'Converted by D7', conversion(ix, cohorts, 7), 'A subscription reported within a week of installing.'),
      tile('c30', 'Converted by D30', conversion(ix, cohorts, 30), 'A subscription reported within 30 days.'),
    ];
    // The activation tiles belong with the readings; the rest are about staying.
    return all.filter((t) => (t.key === 'a0' || t.key === 'a7') === (part === 'measures'));
  }, [ix, cohorts, part]);

  /* Curves start at D1 (D0 is 100% by definition and would flatten every
     other day into the floor) and drop any point resting on fewer than
     SMALL_COHORT installs, which is where a tail turns into noise. */
  const curveAll = curve(ix, cohorts, 60);
  const split = cohorts.length >= 4 ? splitFor(cohorts, releases) : null;
  const splitCurves = split ? [curve(ix, split.earlier, 60), curve(ix, split.recent, 60)] : null;
  const curveLen = Math.max(curveAll.length, ...(splitCurves ? splitCurves.map((c) => c.length) : [0]));
  const ages = Array.from({ length: Math.max(0, curveLen - 1) }, (_, i) => i + 1);
  const xs = ages.map((n0) => `D${n0}`);
  const at = (cv: { n: number; pct: number | null; of?: number }[], n0: number) => {
    const p = cv.find((q) => q.n === n0);
    return p && (p.of === undefined || p.of >= SMALL_COHORT) ? p.pct : null;
  };

  const survivalPoints = [0, 1, 7, 14, 15, 30].map((n0) => ({ n: n0, r: retentionAt(ix, cohorts, n0) })).filter((x) => x.r.available);
  const transition = boundaryTransition(ix, cohorts);

  const presence = presenceCurve(ix, cohorts, 45).filter((p) => p.n >= 1 && p.of >= SMALL_COHORT);
  const intensityRows = [1, 8, 15, 22].map((n0) => ({ n: n0, p: presenceAt(ix, cohorts, n0) })).filter((x) => x.p.available);
  const d3 = presenceAt(ix, cohorts, 3);

  const weeks = presenceByWeek(ix, cohorts, Number(trendAge));
  const lastFull = [...weeks].reverse().find((w) => w.pct !== null && !w.partial);
  const ci = lastFull && lastFull.pct !== null && lastFull.of ? 1.96 * Math.sqrt(((lastFull.pct / 100) * (1 - lastFull.pct / 100)) / lastFull.of) * 100 : null;

  const heat = cohortHeat(ix, cohorts);
  const purchaseAges = eventAges(ix, 'sub');
  const actAges = eventAges(ix, 'act');
  const measuring = measuringCurve(ix, cohorts, 60);
  const habitAges = Array.from({ length: Math.max(0, Math.max(curveAll.length, measuring.length) - 1) }, (_, i) => i + 1);
  const mix = sensorMixByAge(ix, cohorts, 30);
  const mixKeys = SENSORS.filter((k) => mix.some((m) => m.slots[k.key]));

  return (
    <>
      <Text style={[s.rangeSub, num]}>
        {cohorts.length} cohorts born {shortDate(ctx.from)} – {shortDate(ctx.last)} · {int(installs)} installs
      </Text>
      <MetricTiles specs={specs} />
      {part === 'retention' ? (
        <>

      <Card>
        <Segmented
          options={[
            { key: 'all', label: 'All cohorts' },
            { key: 'split', label: 'Earlier vs recent' },
          ]}
          value={curveMode}
          onChange={setCurveMode}
        />
        <Lines
          title="Retention curve"
          xs={xs}
          guide={{ index: 13, label: 'trial ends' }}
          series={
            curveMode === 'split' && split && splitCurves
              ? [
                  { key: 'e', label: split.earlierLabel, color: '#8a8a90', values: ages.map((n0) => at(splitCurves[0], n0)) },
                  { key: 'r', label: split.recentLabel, color: C.series, values: ages.map((n0) => at(splitCurves[1], n0)) },
                ]
              : [{ key: 'all', label: 'Opened on day N', color: C.series, values: ages.map((n0) => at(curveAll, n0)) }]
          }
        />
        <Note>Share of each cohort opening the app exactly N days after installing, pooled over every cohort old enough to reach that day. Attendance, not survival: a skipped day reads as churn.</Note>
      </Card>

      <Card>
        <BarChart
          title="Crossing the boundary"
          series={survivalPoints.map((x) => ({ day: `D${x.n}`, value: x.r.pct ?? 0 }))}
          summary={transition.points === null ? '' : `D14 → D15 ${pts(transition.points)}`}
          format={(v) => pct(v)}
          xLabel={(k) => k}
        />
        <Rows
          rows={[
            { label: 'D14 (last trial day)', value: pct(transition.before.pct, 1), sub: `${int(transition.before.of)} installs old enough for D15` },
            { label: 'D15 (first free day)', value: pct(transition.after.pct, 1) },
            { label: 'Change across the boundary', value: pts(transition.points) },
          ]}
        />
        <Note>Both sides measured over the same installs, so a change cannot be a shifting denominator.</Note>
      </Card>

      <Card>
        <Lines
          title="Still here, or here today?"
          xs={presence.map((p) => `D${p.n}`)}
          guide={presence.findIndex((p) => p.n === 14) >= 0 ? { index: presence.findIndex((p) => p.n === 14), label: 'trial ends' } : undefined}
          series={[
            { key: 'alive', label: 'Alive that week', color: C.series, values: presence.map((p) => p.alive) },
            { key: 'one', label: 'Opened on exactly day N', color: '#8a8a90', dashed: true, values: presence.map((p) => p.dayOne) },
          ]}
        />
        <Rows
          rows={[
            ...(d3.available ? [{ label: 'At D3', value: `${pct(d3.dayOnePct)} vs ${pct(d3.alivePct)}`, sub: 'here that day vs alive that week' }] : []),
            ...intensityRows.map((x) => ({
              label: `Week from D${x.n}`,
              value: x.p.intensity === null ? '–' : `${(x.p.intensity * 7).toFixed(1)} / 7 days`,
              sub: `how often the ${pct(x.p.alivePct)} still alive opened`,
            })),
          ]}
        />
        <Note>Alive is each cohort's busiest day across the week as a floor on how many were still around. The gap to the dashed line is people who are still here but not every day.</Note>
      </Card>

      <Card title="Is retention improving?">
        <Chips
          options={[
            { key: '1', label: 'D1' },
            { key: '3', label: 'D3' },
            { key: '7', label: 'D7' },
            { key: '14', label: 'D14' },
          ]}
          value={trendAge}
          onChange={setTrendAge}
        />
        <BarChart
          title={`Alive at D${trendAge}, by install week`}
          series={weeks.map((w) => ({ day: w.week, value: w.pct ?? 0 }))}
          summary={lastFull ? `${pct(lastFull.pct)}${ci !== null ? ` ±${ci.toFixed(0)}` : ''}` : ''}
          format={(v) => pct(v)}
          xLabel={(k) => `wk ${shortDate(k)}`}
        />
        <Note>
          {ci !== null && ci > 15
            ? 'The newest complete week is too small to read: its 95% interval is wider than 15 points.'
            : 'One age across every weekly cohort in birth order, so a real gain shows as a step rather than being diluted by history.'}
        </Note>
      </Card>

      <Card title="Cohort retention">
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View>
            <View style={s.heatRow}>
              <Text style={[s.heatHead, s.heatFirst]}>Week</Text>
              {MILESTONES.map((m) => (
                <Text key={m} style={s.heatHead}>
                  D{m}
                </Text>
              ))}
            </View>
            {heat.slice(0, 16).map((w) => (
              <View key={w.week} style={s.heatRow}>
                <Text style={[s.heatLabel, s.heatFirst]} numberOfLines={1}>
                  {shortDate(w.week)} <Text style={{ color: C.muted }}>{int(w.size)}</Text>
                </Text>
                {w.cells.map((c) => (
                  <View
                    key={c.n}
                    style={[
                      s.heatCell,
                      c.pct === null ? null : { backgroundColor: `rgba(37,99,235,${(0.12 + (c.pct / 100) * 0.88).toFixed(2)})` },
                      c.partial && { borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', borderStyle: 'dashed' },
                    ]}
                  >
                    <Text style={[s.heatText, num]}>{c.pct === null ? '' : Math.round(c.pct)}</Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
        <Note>Weekly cohorts, newest first, with their size. A dashed cell has some of that week too young for the day.</Note>
      </Card>

      <Card>
        <BarChart
          title="Purchase timing"
          series={purchaseAges.buckets.map((b) => ({ day: b.label, value: b.value }))}
          summary={`${int(purchaseAges.buckets.reduce((t, b) => t + b.value, 0))} purchases`}
          xLabel={(k) => k}
          color="#199e70"
        />
        <Rows
          rows={[
            { label: 'Bought by D7', value: pct(conversion(ix, cohorts, 7).pct, 1) },
            { label: 'Bought by D30', value: pct(conversion(ix, cohorts, 30).pct, 1) },
          ]}
        />
        <Note>How old the install was when a subscription was reported. D15 is the first day on the free tier.</Note>
      </Card>

        </>
      ) : (
        <>
      <Card>
        <BarChart
          title="Activation"
          series={actAges.buckets.map((b) => ({ day: b.label, value: b.value }))}
          summary={`${int(actAges.buckets.reduce((t, b) => t + b.value, 0))} first readings`}
          xLabel={(k) => k}
        />
        <Rows
          rows={[0, 1, 7].map((w) => ({ label: w ? `Activated by D${w}` : 'Activated on day 0', value: pct(activation(ix, cohorts, w).pct, 1) }))}
        />
      </Card>

      <Card>
        <Lines
          title="The habit curve"
          xs={habitAges.map((n0) => `D${n0}`)}
          guide={{ index: 13, label: 'trial ends' }}
          series={[
            { key: 'open', label: 'Opened', color: C.series, values: habitAges.map((n0) => at(curveAll, n0)) },
            { key: 'hrv', label: 'Measured', color: '#5ac8fa', values: habitAges.map((n0) => at(measuring, n0)) },
          ]}
        />
        <Rows
          rows={[1, 7, 14, 30]
            .filter((n0) => habitAges.includes(n0))
            .map((n0) => ({
              label: `D${n0}`,
              value: `${pct(at(curveAll, n0))} · ${pct(at(measuring, n0))}`,
              sub: 'opened · measured',
            }))}
        />
        <Note>Retention and measuring on one axis by install age. The gap between the lines is the finding.</Note>
      </Card>

      <Card>
        <StackedBars
          title="Sensor mix by install age"
          keys={mixKeys}
          rows={mix.map((m) => ({ x: `D${m.n}`, values: m.total ? m.slots : null }))}
          xLabel={(k) => k}
          percent
        />
        <Note>Which sensors readings are taken with as installs get older, as shares of each age's readings.</Note>
      </Card>
        </>
      )}
    </>
  );
}

const s = StyleSheet.create({
  rangeSub: { color: C.dim, fontSize: 12, marginTop: 1 },
  subHead: { color: C.muted, fontSize: 11, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.6 },
  subEmpty: { color: C.muted, fontSize: 12, lineHeight: 17 },
  subRow: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: 'rgba(255,255,255,0.04)', borderRadius: 12, paddingVertical: 9, paddingHorizontal: 12 },
  subTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  subTitle: { color: C.text, fontSize: 14, fontWeight: '700', flexShrink: 1 },
  subMeta: { color: C.dim, fontSize: 12, marginTop: 1 },
  cb: { backgroundColor: 'rgba(255,255,255,0.04)', borderRadius: 14, padding: 12, marginBottom: 12, gap: 2 },
  cbHead: { color: C.text, fontSize: 14, fontWeight: '700' },
  cbSub: { color: C.dim, fontSize: 12 },
  cbBlock: { marginTop: 10, gap: 5 },
  cbGroup: { color: C.muted, fontSize: 11, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.6, marginBottom: 1 },
  cbLine: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 },
  cbLabel: { color: C.dim, fontSize: 13 },
  cbValue: { color: C.text, fontSize: 13, fontWeight: '600', flexShrink: 1, textAlign: 'right' },
  cbNote: { color: C.muted, fontWeight: '500' },
  note: { color: C.muted, fontSize: 12, lineHeight: 17 },
  subhead: { color: C.muted, fontSize: 11, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.6, marginTop: 6 },
  rows: { backgroundColor: 'rgba(255,255,255,0.03)', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 2 },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 9, gap: 10 },
  rowLabel: { color: C.dim, fontSize: 14 },
  rowSub: { color: C.muted, fontSize: 11, marginTop: 1 },
  rowValue: { color: C.text, fontSize: 14, fontWeight: '600' },
  heatRow: { flexDirection: 'row', alignItems: 'center', gap: 3, marginBottom: 3 },
  heatFirst: { width: 78, textAlign: 'left' },
  heatHead: { width: 34, color: C.muted, fontSize: 10, fontWeight: '700', textAlign: 'center' },
  heatLabel: { color: C.dim, fontSize: 11 },
  heatCell: { width: 34, height: 26, borderRadius: 6, backgroundColor: 'rgba(255,255,255,0.03)', alignItems: 'center', justifyContent: 'center' },
  heatText: { color: C.text, fontSize: 11, fontWeight: '600' },
});
