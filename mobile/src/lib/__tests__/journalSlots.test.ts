import {
  BLANK_MARKER, encodeMarker, loadJournal, nextTarget, parseMarker, writeJournal,
  type Marker, type Slot,
} from '../journalSlots';

type Journal = { meta: { lastUpdated: string }; days: Record<string, unknown> };

const journal = (stamp: string, days = 1): string =>
  JSON.stringify({ meta: { lastUpdated: stamp }, days: Object.fromEntries(Array.from({ length: days }, (_, i) => [`d${i}`, {}])) });

const decode = (raw: string): Journal => {
  const p = JSON.parse(raw);
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('not a journal');
  return p as Journal;
};
const stampOf = (j: Journal) => j.meta?.lastUpdated ?? '';

/** Two copies and a marker, standing in for three MMKV files. */
function disk(init?: { a?: string; b?: string; marker?: Marker | null }) {
  const d: { a?: string; b?: string; marker?: string } = {
    a: init?.a, b: init?.b, marker: init?.marker ? encodeMarker(init.marker) : undefined,
  };
  const load = () => loadJournal({ marker: parseMarker(d.marker), read: (s: Slot) => d[s], decode, stampOf });
  return { d, load };
}

/** Save through the real write order, optionally dying at a step. `tear`
 *  models what MMKV does to a file whose write was cut off: it reads empty. */
function save(
  t: ReturnType<typeof disk>,
  at: { slot: Slot | null; gen: number; stamps?: Marker['stamps'] },
  stamp: string,
  die?: 'beforeData' | 'duringData' | 'afterData',
): Marker | null {
  let step = 0;
  try {
    return writeJournal({
      current: at.slot,
      gen: at.gen,
      stamps: at.stamps,
      raw: journal(stamp),
      stamp,
      writeMarker: (raw) => {
        step++;
        if (step === 2 && die === 'afterData') throw new Error('killed');
        t.d.marker = raw;
      },
      write: (slot, raw) => {
        if (die === 'beforeData') throw new Error('killed');
        if (die === 'duringData') { t.d[slot] = undefined; throw new Error('killed'); }
        t.d[slot] = raw;
      },
    });
  } catch {
    return null;
  }
}

describe('parseMarker', () => {
  it('reads back what encodeMarker wrote', () => {
    const m: Marker = { cur: 'b', gen: 7, writing: { slot: 'a', stamp: '2026-01-01T00:00:00.000Z' }, stamps: { a: 'x', b: 'y' } };
    expect(parseMarker(encodeMarker(m))).toEqual(m);
  });
  it('treats anything unreadable as no marker', () => {
    for (const raw of [undefined, null, '', 'nope', '[]', '{}', '{"cur":"c"}', encodeMarker(BLANK_MARKER)]) {
      expect(parseMarker(raw as string)).toBeNull();
    }
  });
});

describe('migration from the single-copy layout', () => {
  it('loads the existing journal as copy A, with no marker and no copy B', () => {
    const t = disk({ a: journal('2026-11-01T10:00:00.000Z', 165) });
    const r = t.load();
    expect(r.kind).toBe('ok');
    expect(r.slot).toBe('a');
    expect(r.how).toBe('single');
    expect(r.interrupted).toBe(false);
    expect(Object.keys(r.value!.days)).toHaveLength(165);
  });

  it('loading writes nothing: the old value is exactly as it was', () => {
    const before = journal('2026-11-01T10:00:00.000Z', 165);
    const t = disk({ a: before });
    t.load();
    expect(t.d).toEqual({ a: before, b: undefined, marker: undefined });
  });

  it('sends the first save to copy B and leaves the old value untouched', () => {
    const before = journal('2026-11-01T10:00:00.000Z', 165);
    const t = disk({ a: before });
    const r = t.load();
    const m = save(t, { slot: r.slot, gen: r.gen }, '2026-12-01T09:00:00.000Z');
    expect(m).toMatchObject({ cur: 'b', gen: 1, writing: null });
    expect(t.d.a).toBe(before);
    expect(t.load().slot).toBe('b');
  });

  it('survives the first save being cut off at any point', () => {
    for (const die of ['beforeData', 'duringData', 'afterData'] as const) {
      const before = journal('2026-11-01T10:00:00.000Z', 165);
      const t = disk({ a: before });
      const r = t.load();
      save(t, { slot: r.slot, gen: r.gen }, '2026-12-01T09:00:00.000Z', die);
      const after = t.load();
      expect(after.kind).toBe('ok');
      expect(after.interrupted).toBe(true);
      // Never empty, and never older than what was there before.
      expect(stampOf(after.value!) >= '2026-11-01T10:00:00.000Z').toBe(true);
      expect(t.d.a).toBe(before);
    }
  });

  it('is a fresh install when neither copy holds anything', () => {
    const r = disk().load();
    expect(r.kind).toBe('fresh');
    expect(r.slot).toBeNull();
    expect(nextTarget(r.slot)).toBe('a');
  });
});

describe('a torn write in one copy', () => {
  it('falls back to the other copy when the current one reads empty', () => {
    // MMKV discarded copy B (the marker's current) and nothing says a write was in flight.
    const t = disk({ a: journal('2026-11-30T10:00:00.000Z', 40), marker: { cur: 'b', gen: 9, writing: null } });
    const r = t.load();
    expect(r.kind).toBe('ok');
    expect(r.slot).toBe('a');
    expect(r.fellBack).toBe(true);
    expect(Object.keys(r.value!.days)).toHaveLength(40);
  });

  it('falls back when the current copy holds bytes that do not decode', () => {
    const t = disk({ a: journal('2026-11-30T10:00:00.000Z'), b: '{"meta":', marker: { cur: 'b', gen: 9, writing: null } });
    const r = t.load();
    expect(r.slot).toBe('a');
    expect(r.fellBack).toBe(true);
  });

  it('with no marker at all, one good copy is still found', () => {
    expect(disk({ b: journal('2026-11-30T10:00:00.000Z') }).load().slot).toBe('b');
    expect(disk({ a: 'garbage', b: journal('2026-11-30T10:00:00.000Z') }).load().slot).toBe('b');
  });

  it('reads only the current copy on a clean launch', () => {
    const reads: Slot[] = [];
    loadJournal({
      marker: { cur: 'b', gen: 3, writing: null },
      read: (s) => { reads.push(s); return journal('2026-11-30T10:00:00.000Z'); },
      decode, stampOf,
    });
    expect(reads).toEqual(['b']);
  });

  it('is corrupt, with the bytes kept, when nothing decodes', () => {
    const r = disk({ a: 'not json', marker: { cur: 'a', gen: 1, writing: null } }).load();
    expect(r.kind).toBe('corrupt');
    expect(r.raw).toBe('not json');
    expect(r.value).toBeNull();
  });
});

describe('the write marker set at launch', () => {
  const older = '2026-11-29T10:00:00.000Z';
  const newer = '2026-11-30T10:00:00.000Z';
  const next = '2026-12-01T10:00:00.000Z';
  const writing = (stamp: string): Marker => ({ cur: 'b', gen: 4, writing: { slot: 'a', stamp } });

  it('target untouched: uses the other copy, which is the newer save', () => {
    const r = disk({ a: journal(older), b: journal(newer), marker: writing(next) }).load();
    expect(r.interrupted).toBe(true);
    expect(r.slot).toBe('b');
    expect(stampOf(r.value!)).toBe(newer);
  });

  it('target torn: uses the other copy', () => {
    const r = disk({ b: journal(newer), marker: writing(next) }).load();
    expect(r.interrupted).toBe(true);
    expect(r.slot).toBe('b');
  });

  it('target complete: uses it, because it carries the stamp the marker announced', () => {
    const r = disk({ a: journal(next), b: journal(newer), marker: writing(next) }).load();
    expect(r.interrupted).toBe(true);
    expect(r.slot).toBe('a');
    expect(stampOf(r.value!)).toBe(next);
  });

  it('does not depend on the clock: an untouched target stamped LATER is still not the write', () => {
    // The phone's clock went backwards between two saves.
    const r = disk({ a: journal('2027-01-01T00:00:00.000Z'), b: journal(newer), marker: writing(next) }).load();
    expect(r.slot).toBe('b');
  });

  it('other copy gone too: an older journal still beats an empty one', () => {
    const r = disk({ a: journal(older), marker: writing(next) }).load();
    expect(r.kind).toBe('ok');
    expect(r.slot).toBe('a');
    expect(r.fellBack).toBe(true);
  });
});

describe('writeJournal', () => {
  it('alternates copies and counts generations', () => {
    const t = disk();
    let at: { slot: Slot | null; gen: number } = { slot: null, gen: 0 };
    const targets: (Slot | null)[] = [];
    for (let i = 0; i < 4; i++) {
      const m = save(t, at, `2026-12-0${i + 1}T00:00:00.000Z`)!;
      targets.push(m.cur);
      at = { slot: m.cur, gen: m.gen };
    }
    expect(targets).toEqual(['a', 'b', 'a', 'b']);
    expect(at.gen).toBe(4);
    expect(parseMarker(t.d.marker)).toMatchObject({ cur: 'b', gen: 4, writing: null });
  });

  it('a failed write is retried on the SAME copy, never over the last good one', () => {
    const t = disk();
    const first = save(t, { slot: null, gen: 0 }, '2026-12-01T00:00:00.000Z')!;       // -> a
    const good = t.d.a;
    const at = { slot: first.cur, gen: first.gen };
    expect(save(t, at, '2026-12-02T00:00:00.000Z', 'beforeData')).toBeNull();         // b fails
    // The caller keeps `at` after a throw, so the retry targets b again.
    const retry = save(t, at, '2026-12-03T00:00:00.000Z')!;
    expect(retry.cur).toBe('b');
    expect(t.d.a).toBe(good);
  });

  it('still saves when the marker store cannot be written', () => {
    const d: { a?: string; b?: string } = {};
    const m = writeJournal({
      current: null, gen: 0, raw: journal('2026-12-01T00:00:00.000Z'), stamp: '2026-12-01T00:00:00.000Z',
      write: (slot, raw) => { d[slot] = raw; },
      writeMarker: () => { throw new Error('marker store gone'); },
    });
    expect(m.cur).toBe('a');
    expect(d.a).toBeDefined();
    // And with no marker the copy is found by comparison.
    expect(loadJournal({ marker: null, read: (s) => d[s], decode, stampOf }).slot).toBe('a');
  });

  it('never loses the journal, whichever step of whichever save the process dies in', () => {
    for (const die of ['beforeData', 'duringData', 'afterData'] as const) {
      for (let killAt = 1; killAt <= 6; killAt++) {
        const t = disk();
        let at: { slot: Slot | null; gen: number } = { slot: null, gen: 0 };
        let lastGood = '';
        for (let i = 1; i <= killAt; i++) {
          const stamp = `2026-12-${String(i).padStart(2, '0')}T00:00:00.000Z`;
          const dying = i === killAt ? die : undefined;
          const m = save(t, at, stamp, dying);
          if (m) { at = { slot: m.cur, gen: m.gen }; lastGood = stamp; }
          // A kill after the data landed still produced a complete, newer copy.
          else if (dying === 'afterData') lastGood = stamp;
        }
        const r = t.load();
        if (killAt === 1 && die !== 'afterData') {
          // The very first save of a fresh install: there was nothing to lose.
          expect(r.kind).toBe('fresh');
        } else {
          expect(r.kind).toBe('ok');
          expect(stampOf(r.value!)).toBe(lastGood);
        }
      }
    }
  });
});

describe('an older build that wrote copy A behind the marker', () => {
  const t0 = '2026-11-28T10:00:00.000Z';
  const t1 = '2026-11-29T10:00:00.000Z';

  /** This code loads a single-copy install and saves once, so B is current. */
  function onNewCode() {
    const t = disk({ a: journal(t0, 10) });
    const r = t.load();
    const m = save(t, { slot: r.slot, gen: r.gen, stamps: r.stamps }, t1)!;
    expect(m).toMatchObject({ cur: 'b', stamps: { a: t0, b: t1 } });
    return t;
  }

  it('an untouched A leaves B current, and A is never decoded', () => {
    const t = onNewCode();
    let decodes = 0;
    const r = loadJournal({
      marker: parseMarker(t.d.marker), read: (s: Slot) => t.d[s],
      decode: (raw) => { decodes++; return decode(raw); }, stampOf,
    });
    expect(r.slot).toBe('b');
    expect(r.how).toBe('marker');
    expect(decodes).toBe(1);
  });

  it('an A rewritten by the older build is the newest copy', () => {
    const t = onNewCode();
    t.d.a = journal('2026-11-30T08:00:00.000Z', 14);   // rolled back: saves went to A only
    const r = t.load();
    expect(r.slot).toBe('a');
    expect(r.how).toBe('foreign');
    expect(Object.keys(r.value!.days)).toHaveLength(14);
  });

  it('is decided by the recorded stamp, not the clock: an A stamped EARLIER still wins', () => {
    const t = onNewCode();
    t.d.a = journal('2020-01-01T00:00:00.000Z', 14);   // the older build ran with the clock wrong
    expect(t.load().slot).toBe('a');
  });

  it('a clock once set ahead cannot make a stale A win', () => {
    // A was written by THIS code with a future stamp, then B with the clock corrected.
    const t = disk();
    let at: { slot: Slot | null; gen: number; stamps?: Marker['stamps'] } = { slot: null, gen: 0 };
    for (const stamp of ['2031-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z']) {
      const m = save(t, at, stamp)!;
      at = { slot: m.cur, gen: m.gen, stamps: m.stamps };
    }
    const r = t.load();
    expect(r.slot).toBe('b');
    expect(stampOf(r.value!)).toBe('2026-12-01T00:00:00.000Z');
  });

  it('goes on alternating from the adopted copy', () => {
    const t = onNewCode();
    t.d.a = journal('2026-11-30T08:00:00.000Z', 14);
    const r = t.load();
    const m = save(t, { slot: r.slot, gen: r.gen, stamps: r.stamps }, '2026-12-01T00:00:00.000Z')!;
    expect(m.cur).toBe('b');
    expect(t.load()).toMatchObject({ slot: 'b', how: 'marker' });
  });

  it('a torn A is not mistaken for a foreign write', () => {
    const t = onNewCode();
    t.d.a = undefined;
    expect(t.load()).toMatchObject({ slot: 'b', how: 'marker' });
  });
});
