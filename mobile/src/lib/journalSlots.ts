/**
 * The journal is kept as TWO copies, written alternately, each in its OWN
 * MMKV file. Pure logic (the stores are passed in) so every rule below is unit
 * tested without a native module; src/store/store.ts is the wiring.
 *
 * Why two files, and why it has to be files:
 *
 * A journal store holds one key, and MMKV special-cases a single-key store:
 * every `set` OVERWRITES the value in place from offset 0 and only then writes
 * the new CRC (`doOverrideDataWithKey` in MMKV_IO.cpp). A process killed at any
 * point inside that write leaves data and CRC disagreeing, and MMKV's answer on
 * the next open is to discard the file silently (`OnErrorDiscard`): no
 * exception, `getString` returns undefined, the file keeps its size. Measured
 * with a harness that SIGKILLs a writer at a random instant: 295 of 300 kills
 * left an empty store. Two KEYS in one file do not help (35 of 300 still lost
 * the journal, because a full rewrite covers every key), so the second copy
 * lives in a second file. A kill can then only ever tear the copy being
 * written, and the other one is the previous save, intact.
 *
 * The marker (a third, tiny store) says which copy is current and whether a
 * write was in flight. It is an optimisation and a witness, never the only
 * truth: it can be lost the same way, so a load without one compares the two
 * copies instead.
 */

export type Slot = 'a' | 'b';
export const otherSlot = (s: Slot): Slot => (s === 'a' ? 'b' : 'a');

/** What the marker store holds. `stamp` is the `meta.lastUpdated` of the write
 *  in flight, which is how a finished write is told from one that never began. */
export type Marker = {
  cur: Slot | null;
  gen: number;
  writing: { slot: Slot; stamp: string } | null;
  /** The stamp each copy carried when THIS code last wrote or loaded it. A
   *  copy whose stamp no longer matches was written by something that does not
   *  keep the marker, which is an older build (see `loadJournal`). */
  stamps?: Stamps;
};

export type Stamps = Partial<Record<Slot, string>>;

export const BLANK_MARKER: Marker = { cur: null, gen: 0, writing: null };

const isSlot = (v: unknown): v is Slot => v === 'a' || v === 'b';

/** Null for anything that is not a marker this build wrote. An unreadable
 *  marker is NO marker, never a guess. */
export function parseMarker(raw: string | undefined | null): Marker | null {
  if (!raw) return null;
  try {
    const m = JSON.parse(raw);
    if (!m || typeof m !== 'object') return null;
    const cur = isSlot(m.cur) ? m.cur : null;
    const gen = Number.isFinite(m.gen) && m.gen >= 0 ? Math.floor(m.gen) : 0;
    const w = m.writing;
    const writing = w && isSlot(w.slot) ? { slot: w.slot as Slot, stamp: typeof w.stamp === 'string' ? w.stamp : '' } : null;
    if (!cur && !writing) return null;
    const stamps: Stamps = {};
    if (m.stamps && typeof m.stamps === 'object') {
      if (typeof m.stamps.a === 'string') stamps.a = m.stamps.a;
      if (typeof m.stamps.b === 'string') stamps.b = m.stamps.b;
    }
    return { cur, gen, writing, stamps };
  } catch {
    return null;
  }
}

export const encodeMarker = (m: Marker): string => JSON.stringify(m);

export type LoadResult<T> = {
  /** 'ok' a copy decoded · 'fresh' neither copy holds anything · 'corrupt' a
   *  copy holds bytes and none of them decode. */
  kind: 'ok' | 'fresh' | 'corrupt';
  /** The copy used, or null. */
  slot: Slot | null;
  value: T | null;
  /** The raw text of the copy used; for 'corrupt', the bytes that would not decode. */
  raw?: string;
  /** The marker said a write was in flight when the process last stopped. */
  interrupted: boolean;
  /** The copy the marker named could not be used and the other one was. */
  fellBack: boolean;
  /** How the copy was chosen. 'foreign' is copy A rewritten by an older build
   *  after the marker last saw it. */
  how: 'marker' | 'compare' | 'single' | 'foreign' | 'none';
  /** Each copy's stamp as now known, to carry into the next write's marker. */
  stamps: Stamps;
  /** The generation to continue from (the next write is `gen + 1`). */
  gen: number;
};

type Read<T> = { raw: string | undefined; value: T | null; bad: boolean };

/**
 * Choose the copy to load.
 *
 * - A clean marker is trusted: read the copy it names and nothing else, so an
 *   ordinary launch costs exactly what it cost with one copy. If that copy is
 *   empty or will not decode, the other one is used and `fellBack` is set.
 * - A marker with a write in flight is a witness, not an answer. The target
 *   copy is in one of three states: untouched (still the OLDER save), torn
 *   (MMKV discarded it, so it reads empty) or complete (the NEWEST save, the
 *   kill landed after the data and before the marker was cleared). It is the
 *   newest only if it decodes AND carries the stamp the marker recorded.
 * - An OLDER BUILD writes copy A and knows nothing of the marker. If one runs
 *   for a while (an update rolled back) and this code then returns to a marker
 *   saying B is current, B is stale and A holds everything saved since. So
 *   with B current, A is checked against the stamp the marker recorded for it,
 *   and an A that no longer carries that stamp is the newest copy. This is
 *   deliberately NOT a comparison of the two stamps: a phone whose clock was
 *   once set ahead would then prefer a stale copy on every launch.
 * - No marker (first launch of this code, or the marker itself was lost):
 *   compare. One copy alone is used as it is, which is the whole migration
 *   from the single-copy layout: the existing journal IS copy A.
 *
 * `decode` must throw on anything that is not a journal. `stampOf` returns
 * `meta.lastUpdated`, '' when absent.
 */
export function loadJournal<T>(opts: {
  marker: Marker | null;
  read: (slot: Slot) => string | undefined;
  decode: (raw: string) => T;
  stampOf: (value: T) => string;
}): LoadResult<T> {
  const cache: Partial<Record<Slot, Read<T>>> = {};
  const get = (slot: Slot): Read<T> => {
    const hit = cache[slot];
    if (hit) return hit;
    let raw: string | undefined;
    try { raw = opts.read(slot) || undefined; } catch { raw = undefined; }
    let value: T | null = null;
    let bad = false;
    if (raw) {
      try { value = opts.decode(raw); } catch { bad = true; }
    }
    return (cache[slot] = { raw, value, bad });
  };

  const marker = opts.marker;
  const interrupted = !!marker?.writing;
  const gen = marker?.gen ?? 0;
  const used = (slot: Slot, how: LoadResult<T>['how'], fellBack: boolean): LoadResult<T> => {
    const r = get(slot);
    const stamps: Stamps = { ...(marker?.stamps || {}) };
    if (r.value != null) stamps[slot] = opts.stampOf(r.value);
    return { kind: 'ok', slot, value: r.value, raw: r.raw, interrupted, fellBack, how, gen, stamps };
  };
  const nothing = (): LoadResult<T> => {
    const bad = (['a', 'b'] as Slot[]).map(get).find((r) => r.bad);
    return {
      kind: bad ? 'corrupt' : 'fresh', slot: null, value: null, raw: bad?.raw,
      interrupted, fellBack: false, how: 'none', gen, stamps: {},
    };
  };

  if (marker?.writing) {
    const target = marker.writing.slot;
    const t = get(target);
    const o = get(otherSlot(target));
    // Complete: it decodes and it is the write the marker was announcing.
    if (t.value != null && marker.writing.stamp && opts.stampOf(t.value) === marker.writing.stamp) {
      return used(target, 'marker', false);
    }
    // Otherwise the other copy is the last save that certainly finished.
    if (o.value != null) return used(otherSlot(target), 'marker', false);
    // The other copy is gone too. An untouched target is still a real, older
    // journal, and older beats empty.
    if (t.value != null) return used(target, 'marker', true);
    return nothing();
  }

  if (marker?.cur) {
    // Copy A is the only one an older build can write.
    const knownA = marker.cur === 'b' ? marker.stamps?.a : undefined;
    if (knownA) {
      let rawA: string | undefined;
      try { rawA = opts.read('a') || undefined; } catch { rawA = undefined; }
      // The cheap test first: an untouched A still contains its recorded stamp,
      // so an ordinary launch never decodes it.
      if (rawA && !rawA.includes(`"lastUpdated":"${knownA}"`)) {
        const a = get('a');
        if (a.value != null && opts.stampOf(a.value) !== knownA) return used('a', 'foreign', false);
      }
    }
    if (get(marker.cur).value != null) return used(marker.cur, 'marker', false);
    if (get(otherSlot(marker.cur)).value != null) return used(otherSlot(marker.cur), 'marker', true);
    return nothing();
  }

  const a = get('a');
  const b = get('b');
  if (a.value != null && b.value != null) {
    // ISO stamps compare as strings. A tie goes to A, the copy every older
    // build reads.
    return used(opts.stampOf(b.value) > opts.stampOf(a.value) ? 'b' : 'a', 'compare', false);
  }
  if (a.value != null) return used('a', 'single', false);
  if (b.value != null) return used('b', 'single', false);
  return nothing();
}

/** Where the next write goes: never the copy that holds the newest save. With
 *  nothing loaded yet it is A, the copy an older build would read. */
export const nextTarget = (current: Slot | null): Slot => (current ? otherSlot(current) : 'a');

/**
 * Write one save. Order is the whole point:
 *
 *   1. marker: "writing <target>, stamp S"   (the newest copy is untouched)
 *   2. the target copy
 *   3. marker: "current is <target>"
 *
 * A kill before 2 leaves the target as the older save; during 2 leaves it
 * torn; after 2 leaves it complete. `loadJournal` tells the three apart, and
 * in all of them the copy this write did not touch is intact.
 *
 * A marker write that fails is NOT a reason to skip the save: the two copies
 * are still found by comparison. A failed data write throws, and the caller
 * must keep treating `current` as the newest copy, so the retry goes to the
 * same target and the last good copy is never the one overwritten.
 *
 * Returns the marker now in force.
 */
export function writeJournal(opts: {
  current: Slot | null;
  gen: number;
  raw: string;
  stamp: string;
  /** Each copy's stamp as known so far (`LoadResult.stamps`, then each marker returned here). */
  stamps?: Stamps;
  write: (slot: Slot, raw: string) => void;
  writeMarker: (raw: string) => void;
}): Marker {
  const target = nextTarget(opts.current);
  const gen = opts.gen + 1;
  try {
    opts.writeMarker(encodeMarker({ cur: opts.current, gen: opts.gen, writing: { slot: target, stamp: opts.stamp }, stamps: opts.stamps }));
  } catch { /* the copies are still told apart by their stamps */ }
  opts.write(target, opts.raw);
  const done: Marker = { cur: target, gen, writing: null, stamps: { ...(opts.stamps || {}), [target]: opts.stamp } };
  try { opts.writeMarker(encodeMarker(done)); } catch { /* next load sees an interrupted write and resolves it */ }
  return done;
}
