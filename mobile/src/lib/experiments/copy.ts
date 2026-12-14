/**
 * Every sentence the Experiments feature says, as FIXED TEMPLATES.
 *
 * The name the user typed is shown exactly as typed, as a title, and is never
 * put into a sentence, pluralised, lowercased or turned into a noun: "Coffee
 * after noon days" and "the morning after a walk" are things nobody typed and
 * half of them read wrong. So every line here is built only from the outcomes,
 * the delay and the counts. Descriptive only: never causal, never advice.
 *
 * Pure.
 */
import { fmtGap, MIN_EXPOSED, MIN_WITHOUT } from './engine';
import type { ExperimentOutcome, ExperimentOutcomeId, ExperimentResult, ExperimentVerdict } from '../types';

export type Group = ExperimentVerdict | 'collecting';

export const GROUP_LABEL: Record<Group, string> = {
  positive: 'Has a positive impact',
  negative: 'Has a negative impact',
  none: 'No clear impact',
  collecting: 'Still collecting data',
};

/** Insights section order. */
export const GROUP_ORDER: Group[] = ['positive', 'negative', 'none', 'collecting'];

export const DELAY_LABEL = ['Same day', 'Next day', '2 days later', '3 days later'] as const;
const WHEN = ['the same day', 'the next day', 'two days later', 'three days later'] as const;

export const delayLabel = (lag: number): string => DELAY_LABEL[Math.max(0, Math.min(3, lag))];

export const OUTCOME_LABEL: Record<ExperimentOutcomeId, string> = {
  rmssd: 'Morning RMSSD', sleep: 'Sleep', score: 'Day score', symptoms: 'Symptoms',
};
export const OUTCOME_UNIT: Record<ExperimentOutcomeId, string> = {
  rmssd: 'ms', sleep: 'min', score: 'pts', symptoms: '',
};

/** The phrase each outcome contributes, by the direction its median moved. */
const PHRASE: Record<ExperimentOutcomeId, { up: string; down: string }> = {
  rmssd: { up: 'higher HRV', down: 'lower HRV' },
  sleep: { up: 'longer sleep', down: 'shorter sleep' },
  score: { up: 'a higher day score', down: 'a lower day score' },
  symptoms: { up: 'more symptoms', down: 'fewer symptoms' },
};

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function join(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

export const NO_DIFFERENCE = 'No consistent difference so far.';
export const MIXED = 'Mixed: some measures better, some worse.';

/**
 * The one summary line. Positive and negative name every SURVIVING outcome at
 * the reported delay, heaviest first, in the direction its median moved; a
 * mixed result and a null each get their own fixed line.
 */
export function summaryLine(r: Pick<ExperimentResult, 'verdict' | 'mixed' | 'lag' | 'outcomes'>): string {
  if (r.mixed) return MIXED;
  if (r.verdict === 'none') return NO_DIFFERENCE;
  const parts = r.outcomes
    .filter((o) => o.survives && o.gap != null && o.gap !== 0)
    .map((o) => (o.gap! > 0 ? PHRASE[o.id].up : PHRASE[o.id].down));
  if (!parts.length) return NO_DIFFERENCE;
  return `${cap(join(parts))} ${WHEN[Math.max(0, Math.min(3, r.lag))]}.`;
}

/** "+5", "−38", "0": the signed gap in its own unit. Unknown is "No data". */
export function gapText(o: ExperimentOutcome): string {
  if (o.gap == null) return 'No data';
  const s = fmtGap(o.id, Math.abs(o.gap));
  if (!/[1-9]/.test(s)) return '0';
  const unit = OUTCOME_UNIT[o.id];
  return `${o.gap > 0 ? '+' : '−'}${s}${unit ? ` ${unit}` : ''}`;
}

/** Is this outcome's move a better or a worse one for the person? Null when
 *  it is not a finding (grey). */
export function outcomeTone(o: ExperimentOutcome): 'good' | 'bad' | null {
  if (!o.survives || o.gap == null) return null;
  return o.effect > 0 ? 'good' : o.effect < 0 ? 'bad' : null;
}

const days = (n: number) => (n === 1 ? '1 day' : `${n} days`);

/** "11 days it happened · 19 without · 8 not logged". */
export interface CountRow { label: string; value: string; explain: string }

/**
 * The evidence's day counts, as three labelled rows rather than one line:
 * "0 without" read as nonsense on its own, because what a "without" day IS
 * (a day logged, with this not checked) is the rule the reader most needs.
 */
export function countRows(c: { exposed: number; without: number; unknown: number }): CountRow[] {
  return [
    { label: 'Checked off', value: days(c.exposed), explain: 'Days you checked it off.' },
    { label: 'Not checked off', value: days(c.without), explain: 'Days you logged other things but not this. These are what it is compared against.' },
    { label: 'Left out', value: days(c.unknown), explain: 'Days with nothing else logged, so there is no telling whether it happened.' },
  ];
}

/** The chart legend for the shaded days, which are shifted by the delay. */
export const LEGEND_SHADED = ['days it happened', 'the day after', '2 days after', '3 days after'] as const;
export const legendShaded = (lag: number): string => LEGEND_SHADED[Math.max(0, Math.min(3, lag))];
export const LEGEND_GAPS = 'gaps: days not logged';

export const MED_NOTE = 'Talk to your doctor before changing a medication.';

/** "<label> was also logged on 7 of these 11 days." plus the med line. */
export function contextLine(c: NonNullable<ExperimentResult['context']>): string {
  return `${c.label} was also logged on ${c.count} of these ${c.total} days.${c.med ? ` ${MED_NOTE}` : ''}`;
}

/**
 * The Journal row's second line. It carries NO day target: the first look is
 * at 6 days, but a result arrives only when the pattern is clear, which may be
 * weeks later, so "4 of 6 days" read as a finish line the run would not keep.
 * No honest estimate exists (it depends on how large the effect is), so none
 * is shown anywhere.
 */
export function journalStatus(opts: {
  concluded: boolean;
  exposed: number;
  without: number;
  backdated?: string | null;
}): string {
  if (opts.concluded) return 'Collection finished';
  // A running experiment says nothing: "Still monitoring" was a line on every
  // row every day that told the reader nothing they did not already know.
  return opts.backdated ? `Added for ${opts.backdated}` : '';
}

/** The detail sheet's line for a run still collecting. */
export function collectingLine(exposed: number, without: number): string {
  if (exposed < MIN_EXPOSED || without < MIN_WITHOUT) {
    return 'Not enough days to compare yet. Keep checking it off on the days it happens.';
  }
  return 'Enough days to compare. A result appears once the pattern is clear or the run is long enough to call.';
}

/**
 * An experiment's name as it is SHOWN: the first letter capitalised, so a
 * list reads as a list of titles. Display only; the stored name stays exactly
 * as typed (the start field does not auto-capitalise, so "coffee after 2pm"
 * reads as part of its sentence there). Only the first character changes,
 * and a name whose second letter is already upper case ("iPhone in bed") is
 * left alone, since "IPhone" would be wrong.
 */
export function displayName(name: string): string {
  const s = name.trim();
  if (!s) return s;
  if (s.length > 1 && s[1] !== s[1].toLowerCase()) return s;
  return s[0].toUpperCase() + s.slice(1);
}
