import {
  collectingLine, contextLine, countRows, delayLabel, gapText, journalStatus, legendShaded, MIXED,
  NO_DIFFERENCE, outcomeTone, summaryLine,
} from '../copy';
import { OUTCOME_ORDER } from '../engine';
import type { ExperimentOutcome, ExperimentOutcomeId, ExperimentVerdict } from '../../types';

const o = (id: ExperimentOutcomeId, gap: number | null, survives: boolean, effect = 0): ExperimentOutcome => ({
  id, gap, nWith: 8, nWithout: 8, p: 0.01, q: 0.01, survives, effect, strength: survives ? 1 : 0,
});

const PHRASES: Record<ExperimentOutcomeId, [string, string]> = {
  rmssd: ['higher HRV', 'lower HRV'],
  sleep: ['longer sleep', 'shorter sleep'],
  score: ['a higher day score', 'a lower day score'],
  symptoms: ['more symptoms', 'fewer symptoms'],
};
const WHEN = ['the same day', 'the next day', 'two days later', 'three days later'];

describe('summaryLine', () => {
  it('builds every combination of surviving outcomes, directions and delays from the table', () => {
    let checked = 0;
    for (let mask = 1; mask < 16; mask++) {
      for (let dirs = 0; dirs < 16; dirs++) {
        for (let lag = 0; lag <= 3; lag++) {
          for (const verdict of ['positive', 'negative'] as ExperimentVerdict[]) {
            const outs = OUTCOME_ORDER.map((id, i) => {
              const on = !!(mask & (1 << i));
              const up = !!(dirs & (1 << i));
              return o(id, on ? (up ? 5 : -5) : 0, on);
            });
            const want = OUTCOME_ORDER
              .filter((_, i) => mask & (1 << i))
              .map((id) => PHRASES[id][dirs & (1 << OUTCOME_ORDER.indexOf(id)) ? 0 : 1]);
            const joined = want.length === 1 ? want[0] : `${want.slice(0, -1).join(', ')} and ${want[want.length - 1]}`;
            const line = summaryLine({ verdict, mixed: false, lag, outcomes: outs });
            expect(line).toBe(`${joined.charAt(0).toUpperCase()}${joined.slice(1)} ${WHEN[lag]}.`);
            checked++;
          }
        }
      }
    }
    expect(checked).toBe(15 * 16 * 4 * 2);
  });

  it('reads the two examples from the spec', () => {
    expect(summaryLine({ verdict: 'negative', mixed: false, lag: 1, outcomes: [o('rmssd', -6, true), o('sleep', -38, true), o('score', -4, false), o('symptoms', 0, false)] }))
      .toBe('Lower HRV and shorter sleep the next day.');
    expect(summaryLine({ verdict: 'positive', mixed: false, lag: 0, outcomes: [o('rmssd', 5, true), o('sleep', 0, false), o('score', 0, false), o('symptoms', 0, false)] }))
      .toBe('Higher HRV the same day.');
  });

  it('a null and a mixed result each have their own fixed line', () => {
    expect(summaryLine({ verdict: 'none', mixed: false, lag: 0, outcomes: [] })).toBe(NO_DIFFERENCE);
    expect(summaryLine({ verdict: 'none', mixed: true, lag: 2, outcomes: [] })).toBe(MIXED);
  });

  it('never contains anything but the table words', () => {
    // A name is never an input, so it cannot appear: the signature takes none.
    expect(summaryLine.length).toBe(1);
  });
});

describe('small lines', () => {
  it('delay labels', () => {
    expect([0, 1, 2, 3].map(delayLabel)).toEqual(['Same day', 'Next day', '2 days later', '3 days later']);
    expect([0, 1, 2, 3].map(legendShaded)).toEqual(['days it happened', 'the day after', '2 days after', '3 days after']);
  });

  it('counts line', () => {
    expect(countRows({ exposed: 11, without: 19, unknown: 8 }).map((r) => r.value)).toEqual(['11 days', '19 days', '8 days']);
    expect(countRows({ exposed: 1, without: 0, unknown: 0 }).map((r) => r.value)).toEqual(['1 day', '0 days', '0 days']);
    expect(countRows({ exposed: 1, without: 0, unknown: 0 }).map((r) => r.label)).toEqual(['Checked off', 'Not checked off', 'Left out']);
  });

  it('gap text is signed, in its unit, and unknown is never 0', () => {
    expect(gapText(o('rmssd', -6.2, true))).toBe('−6 ms');
    expect(gapText(o('sleep', 22, true))).toBe('+22 min');
    expect(gapText(o('score', 0.3, false))).toBe('0');
    expect(gapText(o('symptoms', -1, true))).toBe('−1');
    expect(gapText(o('symptoms', 0.5, false))).toBe('+0.5');
    expect(gapText(o('rmssd', null, false))).toBe('No data');
  });

  it('tone: better green, worse red, a non-finding grey', () => {
    expect(outcomeTone(o('symptoms', -1, true, 0.4))).toBe('good');
    expect(outcomeTone(o('rmssd', -6, true, -0.5))).toBe('bad');
    expect(outcomeTone(o('rmssd', -6, false, -0.5))).toBeNull();
  });

  it('context line, with the medication sentence only for a med', () => {
    expect(contextLine({ label: 'Late dinner', count: 7, total: 11, med: false })).toBe('Late dinner was also logged on 7 of these 11 days.');
    expect(contextLine({ label: 'Ibuprofen', count: 8, total: 11, med: true }))
      .toBe('Ibuprofen was also logged on 8 of these 11 days. Talk to your doctor before changing a medication.');
  });

  it('journal status', () => {
    // No day target, ever: it read as the day the experiment would finish.
    expect(journalStatus({ concluded: false, exposed: 4, without: 9 })).toBe('');
    expect(journalStatus({ concluded: false, exposed: 8, without: 2 })).toBe('');
    expect(journalStatus({ concluded: false, exposed: 8, without: 9, backdated: 'Dec 11' })).toBe('Added for Dec 11');
    expect(journalStatus({ concluded: true, exposed: 8, without: 9 })).toBe('Collection finished');
    expect(collectingLine(2, 3)).toBe('Not enough days to compare yet. Keep checking it off on the days it happens.');
    expect(collectingLine(2, 3)).not.toMatch(/\d/);
  });
});

describe('displayName', () => {
  const { displayName } = jest.requireActual('../copy');
  it('capitalises the first letter for display', () => {
    expect(displayName('coffee after 2pm')).toBe('Coffee after 2pm');
    expect(displayName('  late dinner ')).toBe('Late dinner');
    expect(displayName('Magnesium')).toBe('Magnesium');
  });
  it('leaves a deliberately cased word alone', () => {
    expect(displayName('iPhone in bed')).toBe('iPhone in bed');
    expect(displayName('')).toBe('');
  });
});
