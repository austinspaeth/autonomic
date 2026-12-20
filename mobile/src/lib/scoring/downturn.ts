/**
 * Downturn detection for the Autonomic Outlook card. Scores the trailing week
 * of days and flags a clear worsening trend: a sustained fall from the recent
 * baseline, several consecutive declining days, or one sharp drop. When the
 * journal explains the slide (triggers logged, heavy activity, short sleep, a
 * slipped protocol) the flag names that cause; when the logs are clean it
 * warns the drop may be stress or oncoming sickness — the autonomic system
 * often shifts before symptoms do. Pure: days map in, verdict out.
 */
import { addDays, dateFromKey, todayKey } from '../dates';
import { TRIGGER_TYPES } from '../registry';
import type { CustomTypes } from '../types';
import type { ScoreContext } from './index';
import {
  DEFAULT_PROTOCOL, activityGrade, dayCleanliness, sleepHours, sleepInterruption,
  type DaysMap, type ProtocolSource,
} from './day';
import { keyRange, metricSeries } from '../trends/series';
import { gutDay } from '../digestion';
import { dayScore } from '../trends/metrics';
import { getCycleModel } from '../cycle/ambient';
import { cycleDip, type CycleDip } from '../cycle/pattern';

export type DownturnCause = 'triggers' | 'exertion' | 'sleep' | 'digestion' | 'protocol' | 'cycle' | 'unexplained';

/** One journal finding that could be driving the slide, for the detail sheet. */
export interface DownturnFactor { label: string; value: string; detail: string }

export interface Downturn {
  severity: 'watch' | 'alert';
  /** Points fallen from the recent baseline to today's score. */
  drop: number;
  /** Calendar days the slide covers (for "over the last N days" copy). */
  spanDays: number;
  cause: DownturnCause;
  /** Short label for the crash notification (../reminders) and the sheet. */
  title: string;
  /** The whole warning as ONE sentence carrying its own numbers, for the
   *  Journal card. The card used to render `title` over a separate "Down 8
   *  points over the last 3 days" readout; two lines of chrome to deliver one
   *  fact, and it read as a different kind of object from the Trend card
   *  directly below it. Both are now a single sentence with an emoji. */
  headline: string;
  body: string;
  /** Everything found in the slide window, most likely driver first. */
  factors: DownturnFactor[];
  /**
   * How this slide compares with the same window before this person's past
   * periods (src/lib/cycle/pattern `cycleDip`), when cycle-aware tracking has
   * a pattern to compare with. It changes WORDS only: severity, the card and
   * the crash notification fire exactly as they would without it. A slide no
   * deeper than the usual dip is said to be in line with it (and, when nothing
   * else in the journal explains it, attributed to the cycle); a deeper one is
   * said to be deeper, which is the louder sentence, not the quieter one.
   */
  cycle?: CycleDip;
}

const WINDOW = 8; // days examined, ending at dk
const MIN_SCORED = 4; // scored days required before a trend is trusted
const CEILING = 75; // no warning while today still scores comfortably Good

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

export function detectDownturn(
  days: DaysMap,
  dk: string,
  ctx: ScoreContext = {},
  protocol: ProtocolSource = DEFAULT_PROTOCOL,
  custom?: CustomTypes,
): Downturn | null {
  // Scored-day extraction comes from the shared trend engine (../trends), so
  // "what is this day's score" is answered in exactly one place. The thresholds
  // and the verdict below are deliberately NOT shared: this function fires a
  // crash notification (../reminders), so when it fires is user-visible and
  // safety-adjacent, and it keeps its own tuning.
  const keys = keyRange(dk, WINDOW, addDays);
  const series = metricSeries(days, keys, ['score'], ctx).score;
  const scored: { k: string; s: number }[] = [];
  keys.forEach((k, i) => { const s = series[i]; if (s != null) scored.push({ k, s }); });
  const n = scored.length;
  if (n < MIN_SCORED || scored[n - 1].k !== dk) return null;

  const today = scored[n - 1].s;
  if (today >= CEILING) return null;

  const baseline = mean(scored.slice(0, -2).map((x) => x.s));
  const recent = mean(scored.slice(-2).map((x) => x.s));

  // Consecutive declining steps ending today (a 1-pt wobble doesn't count).
  let slide = 0;
  while (slide < n - 1 && scored[n - 2 - slide].s > scored[n - 1 - slide].s + 1) slide++;
  const slideFall = slide ? scored[n - 1 - slide].s - today : 0;

  const sustained = baseline - recent >= 12 && today <= baseline - 8;
  const stepped = slide >= 2 && slideFall >= 15;
  const sharp = today <= baseline - 20;
  if (!sustained && !stepped && !sharp) return null;

  const drop = Math.round(baseline - today);
  const startIdx = Math.max(0, n - 4);
  const spanDays = Math.max(2, Math.round((dateFromKey(dk).getTime() - dateFromKey(scored[startIdx].k).getTime()) / 86400000));

  // What does the journal say about the slide window? Triggers and heavy
  // activity are attributed directly; a protocol slip only counts when the
  // user actually engaged with that criterion (water logged but short, sleep
  // logged but short, a required med/activity missed) so a day simply not
  // tracked doesn't read as a broken protocol.
  //
  // The CURRENT day is never scanned: it's still in progress, so its water,
  // sleep and meds are simply not entered yet, and counting them would blame
  // the slide on "missed" protocol items the user hasn't reached yet. A past
  // day being viewed is complete, so it stays in the window.
  const scanEnd = dk === todayKey() ? addDays(dk, -1) : dk;
  let trigN = 0, slipDays = 0, shortNights = 0, heavy = 0, heavyDays = 0, windowLen = 0, looseDays = 0, hardDays = 0;
  const trigCounts: Record<string, number> = {};
  const misses: Record<string, { label: string; key: string; days: number }> = {};
  for (let k = scored[startIdx].k; k <= scanEnd; k = addDays(k, 1)) {
    const d = days[k];
    if (!d) continue;
    windowLen++;
    const t = (d.food && d.food.triggers) || {};
    Object.keys(t).forEach((key) => {
      if (t[key] > 0) { trigN += t[key]; trigCounts[key] = (trigCounts[key] || 0) + t[key]; }
    });
    const g = activityGrade(d.activities);
    if (g === 'bad' || g === 'ok') heavyDays++;
    if (g === 'bad') heavy += 2;
    else if (g === 'ok') heavy++;
    const hrs = sleepHours(days, k);
    if ((hrs != null && hrs < 6) || sleepInterruption(d.sleep, ctx).interrupted) shortNights++;
    // Only days ../digestion can speak for; an unlogged gut is not a clean one.
    const gut = gutDay(days, k);
    if (gut && gut.grade === 'loose') looseDays++;
    else if (gut && gut.grade === 'hard') hardDays++;
    const c = dayCleanliness(days, k, protocol, custom);
    const slipped = c ? c.criteria.filter((x) => {
      if (x.pass || x.pending) return false;
      if (x.key === 'triggers') return false; // attributed via trigN above
      if (x.key === 'water') return ((d.food && d.food.water) || 0) > 0;
      if (x.key === 'salt') return ((d.food && d.food.salt) || 0) > 0;
      if (x.key === 'sleep') return !!x.broken;
      return true; // required meds/activities the user explicitly chose
    }) : [];
    if (slipped.length) slipDays++;
    slipped.forEach((x) => {
      const m = misses[x.key] || (misses[x.key] = { label: x.label, key: x.key, days: 0 });
      m.days++;
    });
  }

  // The cycle, when tracking is on and three finished cycles give a dip to
  // compare with. Ranked after everything the journal can name: a trigger
  // logged in the slide is still the first thing to point at, and the cycle
  // only takes the cause when the journal is otherwise clean.
  const model = getCycleModel();
  const scoreMemo = new Map<string, number | null>();
  const scoreOf = (k: string): number | null => {
    if (!scoreMemo.has(k)) scoreMemo.set(k, days[k] ? dayScore(days[k], k, days, ctx) : null);
    return scoreMemo.get(k)!;
  };
  const dip = model ? cycleDip(model, dk, scoreOf) : null;
  const typicalDip = dip?.verdict === 'typical';

  const cause: DownturnCause =
    trigN > 0 ? 'triggers'
    : heavy >= 2 ? 'exertion'
    : shortNights >= Math.min(2, windowLen) ? 'sleep'
    // Loose stools on two days of a slide is a physical explanation (fluid and
    // salt loss) where a protocol slip is a behavioural one, so it ranks first.
    : looseDays >= 2 ? 'digestion'
    : slipDays >= 2 ? 'protocol'
    : typicalDip ? 'cycle'
    : 'unexplained';

  const severity: Downturn['severity'] = today < 45 || drop >= 25 ? 'alert' : 'watch';

  const BODY: Record<DownturnCause, string> = {
    triggers: `${trigN} trigger${trigN === 1 ? '' : 's'} logged in this stretch may be driving it. Cut them out and give your system room to recover.`,
    exertion: 'Activity has run heavy through the slide. This pattern often comes before a post-exertional crash, so scale back and rest.',
    sleep: 'Sleep ran short or interrupted on these nights. An earlier, longer night is the fastest way to turn this around.',
    digestion: `Loose stools on ${looseDays} of these days. That costs fluid and salt, which pulls heart rate up and HRV down, so replace both and rest. If it came on suddenly, you may be fighting something off.`,
    protocol: `Your protocol slipped on ${slipDays} of these days. Getting back to basics usually turns the trend around.`,
    cycle: `Your score has dipped about this far ${dip?.phase === 'menstrual' ? 'around' : 'before'} each of your last ${dip?.cycles ?? 0} periods, so your cycle timing is the most likely part of this. A dip you expected still costs capacity, so plan a lighter few days and keep up fluids and salt if they help you.`,
    unexplained: 'No triggers logged and your protocol is on track, so this may be stress or sickness building. Your autonomic system can signal illness before symptoms start. Take it easy and rest.',
  };
  const title = cause === 'unexplained'
    ? (severity === 'alert' ? 'You may be crashing or getting sick' : 'Something looks off')
    : cause === 'cycle'
      ? (dip?.phase === 'menstrual' ? 'Your usual dip around your period' : 'Your usual dip before your period')
      : (severity === 'alert' ? 'Heading toward a crash' : 'Trending down');

  // Kept to two lines on the card at 15pt, so the lead clause has to be short:
  // the number and the window are the part the reader can act on.
  const span = `${drop} points over the last ${spanDays} days`;
  const when = dip?.phase === 'menstrual' ? 'around' : 'before';
  const headline = dip?.verdict === 'deeper'
    ? `Your score is down more than in your last ${dip.cycles} cycles ${when} a period, ${span}`
    : cause === 'cycle'
      ? `Your score usually dips ${when} your period. This one is in line with your last ${dip!.cycles} cycles`
      : cause === 'unexplained'
        ? (severity === 'alert' ? `You may be crashing or getting sick, down ${span}` : `Something looks off, score down ${span}`)
        : (severity === 'alert' ? `Heading toward a crash, down ${span}` : `Autonomic score trending down ${span}`);

  // Everything found in the window, ordered by how likely it is the driver
  // (mirrors the cause priority above). Empty when the journal is clean.
  const factors: DownturnFactor[] = [];
  Object.keys(trigCounts).sort((a, b) => trigCounts[b] - trigCounts[a]).forEach((t) => {
    const label = custom?.triggers?.[t]?.label || TRIGGER_TYPES[t]?.label || t;
    factors.push({
      label, value: `${trigCounts[t]}×`,
      detail: `Logged ${trigCounts[t] === 1 ? 'once' : `${trigCounts[t]} times`} in this stretch. Known triggers are the most common driver of a slide like this.`,
    });
  });
  if (heavyDays) factors.push({
    label: 'Heavy activity', value: `${heavyDays} day${heavyDays === 1 ? '' : 's'}`,
    detail: 'Activity ran heavy in this stretch. Pushing through a slide often ends in a post-exertional setback, so scale back.',
  });
  if (shortNights && !misses.sleep) factors.push({
    label: 'Sleep', value: `${shortNights} night${shortNights === 1 ? '' : 's'}`,
    detail: 'Short or interrupted sleep in this stretch. An earlier, longer night is the fastest lever to turn the trend around.',
  });
  if (looseDays) factors.push({
    label: 'Loose stools', value: `${looseDays} day${looseDays === 1 ? '' : 's'}`,
    detail: 'Loose stools or diarrhea in this stretch. Losing fluid and salt this way lowers blood volume, which shows up as a higher heart rate and a lower score.',
  });
  if (hardDays >= 2) factors.push({
    label: 'Hard or strained stools', value: `${hardDays} days`,
    detail: 'Hard stools or severe straining in this stretch. Slow digestion often moves with the rest of the autonomic system, so it can be part of the same picture.',
  });
  Object.keys(misses).forEach((k) => {
    const m = misses[k];
    const what = k === 'water' || k === 'salt' ? 'Came up short' : k === 'sleep' ? 'Below your protocol target' : k.startsWith('meds:') ? 'Not taken' : 'Not done';
    factors.push({
      label: m.label, value: `${m.days} day${m.days === 1 ? '' : 's'}`,
      detail: `${what} on ${m.days} of the last ${spanDays} days. Part of your protocol, and slipping it costs recovery capacity.`,
    });
  });

  if (dip) {
    factors.push({
      label: 'Cycle timing',
      value: dip.verdict === 'deeper' ? 'Deeper than usual' : 'In line',
      detail: dip.verdict === 'deeper'
        ? `Down ${dip.drop} points against your own follicular days. In your last ${dip.cycles} cycles the same days dipped ${dip.usualDrop} points on average and ${dip.deepestDrop} at most, so this is more than your cycle usually does.`
        : `Down ${dip.drop} points against your own follicular days. In your last ${dip.cycles} cycles the same days dipped ${dip.usualDrop} points on average and ${dip.deepestDrop} at most.`,
    });
  }

  return { severity, drop, spanDays, cause, title, headline, body: BODY[cause], factors, ...(dip ? { cycle: dip } : {}) };
}
