import { assembleSnapshot, waveformMember } from '../snapshotText';

const journal = { version: 1, meta: { lastUpdated: '2026-12-01T00:00:00.000Z' }, days: { '2026-12-01': { readings: [{ id: 'r1' }] } } };
const blobs: Record<string, unknown> = {
  r1: { rrRaw: [800, 812, 790], sampledHr: [{ t: 0, v: 61 }] },
  'sleep:2026-12-01': { sampledHr: [{ t: 0, v: 52 }], stageSpans: [] },
  'odd "id"\\': { rrRaw: [1] },
};

describe('snapshot text', () => {
  it('is the same document the one-shot export produces', () => {
    const members = Object.keys(blobs).map((id) => waveformMember(id, JSON.stringify(blobs[id]))!);
    const text = assembleSnapshot(JSON.stringify(journal), members);
    expect(text).toBe(JSON.stringify({ ...journal, waveforms: blobs }));
    expect(JSON.parse(text)).toEqual({ ...journal, waveforms: blobs });
  });

  it('leaves the journal untouched when there are no waveforms', () => {
    const j = JSON.stringify(journal);
    expect(assembleSnapshot(j, [])).toBe(j);
  });

  it('handles an empty journal object', () => {
    expect(JSON.parse(assembleSnapshot('{}', [waveformMember('a', '{"rrRaw":[1]}')!]))).toEqual({ waveforms: { a: { rrRaw: [1] } } });
  });

  it('drops a blob that would make the whole snapshot unreadable', () => {
    for (const bad of [undefined, null, '', '{"rrRaw":[1,2', 'not json', '[1,2]', '"text"', 'null', '7']) {
      expect(waveformMember('x', bad as string)).toBeNull();
    }
    const members = [waveformMember('good', '{"rrRaw":[1]}'), waveformMember('bad', '{"rrRaw":[')].filter((m): m is string => !!m);
    expect(JSON.parse(assembleSnapshot('{"days":{}}', members))).toEqual({ days: {}, waveforms: { good: { rrRaw: [1] } } });
  });

  it('refuses journal text that is not an object', () => {
    expect(() => assembleSnapshot('[]', ['"a":{}'])).toThrow();
  });
});
