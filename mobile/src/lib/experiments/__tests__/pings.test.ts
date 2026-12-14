import { featureCode, findingCode, logCode, surfaceCode } from '../../ping';

describe('experiment ping letters', () => {
  it('use: started, kept testing, ended, past list', () => {
    expect(['experiment-start', 'experiment-keep', 'experiment-end', 'experiment-past'].map(featureCode)).toEqual(['X', 'K', 'E', 'H']);
  });
  it('fnd: where a result was opened', () => {
    expect(['experiment-insights', 'experiment-journal', 'experiment-past'].map(findingCode)).toEqual(['X', 'J', 'Q']);
  });
  it('log and pay', () => {
    expect(logCode('experiment')).toBe('X');
    expect(surfaceCode('experiments')).toBe('X');
  });
});
