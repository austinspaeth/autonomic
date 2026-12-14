/**
 * A negative experiment can be kept as a custom trigger. Offered only on a
 * negative result, never duplicated (a trigger of the same name, any case,
 * already counts), and the result is pinged once, on the add.
 */
import type { AppState, Experiment } from '../../types';

let mockState: AppState;
jest.mock('../../../store/store', () => ({
  getState: () => mockState,
  save: jest.fn(),
  mutate: jest.fn(),
  ensureDay: jest.fn(),
}));
const mockPing = jest.fn();
jest.mock('../../diagnostics/errorLog', () => ({ logError: jest.fn() }));
jest.mock('../../../store/ping', () => ({ pingFeature: (k: string) => mockPing(k), pingLogged: jest.fn() }));

// eslint-disable-next-line import/first
import { addExperimentAsTrigger, isTriggerNamed } from '../../../store/experiments';
// eslint-disable-next-line import/first
import { typesFor } from '../../typeResolve';

const exp = (verdict: 'negative' | 'positive' | null): Experiment => ({
  id: 'e1', name: 'Late coffee', startDk: '2026-11-01', status: 'concluded',
  ...(verdict ? { result: { verdict } as Experiment['result'] } : {}),
}) as Experiment;

const fresh = (e: Experiment, custom = {}) => {
  mockState = { days: {}, customTypes: custom, hiddenTypes: {}, experiments: { e1: e } } as unknown as AppState;
};

beforeEach(() => mockPing.mockClear());

describe('a negative experiment as a trigger', () => {
  it('adds a custom trigger under the experiment name and pings once', () => {
    fresh(exp('negative'));
    expect(isTriggerNamed(mockState, 'Late coffee')).toBe(false);
    expect(addExperimentAsTrigger('e1')).toBe(true);
    const labels = Object.values(typesFor(mockState, 'triggers')).map((t) => t.label);
    expect(labels).toContain('Late coffee');
    expect(isTriggerNamed(mockState, 'late COFFEE')).toBe(true);
    expect(mockPing).toHaveBeenCalledWith('experiment-trigger');
    // Second tap: already there, nothing new, no second ping.
    expect(addExperimentAsTrigger('e1')).toBe(true);
    expect(Object.values(typesFor(mockState, 'triggers')).filter((t) => t.label === 'Late coffee')).toHaveLength(1);
    expect(mockPing).toHaveBeenCalledTimes(1);
  });

  it('counts a trigger the user made by hand', () => {
    fresh(exp('negative'), { triggers: { 'custom-late-coffee': { label: 'late coffee', icon: 'zap', fields: [], userDefined: true } } });
    expect(isTriggerNamed(mockState, 'Late coffee')).toBe(true);
    expect(addExperimentAsTrigger('e1')).toBe(true);
    expect(mockPing).not.toHaveBeenCalled();
  });

  it('is refused for anything but a negative result', () => {
    for (const v of ['positive', null] as const) {
      fresh(exp(v));
      expect(addExperimentAsTrigger('e1')).toBe(false);
      expect(isTriggerNamed(mockState, 'Late coffee')).toBe(false);
    }
  });
});
