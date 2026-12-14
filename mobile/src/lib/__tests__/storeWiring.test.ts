/**
 * The real store module (src/store/store.ts) driven against a fake disk, one
 * "launch" per `launch()`. The pure rules are pinned in journalSlots.test and
 * journalKey.test; this pins that the store actually OBEYS them, which is where
 * every one of these bugs lived.
 *
 * The fake MMKV copies the two behaviours measured against the real library:
 * a store opened with the wrong key (or none) reads as EMPTY, silently, and the
 * first write to it replaces everything that was there.
 */

type FakeFile = { key: string | null; data: Map<string, string> };
const mockDisk = new Map<string, FakeFile>();
const mockOpened: string[] = [];
const mockKeychain: { value: string | null; fail: string | null; writes: number } = { value: null, fail: null, writes: 0 };
const mockErrors: string[] = [];

jest.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}), { virtual: true });

jest.mock('react-native-mmkv', () => ({
  MMKV: class {
    id: string;
    key: string | null;
    constructor(cfg: { id: string; encryptionKey?: string }) {
      this.id = cfg.id;
      this.key = cfg.encryptionKey ?? null;
      mockOpened.push(cfg.id);
      if (!mockDisk.has(cfg.id)) mockDisk.set(cfg.id, { key: this.key, data: new Map() });
    }
    private readable() {
      const f = mockDisk.get(this.id)!;
      return f.key === this.key ? f.data : null;
    }
    getString(k: string) { return this.readable()?.get(k); }
    getBoolean(k: string) { const v = this.readable()?.get(k); return v == null ? undefined : v === 'true'; }
    getAllKeys() { return Array.from(this.readable()?.keys() ?? []); }
    set(k: string, v: unknown) {
      const f = mockDisk.get(this.id)!;
      if (f.key !== this.key) { f.key = this.key; f.data = new Map(); }
      f.data.set(k, String(v));
    }
    delete(k: string) { this.readable()?.delete(k); }
    clearAll() { const f = mockDisk.get(this.id)!; f.key = this.key; f.data = new Map(); }
  },
}), { virtual: true });

jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK: 1,
  getItem: () => {
    if (mockKeychain.fail) throw new Error(mockKeychain.fail);
    return mockKeychain.value;
  },
  setItem: (_k: string, v: string) => {
    if (mockKeychain.fail) throw new Error(mockKeychain.fail);
    mockKeychain.writes++;
    mockKeychain.value = v;
  },
}), { virtual: true });

jest.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n).fill(7) }), { virtual: true });

jest.mock('expo-file-system', () => ({
  Paths: { document: 'doc' },
  File: class {
    name: string;
    constructor(...parts: string[]) { this.name = parts[parts.length - 1]; }
    get exists() { return mockDisk.has(this.name); }
    get size() { return mockDisk.has(this.name) ? 4096 : 0; }
    open() {
      const f = mockDisk.get(this.name)!;
      return { readBytesSync: () => new Uint8Array([f.data.size ? 1 : 0, 0, 0, 0]), close() {} };
    }
    rename(to: string) { mockDisk.set(to, mockDisk.get(this.name)!); mockDisk.delete(this.name); }
    delete() { mockDisk.delete(this.name); }
  },
}), { virtual: true });

jest.mock('expo-constants', () => ({ default: { expoConfig: { version: '2.0.1' } } }), { virtual: true });

// Just enough React for `useStateWhen`: one component's ref and the
// subscription React would hold. No other hook runs in this file.
const mockReact: { ref: { current: unknown } | null; sub: ((cb: () => void) => () => void) | null; get: (() => unknown) | null } = { ref: null, sub: null, get: null };
jest.mock('react', () => ({
  useRef: (init: unknown) => (mockReact.ref ??= { current: init }),
  useSyncExternalStore: (sub: (cb: () => void) => () => void, get: () => unknown) => { mockReact.sub = sub; mockReact.get = get; return get(); },
}));
jest.mock('../diagnostics/errorLog', () => ({ logError: (tag: string) => { mockErrors.push(tag); } }));

const KEY = 'autonomic.journal.v1';
const SECURE = 'autonomic.secure';
const OLD_KEY = 'OLDKEY0123456789';

type Store = typeof import('../../store/store');

function launch(): Store {
  jest.resetModules();
  mockOpened.length = 0;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../store/store') as Store;
}

const journal = (days: number, stamp = '2026-11-30T10:00:00.000Z') => JSON.stringify({
  version: 1,
  settings: {},
  meta: { lastUpdated: stamp, sleepReframed: true },
  days: Object.fromEntries(Array.from({ length: days }, (_, i) => [`2026-01-${String(i + 1).padStart(2, '0')}`, {}])),
});

/** A phone as an earlier build left it: one encrypted copy, key in the Keychain. */
function existingInstall(days = 12) {
  mockKeychain.value = OLD_KEY;
  mockDisk.set(SECURE, { key: OLD_KEY, data: new Map([[KEY, journal(days)]]) });
}

/** Journal and sidecar stores opened this launch. The flags store is not one:
 *  it holds no journal data and is read on every launch. */
const opened = () => mockOpened.filter((id) => id !== 'autonomic.flags');
const dayCount = (s: Store) => Object.keys(s.getState().days).length;
const copy = (id: string) => mockDisk.get(id)?.data.get(KEY);

beforeEach(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
  mockDisk.clear();
  mockErrors.length = 0;
  mockKeychain.value = null;
  mockKeychain.fail = null;
  mockKeychain.writes = 0;
  jest.useFakeTimers();
});
afterEach(() => { jest.useRealTimers(); });

describe('first launch of the two-copy code on an existing install', () => {
  it('loads the journal and changes nothing on disk', () => {
    existingInstall(12);
    const before = copy(SECURE);
    const s = launch();
    expect(s.loadIssue).toBeNull();
    expect(dayCount(s)).toBe(12);
    expect(copy(SECURE)).toBe(before);
    expect(copy(`${SECURE}.b`)).toBeUndefined();
    expect(mockKeychain.writes).toBe(0);
  });

  it('sends the first save to copy B and never touches the old value that launch', () => {
    existingInstall(12);
    const before = copy(SECURE);
    const s = launch();
    // Already loaded: nothing is waiting on anything.
    let told = 0;
    s.onStoreLoaded(() => { told++; });
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();
    expect(copy(SECURE)).toBe(before);
    expect(told).toBe(0);
    expect(Object.keys(JSON.parse(copy(`${SECURE}.b`)!).days)).toHaveLength(13);
  });

  it('reads the newest copy on the next launch, and alternates after that', () => {
    existingInstall(12);
    let s = launch();
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();
    s = launch();
    expect(dayCount(s)).toBe(13);
    expect(s.storeLoadFacts()?.slot).toBe('b');
    const b = copy(`${SECURE}.b`);
    s.mutate((st) => { st.days['2026-12-02'] = s.blankDay(); });
    s.flushSave();
    expect(copy(`${SECURE}.b`)).toBe(b);
    expect(Object.keys(JSON.parse(copy(SECURE)!).days)).toHaveLength(14);
  });
});

describe('an update rolled back and published again', () => {
  it('does not ignore what the older build saved into copy A', () => {
    existingInstall(12);
    let s = launch();
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();                                   // new code: newest is B, 13 days
    // The older build runs for a while. It reads and writes copy A only.
    mockDisk.get(SECURE)!.data.set(KEY, journal(20, '2026-12-05T10:00:00.000Z'));
    s = launch();
    expect(dayCount(s)).toBe(20);
    expect(s.storeLoadFacts()).toMatchObject({ slot: 'a', how: 'foreign' });
    // And the next save does not land on it.
    const a = copy(SECURE);
    s.mutate((st) => { st.days['2026-12-06'] = s.blankDay(); });
    s.flushSave();
    expect(copy(SECURE)).toBe(a);
  });
});

describe('a torn write', () => {
  it('loses only the copy being written: the other one loads', () => {
    existingInstall(12);
    let s = launch();
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();                       // newest is now B
    // The process dies mid-write of B: MMKV discards the file on the next open.
    mockDisk.get(`${SECURE}.b`)!.data.clear();
    s = launch();
    expect(s.loadIssue).toBeNull();
    expect(dayCount(s)).toBe(12);
    expect(s.storeLoadFacts()).toMatchObject({ slot: 'a', fellBack: true });
    jest.runOnlyPendingTimers();
    expect(mockErrors).toContain('store.interrupted');
  });

  it('reports a write marker left set at launch', () => {
    existingInstall(12);
    let s = launch();
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();
    mockDisk.get('autonomic.journal.marker')!.data.set('m', JSON.stringify({ cur: 'b', gen: 1, writing: { slot: 'a', stamp: 'never-landed' } }));
    s = launch();
    expect(dayCount(s)).toBe(13);
    expect(s.storeLoadFacts()).toMatchObject({ marker: 'writing', writing: 'a', slot: 'b' });
    jest.runOnlyPendingTimers();
    expect(mockErrors).toContain('store.interrupted');
  });
});

describe('a key read that throws', () => {
  it('opens no store at all, plaintext included, and writes nothing', () => {
    existingInstall(12);
    const before = copy(SECURE);
    mockKeychain.fail = 'User interaction is not allowed.';
    const s = launch();
    expect(s.loadIssue?.kind).toBe('locked');
    expect(s.storeBlocked()).toBe(true);
    expect(opened()).toEqual([]);
    // Something logs into the blank stand-in while the phone is still locked.
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();
    expect(opened()).toEqual([]);
    expect(mockDisk.has('autonomic')).toBe(false);
    expect(copy(SECURE)).toBe(before);
    expect(mockKeychain.writes).toBe(0);
    expect(s.storeLoadFacts()).toMatchObject({ key: 'threw', keyError: 'locked' });
  });

  it('the waveform sidecar is not opened without its key either', () => {
    existingInstall(12);
    mockDisk.set('autonomic.waveforms', { key: OLD_KEY, data: new Map([['r1', '{"rrRaw":[800,810]}']]) });
    mockKeychain.fail = 'User interaction is not allowed.';
    const s = launch();
    s.storeWaveform('r2', { rrRaw: [900] });
    expect(s.getWaveform('r1')).toBeNull();
    expect(mockDisk.get('autonomic.waveforms')!.data.get('r1')).toBe('{"rrRaw":[800,810]}');
  });

  it('loads the real journal once the key reads, dropping the stand-in', () => {
    existingInstall(12);
    mockKeychain.fail = 'User interaction is not allowed.';
    const s = launch();
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    let told = 0;
    s.onStoreLoaded(() => { told++; });
    expect(told).toBe(0);
    mockKeychain.fail = null;
    expect(s.retryStoreLoad()).toBe(true);
    // Work that read the stand-in and found nothing is asked again, once.
    expect(told).toBe(1);
    expect(s.retryStoreLoad()).toBe(true);
    expect(told).toBe(1);
    expect(s.loadIssue).toBeNull();
    expect(dayCount(s)).toBe(12);
    expect(s.getState().days['2026-12-01']).toBeUndefined();
  });

  it('retries on its own while blocked', () => {
    existingInstall(12);
    mockKeychain.fail = 'User interaction is not allowed.';
    const s = launch();
    mockKeychain.fail = null;
    jest.advanceTimersByTime(6000);
    expect(s.storeBlocked()).toBe(false);
    expect(dayCount(s)).toBe(12);
  });

  it('goes to plaintext only when the person chooses to, and leaves the journal alone', () => {
    existingInstall(12);
    const before = copy(SECURE);
    mockKeychain.fail = 'No keychain is available.';
    let s = launch();
    expect(s.startOverWithoutJournal()).toBe(true);
    expect(s.storeBlocked()).toBe(false);
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();
    expect(copy(SECURE)).toBe(before);
    expect(copy('autonomic')).toBeDefined();
    // The key reads again on a later launch: the bigger journal wins.
    mockKeychain.fail = null;
    s = launch();
    expect(dayCount(s)).toBe(12);
  });
});

describe('key missing with an encrypted journal on disk', () => {
  it('makes no new key, opens nothing and keeps the file', () => {
    existingInstall(12);
    const before = copy(SECURE);
    mockKeychain.value = null;
    const s = launch();
    expect(s.loadIssue?.kind).toBe('keyLost');
    expect(mockKeychain.writes).toBe(0);
    expect(opened()).toEqual([]);
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();
    expect(copy(SECURE)).toBe(before);
  });

  it('moves the files aside, intact, when the person starts over', () => {
    existingInstall(12);
    const before = copy(SECURE);
    mockKeychain.value = null;
    const s = launch();
    expect(s.startOverWithoutJournal()).toBe(true);
    expect(s.loadIssue?.kind).toBe('fresh');
    expect(mockKeychain.writes).toBe(1);
    const aside = Array.from(mockDisk.keys()).find((n) => n.startsWith(`${SECURE}.lost-`));
    expect(aside).toBeDefined();
    expect(mockDisk.get(aside!)!.data.get(KEY)).toBe(before);
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();
    expect(mockDisk.get(aside!)!.data.get(KEY)).toBe(before);
  });

  it('a fresh install still gets a key', () => {
    const s = launch();
    expect(s.loadIssue?.kind).toBe('fresh');
    expect(mockKeychain.writes).toBe(1);
    expect(s.storeLoadFacts()?.key).toBe('new');
  });

  it('a journal MMKV already discarded is not worth blocking on', () => {
    mockDisk.set(SECURE, { key: OLD_KEY, data: new Map() });
    const s = launch();
    expect(s.loadIssue?.kind).toBe('fresh');
  });
});

describe('Clear all data', () => {
  it('empties both copies and leaves a loadable blank journal', () => {
    existingInstall(12);
    let s = launch();
    s.mutate((st) => { st.days['2026-12-01'] = s.blankDay(); });
    s.flushSave();
    s.clearAllData();
    s = launch();
    expect(s.loadIssue).toBeNull();
    expect(dayCount(s)).toBe(0);
  });
});

describe('the sliced snapshot', () => {
  function withWaveforms(): Store {
    existingInstall(3);
    const j = JSON.parse(copy(SECURE)!);
    j.days['2026-01-01'] = { readings: [{ id: 'r1', type: 'hrv', time: '08:00' }, { id: 'r2', type: 'hrv', time: '09:00' }] };
    mockDisk.get(SECURE)!.data.set(KEY, JSON.stringify(j));
    mockDisk.set('autonomic.waveforms', { key: OLD_KEY, data: new Map([
      ['r1', '{"rrRaw":[800,810]}'],
      ['r2', '{"rrRaw":[905]}'],
      ['orphan', '{"rrRaw":[1]}'],
    ]) });
    return launch();
  }

  it('is the same document as the one-shot export, pausing between slices', async () => {
    jest.useRealTimers();
    const s = withWaveforms();
    let pauses = 0;
    const text = await s.serializeStateSliced({ sliceMs: 0, pause: async () => { pauses++; } });
    expect(JSON.parse(text!)).toEqual(JSON.parse(s.serializeState()));
    expect(Object.keys(JSON.parse(text!).waveforms).sort()).toEqual(['r1', 'r2']);
    expect(pauses).toBeGreaterThan(1);
  });

  it('gives up when the journal is erased while it is being built', async () => {
    jest.useRealTimers();
    const s = withWaveforms();
    let first = true;
    const text = await s.serializeStateSliced({
      sliceMs: 0,
      pause: async () => { if (first) { first = false; s.clearAllData(); } },
    });
    expect(text).toBeNull();
  });
});

describe('useStateWhen', () => {
  type State = ReturnType<Store['getState']>;
  /** Mount one component on `deps` and count the re-renders React would make:
   *  one per store change whose snapshot is not the one it last rendered. */
  function watch(s: Store, deps: (st: State) => readonly unknown[]): () => number {
    mockReact.ref = null;
    s.useStateWhen(deps);
    const get = mockReact.get!;
    let last = get();
    let renders = 0;
    mockReact.sub!(() => { const next = get(); if (!Object.is(next, last)) { last = next; renders++; } });
    return () => renders;
  }

  it('re-renders a card only when the slice it names changes', () => {
    existingInstall();
    const s = launch();
    const dk = '2026-01-03';
    const water = watch(s, (st) => [st.days[dk]?.food?.water]);
    const readings = watch(s, (st) => [s.fp(st.days[dk]?.readings)]);
    const history = watch(s, s.historyDeps);

    s.ensureDay(dk).food.water = 1; s.save();
    expect([water(), readings(), history()]).toEqual([1, 0, 1]);

    // Mutated IN PLACE: the fingerprint is what sees it.
    s.upsertEntry(dk, 'readings', { id: 'r1', type: 'restingHr', time: '08:00', note: '' } as never);
    expect([water(), readings(), history()]).toEqual([1, 1, 2]);

    // A settings field assigned in place reaches the history deps only.
    s.getState().settings.units = 'metric'; s.save();
    expect([water(), readings(), history()]).toEqual([1, 1, 3]);

    // A save that changed nothing any of them reads re-renders none of them.
    s.save();
    expect([water(), readings(), history()]).toEqual([1, 1, 3]);
  });
});
