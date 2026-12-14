/**
 * Single-object app state persisted to MMKV under `autonomic.journal.v1`, as
 * TWO copies written alternately in separate files (src/lib/journalSlots.ts),
 * so a save cut off by the process dying can only cost the copy being written.
 * Every mutation flows through `save()`, which stamps meta.lastUpdated — never
 * write MMKV directly. A tiny external store + useSyncExternalStore gives React
 * components a synchronous, always-current view.
 *
 * The disk write is debounced (src/lib/persist.ts): save() updates memory and
 * notifies React synchronously, while the stringify + MMKV write coalesces
 * behind a short trailing delay, flushed whenever the app leaves the
 * foreground. HRV waveform arrays (rrRaw, sampledHr, …) live OUTSIDE the
 * journal in a sidecar MMKV instance keyed by reading id (src/lib/waveforms.ts),
 * so the per-mutation stringify stays O(journal-without-waveforms) — small —
 * no matter how many live sessions accumulate.
 */
import { useRef, useSyncExternalStore } from 'react';
import { AppState as RNAppState } from 'react-native';
import { MMKV } from 'react-native-mmkv';
import { keyOf, todayKey } from '../lib/dates';
import { buildCycleModel, getCycleModel as getCycleModelSafe, setCycleModel, type CycleModel } from '../lib/cycle';
import { SCHEMA_VERSION, assertImportVersion, blankDay, defaultState, isPlainObject, migrate } from '../lib/migrate';
import { createDebouncedWriter } from '../lib/persist';
import { logError } from '../lib/diagnostics/errorLog';
import { interruptedMessage } from '../lib/errorReport';
import { migrateLegacyJournal, type KVStore } from '../lib/storeMigration';
import { keyErrorWord, resolveKey, type KeyOutcome } from '../lib/journalKey';
import { loadJournal, parseMarker, writeJournal, type Marker, type Slot, type Stamps } from '../lib/journalSlots';
import { plainFallbackChosen, setPlainFallbackChosen, versionRun } from '../lib/storeMemory';
import { assembleSnapshot, waveformMember } from '../lib/snapshotText';
import { stampImportedHrvCoverage } from '../lib/hrvQuality';
import { pruneDue } from '../lib/waveformPrune';
import { lastPruneAt, noteWaveformPrune } from '../lib/waveformPruneMemory';
import { fillWatchHrvBands } from '../lib/hrvBands';
import { markDeclinedKeys } from '../lib/health/declined';
import { resetFindingMemory } from '../lib/insights/findingMemory';
import { resetPressureMemory } from '../lib/insights/pressureMemory';
import { resetInsightsCache } from '../lib/insights/cache';
import { setInsightsAnchor } from '../lib/insights/anchorMemory';
import { resetTrendMemory } from '../lib/trends/memory';
import { resetPauseMemory } from '../lib/budget/pauseMemory';
import { resetAlertMemory } from '../lib/budget/alertMemory';
import { importFingerprint } from '../lib/health/updateSet';
import type { AppState, DayRecord, Entry } from '../lib/types';
import { getUnits, resolveUnits, setUnits, type UnitSystem } from '../lib/units';
import {
  collectImportWaveforms, extractWaveforms, findEmbeddedWaveform, sleepWaveformId,
  waveformIds, type WaveformData,
} from '../lib/waveforms';

const STORAGE_KEY = 'autonomic.journal.v1';
// Raw copy of a blob loadState() could not honor (newer schema, or unparseable),
// stashed before the normalized state overwrites the original on a later save.
// It lives in its OWN store: a second key beside the journal would switch that
// file from MMKV's single-key path to its append-and-rewrite path.
const RECOVERY_KEY = 'autonomic.journal.v1.recovery';

/* ---------- encryption at rest ----------
 * The journal is health data, so the MMKV store is encrypted with a random key
 * held in the iOS Keychain. AFTER_FIRST_UNLOCK matches the sandbox's default
 * file protection (the store must stay readable during background BLE / Health
 * work) and — critically — migrates with encrypted device backups, so a journal
 * restored onto a new phone can still be decrypted. The daily JSON snapshots in
 * src/lib/backup.ts stay deliberately plaintext as the user-recoverable escape
 * hatch (see the note there). */
const KEYCHAIN_ENTRY = 'autonomic.mmkv.key';
const LEGACY_ID = 'autonomic';
const SECURE_ID = 'autonomic.secure';
/** The second copy's file. See src/lib/journalSlots.ts for why it is a file. */
const SLOT_B = '.b';
const MARKER_ID = 'autonomic.journal.marker';
const MARKER_KEY = 'm';
const RECOVERY_SUFFIX = '.recovery';

// Both modules were added after the first shipped binaries. A static `import`
// throws at module load on any binary that predates them (old dev clients,
// web, jest), so require them guardedly and degrade to the plaintext store.
let SecureStore: typeof import('expo-secure-store') | null = null;
let getRandomBytes: ((byteCount: number) => Uint8Array) | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  SecureStore = require('expo-secure-store');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  getRandomBytes = (require('expo-crypto') as typeof import('expo-crypto')).getRandomBytes;
} catch {
  // native modules unavailable — encryption off, same behavior as before
}
// Guarded separately: file scrubbing is optional even when encryption works.
let FSNext: typeof import('expo-file-system') | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  FSNext = require('expo-file-system');
} catch {
  // sync file API unavailable — migration still runs, remnants stay until it is
}

/** A file in react-native-mmkv's directory (`<Documents>/mmkv`), or null when
 *  the sync file API is missing. */
function mmkvFile(name: string) {
  if (!FSNext) return null;
  try {
    return new FSNext.File(FSNext.Paths.document, 'mmkv', name);
  } catch {
    return null;
  }
}

/** Size of a store's file in bytes: 0 when absent, null when it cannot be read. */
function mmkvFileSize(id: string): number | null {
  const f = mmkvFile(id);
  if (!f) return null;
  try { return f.exists ? (f.size ?? 0) : 0; } catch { return null; }
}

/**
 * Does this MMKV file hold anything? Null when it cannot be known.
 *
 * A store's file is never empty on disk (MMKV allocates a page on open and
 * never shrinks), so size alone says nothing. The first four bytes are the
 * length of the data in it, in the clear even for an encrypted store, and MMKV
 * zeroes them when it discards a file. So a file MMKV already threw away, or
 * one "Clear all data" emptied, reads as holding nothing here.
 */
function mmkvFileHoldsData(id: string): boolean | null {
  const f = mmkvFile(id);
  if (!f) return null;
  try {
    if (!f.exists) return false;
    if (!(f.size ?? 0)) return false;
    try {
      const h = f.open();
      try {
        const head = h.readBytesSync(4);
        if (head.length === 4) return (head[0] | head[1] | head[2] | head[3]) !== 0;
      } finally {
        h.close();
      }
    } catch {
      // No handle API in this binary: a file with bytes in it counts as data.
    }
    return true;
  } catch {
    return null;
  }
}

/** Best-effort handle on the legacy store's on-disk files (react-native-mmkv
 * keeps stores under `<Documents>/mmkv`). Lets the open skip the migration once the
 * plaintext files are gone, and scrub the remnants clearAll() leaves in the
 * mmap page — deleted only after migrateLegacyJournal says they're disposable. */
function legacyStoreFiles(): { exists: boolean; remove(): void } | null {
  if (!FSNext) return null;
  try {
    const names = [LEGACY_ID, LEGACY_ID + SLOT_B, `${MARKER_ID}.plain`];
    const files = names.flatMap((n) => [mmkvFile(n), mmkvFile(`${n}.crc`)]).filter((f) => !!f);
    const main = [mmkvFile(LEGACY_ID), mmkvFile(LEGACY_ID + SLOT_B)];
    return {
      exists: main.some((f) => !!f && f.exists),
      remove: () => files.forEach((f) => { try { if (f && f.exists) f.delete(); } catch { /* already gone */ } }),
    };
  } catch {
    return null;
  }
}

/* ---------- the key ----------
 * `resolveKey` (src/lib/journalKey.ts, pure + tested) holds the two rules: a
 * key that cannot be READ is not a missing key, and a key is never made while
 * an encrypted journal is on disk. Only a key actually in hand is cached, so a
 * locked device is asked again on the next attempt. */
let keyOutcome: KeyOutcome | null = null;
let cachedKey: string | null = null;

function currentKey(): KeyOutcome {
  if (cachedKey && keyOutcome) return keyOutcome;
  const ss = SecureStore;
  const rnd = getRandomBytes;
  const opts = ss ? { keychainAccessible: ss.AFTER_FIRST_UNLOCK } : undefined;
  const o = resolveKey({
    available: !!ss && !!rnd,
    read: () => ss!.getItem(KEYCHAIN_ENTRY, opts),
    write: (key) => ss!.setItem(KEYCHAIN_ENTRY, key, opts),
    // MMKV caps encryption keys at 16 bytes; 16 chars over 64 symbols = 96 bits.
    generate: () => {
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      return Array.from(rnd!(16), (b) => chars[b % 64]).join('');
    },
    encryptedJournalExists: () => {
      const a = mmkvFileHoldsData(SECURE_ID);
      const b = mmkvFileHoldsData(SECURE_ID + SLOT_B);
      if (a || b) return true;
      return a === null || b === null ? null : false;
    },
  });
  keyOutcome = o;
  cachedKey = o.kind === 'found' || o.kind === 'new' ? o.key : null;
  return o;
}

/* ---------- the journal's stores ----------
 * Two copies written alternately, each in its own file, plus a marker saying
 * which is current (src/lib/journalSlots.ts). Copy A is the file every earlier
 * build used, under the same id and key, so there is nothing to migrate: the
 * journal already on a phone IS copy A, and the first save simply lands in B.
 *
 * The stores are either open or they are NOT, and "not" is a state the app
 * stays in: no plaintext stand-in is opened and nothing is written. That used
 * to be a silent fallback to the legacy plaintext store, which is how a
 * process started before the first unlock showed an empty journal for the rest
 * of its life. */
type JournalStores = {
  encrypted: boolean;
  a: MMKV;
  /** Opened on first use: a launch that reads a clean marker never needs it. */
  b: () => MMKV;
  marker: MMKV;
  recovery: () => MMKV;
};

let stores: JournalStores | null = null;
/** Why the stores are not open: the key could not be read ('locked'), or it
 *  is gone while an encrypted journal is on disk ('keyLost'). */
let blockedBy: 'locked' | 'keyLost' | null = null;
let openError: string | null = null;
/** The person chose to go on without the Keychain (startOverWithoutJournal). */
let plainFallback = false;

function lazy(make: () => MMKV): () => MMKV {
  let v: MMKV | null = null;
  return () => v || (v = make());
}

function buildStores(baseId: string, markerId: string, key: string | null): JournalStores {
  const cfg = (id: string) => (key ? { id, encryptionKey: key } : { id });
  return {
    encrypted: !!key,
    a: new MMKV(cfg(baseId)),
    b: lazy(() => new MMKV(cfg(baseId + SLOT_B))),
    marker: new MMKV({ id: markerId }),
    recovery: lazy(() => new MMKV(cfg(baseId + RECOVERY_SUFFIX))),
  };
}

const plainStores = () => buildStores(LEGACY_ID, `${MARKER_ID}.plain`, null);

const slotStore = (s: JournalStores, slot: Slot): MMKV => (slot === 'a' ? s.a : s.b());

function decodeJournal(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) throw new Error('not a journal');
  return parsed;
}

function stampOf(v: Record<string, unknown>): string {
  const meta = v.meta;
  const at = isPlainObject(meta) ? meta.lastUpdated : null;
  return typeof at === 'string' ? at : '';
}

function readMarker(s: JournalStores): Marker | null {
  try { return parseMarker(s.marker.getString(MARKER_KEY)); } catch { return null; }
}

const pickCopy = (s: JournalStores) => loadJournal({
  marker: readMarker(s),
  read: (slot) => slotStore(s, slot).getString(STORAGE_KEY),
  decode: decodeJournal,
  stampOf,
});

/** One save into whichever copy is NOT the newest, marker before and after. */
function writeCopy(s: JournalStores, at: { slot: Slot | null; gen: number; stamps?: Stamps }, raw: string, stamp: string): Marker {
  return writeJournal({
    current: at.slot,
    gen: at.gen,
    stamps: at.stamps,
    raw,
    stamp,
    write: (slot, r) => slotStore(s, slot).set(STORAGE_KEY, r),
    writeMarker: (r) => s.marker.set(MARKER_KEY, r),
  });
}

/** The two-copy layout seen through the one-store shape `migrateLegacyJournal`
 *  was written against, so the plaintext-to-encrypted move keeps its rules. */
function asKVStore(s: JournalStores): KVStore {
  return {
    getString: () => pickCopy(s).raw,
    set: (_k, v) => {
      const cur = pickCopy(s);
      let stamp = '';
      try { stamp = stampOf(decodeJournal(v)); } catch { /* written as it is */ }
      writeCopy(s, { slot: cur.slot, gen: cur.gen, stamps: cur.stamps }, v, stamp);
    },
    clearAll: () => {
      s.a.clearAll();
      s.b().clearAll();
      s.marker.clearAll();
    },
  };
}

/** Open the journal's stores, or say why not (`blockedBy`). Never throws. */
function openStores(): JournalStores | null {
  if (stores) return stores;
  openError = null;
  try {
    const k = currentKey();
    if (k.kind === 'unsupported') {
      blockedBy = null;
      return (stores = plainStores());
    }
    if (k.kind === 'threw') {
      // The one way onto the plaintext store now: the person was shown that
      // the journal could not be opened and chose to go on without it.
      if (plainFallback || plainFallbackChosen()) {
        plainFallback = true;
        blockedBy = null;
        return (stores = plainStores());
      }
      blockedBy = 'locked';
      return null;
    }
    if (k.kind === 'missing') {
      blockedBy = 'keyLost';
      return null;
    }
    const secure = buildStores(SECURE_ID, MARKER_ID, k.key);
    if (plainFallbackChosen()) setPlainFallbackChosen(false);
    plainFallback = false;
    const legacyFiles = legacyStoreFiles();
    if (!legacyFiles || legacyFiles.exists) {
      try {
        if (migrateLegacyJournal(asKVStore(plainStores()), asKVStore(secure), STORAGE_KEY)) {
          legacyFiles?.remove();
        }
      } catch {
        // nothing readable to migrate
      }
    }
    blockedBy = null;
    return (stores = secure);
  } catch (e) {
    // The encrypted store would not open with a key in hand. Not a reason to
    // show an empty journal: stay shut and try again.
    openError = keyErrorWord(e);
    blockedBy = 'locked';
    return null;
  }
}

/* ---------- waveform sidecar ----------
 * Separate MMKV instance (same Keychain key) holding one JSON blob per HRV
 * reading id: { rrRaw, sampledHr, sampledSdnn } — see src/lib/waveforms.ts.
 * Kept out of the journal instance so the journal's mmap file stays tiny, and
 * out of `state` so waveform history never sits in the JS heap. Reads happen
 * lazily (the HRV detail view); writes happen once, when a reading is saved.
 *
 * It follows the journal's stores exactly: it THROWS while they are shut
 * (every caller already treats the sidecar as best effort). It used to fall
 * back to opening the same file with no key, and an encrypted MMKV file opened
 * without its key reads as empty and is overwritten by the first write. */
const WAVE_ID = 'autonomic.waveforms';
const WAVE_PLAIN_ID = 'autonomic.waveforms.plain';
let waveKv: MMKV | null = null;
function wkv(): MMKV {
  if (waveKv) return waveKv;
  const s = openStores();
  if (!s) throw new Error('journal store is not open');
  if (s.encrypted) waveKv = new MMKV({ id: WAVE_ID, encryptionKey: cachedKey as string });
  // On a binary with no secure store the sidecar was always plaintext under
  // its own id. On the chosen fallback an ENCRYPTED sidecar may sit under that
  // id, so the session gets a separate one.
  else waveKv = new MMKV({ id: plainFallback ? WAVE_PLAIN_ID : WAVE_ID });
  return waveKv;
}

/* Read cache in front of the sidecar: the Journal re-resolves a day's
 * orthostatic curves on every re-render, and each miss is an encrypted-MMKV
 * read + JSON.parse. Bounded (LRU) so waveform history still never accumulates
 * in the JS heap — a day's worth of readings fits with plenty of headroom.
 * Misses cache as null too; putWaveform refreshes the entry on write. */
const WAVE_CACHE_MAX = 32;
const waveCache = new Map<string, WaveformData | null>();
function waveCachePut(id: string, data: WaveformData | null) {
  waveCache.delete(id);
  waveCache.set(id, data);
  if (waveCache.size > WAVE_CACHE_MAX) waveCache.delete(waveCache.keys().next().value as string);
}

function putWaveform(id: string, data: WaveformData) {
  try {
    wkv().set(id, JSON.stringify(data));
    waveCachePut(id, data);
  } catch (e) {
    // Plots degrade, journal unaffected — drop any stale cache entry so a
    // failed write can't keep serving a value the disk doesn't hold.
    //
    // Logged because the DEGRADING is invisible: the reading is saved and looks
    // complete, and only its beat-to-beat trace is gone. Nobody notices until
    // they open a chart weeks later, by which point the cause is unknowable.
    waveCache.delete(id);
    logError('store.waveform', e);
  }
}

/** Sidecar waveform for a reading, or null (never saved / pruned / unreadable).
 *  Callers fall back to any inline fields — pre-save live previews still carry
 *  them, as do imported-but-not-yet-migrated entries. */
export function getWaveform(id: string): WaveformData | null {
  if (waveCache.has(id)) {
    const hit = waveCache.get(id) ?? null;
    waveCachePut(id, hit); // refresh recency
    return hit;
  }
  let val: WaveformData | null = null;
  try {
    const raw = wkv().getString(id);
    const parsed = raw ? JSON.parse(raw) : null;
    val = isPlainObject(parsed) ? (parsed as WaveformData) : null;
  } catch {
    val = null;
  }
  waveCachePut(id, val);
  return val;
}

/** Same read, but without touching the LRU. Bulk walks over the whole sidecar
 *  (export, daily backup) would otherwise evict every hot entry and leave the
 *  Journal re-parsing today's curves on its next render. */
function readWaveformUncached(id: string): WaveformData | null {
  try {
    if (waveCache.has(id)) return waveCache.get(id) ?? null;
    const raw = wkv().getString(id);
    const parsed = raw ? JSON.parse(raw) : null;
    return isPlainObject(parsed) ? (parsed as WaveformData) : null;
  } catch {
    return null;
  }
}

/** Persist a reading's waveform arrays. Write this BEFORE upserting the entry
 *  so the journal never references a waveform that isn't on disk yet. */
export function storeWaveform(id: string, data: WaveformData) {
  putWaveform(id, data);
}

/**
 * A night's series (overnight HR curve, respiratory rate, hypnogram spans)
 * into the sidecar under its own namespaced key — never into the journal,
 * where a year of nights would be re-stringified on every mutation.
 *
 * Passing nothing CLEARS the night's blob, which is the important half: an
 * unstaged re-import must not leave yesterday's curve behind. A hand-corrected
 * bed/wake does NOT clear it — the series is re-based onto the new bedtime
 * (`rebaseNight` in lib/sleep/night) and clipped to the window at read time.
 */
export function storeSleepSeries(dk: string, s: {
  hrSeries?: WaveformData['sampledHr'] | null;
  respSeries?: WaveformData['sampledResp'] | null;
  spans?: WaveformData['stageSpans'] | null;
} = {}) {
  const data: WaveformData = {};
  if (s.hrSeries && s.hrSeries.length) data.sampledHr = s.hrSeries;
  if (s.respSeries && s.respSeries.length) data.sampledResp = s.respSeries;
  if (s.spans && s.spans.length) data.stageSpans = s.spans;
  const id = sleepWaveformId(dk);
  if (Object.keys(data).length) { putWaveform(id, data); return; }
  waveCache.delete(id);
  try { wkv().delete(id); } catch { /* stray blob — pruned on next launch */ }
}

/** A night's stored series, or null when it was logged by hand. */
export const getSleepSeries = (dk: string): WaveformData | null => getWaveform(sleepWaveformId(dk));

/** Drop sidecar blobs whose entry no longer exists (deleted while the
 *  journal write raced a crash, or left behind by an older build). */
function pruneWaveforms(s: AppState) {
  try {
    // NEVER prune against a journal holding no days. An empty journal here does
    // not mean the user deleted everything — `clearAllData` writes its blank
    // state back and the next launch parses it, and so does a journal that
    // VANISHED and was written over (see `loadIssue`). Pruning on one deletes
    // every RR trace, workout curve and sleep series in the sidecar on the
    // launch AFTER the loss, which is the one copy the backup snapshots cannot
    // always replace. Strays cost bytes; this costs the measurements.
    if (!Object.keys(s.days).length) return;
    const ids = waveformIds(s);
    for (const k of wkv().getAllKeys()) {
      if (!ids.has(k)) { wkv().delete(k); waveCache.delete(k); }
    }
  } catch {
    // best effort — strays cost bytes, not correctness
  }
}

/**
 * Sweep orphaned sidecar blobs, at most once a week, from the root layout.
 *
 * It is a mark-and-sweep whose ROOT SET is the journal (`waveformIds`), so it
 * is the most destructive thing the app does on its own initiative: a journal
 * that is empty, truncated or mid-repair condemns every curve on the device.
 * Three guards, and each one removes a different way of being wrong — the
 * empty-journal check inside `pruneWaveforms`, the weekly clock, and the call
 * site, which is the root layout rather than `loadState` so it can only ever
 * run in a process that actually opened the app.
 *
 * Stamped BEFORE the sweep: one that throws, or takes the process with it, must
 * not be retried on every launch. Returns whether it ran.
 */
export function pruneOrphanWaveforms(): boolean {
  try {
    if (!pruneDue(lastPruneAt(), Date.now())) return false;
    noteWaveformPrune();
    pruneWaveforms(state);
    return true;
  } catch {
    // Reclaiming bytes may never be the reason anything else fails.
    return false;
  }
}

// State normalization (the import + load funnel) lives in src/lib/migrate.ts
// so it stays pure and unit-testable; re-exported here for existing callers.
export { blankDay, migrate };

/** Set when launch found no persisted journal ('fresh') or an unreadable one
 *  ('corrupt', with the raw blob when it could at least be read). RestoreGate
 *  checks this to offer the on-device backup snapshots before onboarding.
 *
 *  Two more kinds mean the journal was NOT LOADED AT ALL, which is a different
 *  thing from loading empty: 'locked' (the Keychain key could not be read, as
 *  on a device not yet unlocked since it restarted) and 'keyLost' (the key is
 *  gone and an encrypted journal is still on disk). In both the app is holding
 *  a blank in-memory journal that is never written anywhere; see
 *  `retryStoreLoad` and `startOverWithoutJournal`. */
export let loadIssue: { kind: 'fresh' | 'corrupt' | 'locked' | 'keyLost'; raw?: string } | null = null;

/** Which copy the journal in memory came from, and the write generation to
 *  continue from. `slot` is the copy holding the NEWEST save, so the next
 *  write goes to the other one. */
let copyNow: { slot: Slot | null; gen: number; stamps?: Stamps } = { slot: null, gen: 0 };

/**
 * What the last load found, for the support dump and the `store.vanished` /
 * `store.interrupted` faults. Facts about storage only: sizes, counts and
 * which branch was taken, never a value out of the journal.
 */
export type StoreLoadFacts = {
  /** How the key read went: found / new / missing / threw / none (no secure store). */
  key: 'found' | 'new' | 'missing' | 'threw' | 'none';
  /** The one-word reason when the key read or the open failed. */
  keyError: string | null;
  /** Were the stores open on the encrypted files? */
  encrypted: boolean;
  /** The person chose to go on without the Keychain. */
  plain: boolean;
  /** File sizes in bytes (0 absent, null unknown). */
  fileA: number | null;
  fileB: number | null;
  /** Keys in copy A's store after the load, null when it is not open. */
  keysA: number | null;
  /** The marker as found at load. */
  marker: 'none' | 'clean' | 'writing';
  /** The copy the marker said was being written, when it said so. */
  writing: Slot | null;
  /** The copy used. */
  slot: Slot | null;
  how: 'marker' | 'compare' | 'single' | 'foreign' | 'none';
  fellBack: boolean;
  /** Load attempts this process, the successful one included. */
  attempts: number;
  /** Milliseconds from this module loading to the load that settled. */
  settledAfterMs: number;
};

const bootAt = Date.now();
let loadAttempts = 0;
let loadFacts: StoreLoadFacts | null = null;

function noteLoadFacts(s: JournalStores | null, marker: Marker | null, picked: ReturnType<typeof pickCopy> | null) {
  const k = keyOutcome;
  let keysA: number | null = null;
  try { keysA = s ? s.a.getAllKeys().length : null; } catch { keysA = null; }
  loadFacts = {
    key: !k || k.kind === 'unsupported' ? 'none' : k.kind,
    keyError: (k && k.kind === 'threw' ? k.reason : null) ?? openError,
    encrypted: !!s?.encrypted,
    plain: plainFallback,
    fileA: mmkvFileSize(SECURE_ID),
    fileB: mmkvFileSize(SECURE_ID + SLOT_B),
    keysA,
    marker: !marker ? 'none' : marker.writing ? 'writing' : 'clean',
    writing: marker?.writing?.slot ?? null,
    slot: picked?.slot ?? null,
    how: picked?.how ?? 'none',
    fellBack: !!picked?.fellBack,
    attempts: loadAttempts,
    settledAfterMs: Date.now() - bootAt,
  };
}

/** The facts of the last load attempt. Null only before the first one. */
export const storeLoadFacts = (): StoreLoadFacts | null => loadFacts;

/**
 * Run a load-time repair so that a bug inside it can never cost the journal.
 *
 * These all run inside `loadState`'s try, where a throw means `loadIssue =
 * 'corrupt'` and the app starts on `defaultState()` — so an exception in an
 * OPTIONAL repair would hand every install an empty journal and the recovery
 * screen, and the first `save()` would write that over the real one. A repair
 * is a nice-to-have over data that is already loaded and already correct;
 * failing one must cost that repair and nothing else. The catch is what keeps
 * `'corrupt'` meaning what it says: the stored blob could not be read.
 */
function repair<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (e) {
    logError('store.repair', e);
    return fallback;
  }
}

function stashRecovery(s: JournalStores, raw: string | undefined) {
  if (!raw) return;
  try { s.recovery().set(RECOVERY_KEY, raw); } catch { /* best effort */ }
}

function loadState(): AppState {
  loadAttempts++;
  const s = openStores();
  if (!s) {
    // NOT loaded. The blank state returned here is a placeholder the app can
    // render; `persistNow` refuses to write while the stores are shut, so it
    // can never reach the disk.
    loadIssue = { kind: blockedBy === 'keyLost' ? 'keyLost' : 'locked' };
    noteLoadFacts(null, null, null);
    return defaultState();
  }
  loadIssue = null;
  const marker = readMarker(s);
  let picked: ReturnType<typeof pickCopy>;
  try {
    picked = pickCopy(s);
  } catch {
    picked = { kind: 'fresh', slot: null, value: null, interrupted: false, fellBack: false, how: 'none', gen: 0, stamps: {} };
  }
  copyNow = { slot: picked.slot, gen: picked.gen, stamps: picked.stamps };
  noteLoadFacts(s, marker, picked);
  // A write that was cut off, or a copy that had to be passed over, is the
  // event this layout exists for. Said once, after the module graph has
  // settled: this runs at module load.
  if (picked.interrupted || picked.fellBack || picked.how === 'foreign') {
    const msg = interruptedMessage({
      writing: marker?.writing?.slot ?? null,
      used: picked.slot,
      fellBack: picked.fellBack,
      how: picked.how,
      key: loadFacts?.key ?? 'none',
    });
    setTimeout(() => logError('store.interrupted', msg), 0);
  }
  if (picked.kind === 'fresh') {
    loadIssue = { kind: 'fresh' };
    return defaultState();
  }
  const raw = picked.raw;
  if (picked.kind === 'corrupt' || !picked.value) {
    loadIssue = { kind: 'corrupt', raw };
    // Stash the unreadable blob before later saves overwrite both copies, so
    // the data stays recoverable (e.g. by a future parser fix).
    stashRecovery(s, raw);
    return defaultState();
  }
  try {
    const parsed = picked.value as Record<string, unknown> & { meta?: { sleepReframed?: unknown } };
    // A blob stamped with a newer schema (device-backup restore onto an older
    // binary) is about to be normalized down to this build's shape, dropping
    // fields this build doesn't know. Keep the original bytes recoverable —
    // the daily backups can't cover this: they snapshot post-migrate state and
    // rotate the pre-strip copies out within KEEP days.
    if (typeof parsed.version === 'number' && parsed.version > SCHEMA_VERSION) stashRecovery(s, raw);
    const migrated = migrate(parsed);
    // Waveform arrays historically lived inline on HRV readings. Move them to
    // the sidecar (sidecar written first, journal persisted after — a crash in
    // between just re-runs the idempotent move next launch).
    //
    // Dropping ORPHANED blobs used to happen here too and no longer does — see
    // `pruneOrphanWaveforms`, which the root layout runs after the first screen
    // has painted, at most weekly. This function runs at MODULE LOAD, and
    // `index.js` loads the bundle in headless background wake-ups that never
    // mount the app, so a destructive sweep here could run in a process with no
    // screen and nobody watching.
    const movedWaveforms = repair(() => extractWaveforms(migrated, putWaveform), 0);
    // Older builds imported HRV without recording how much RR it covered, so
    // journals can hold short Apple/Health Connect samples that skew every
    // average. Stamp their real coverage from the sidecar — readings that never
    // had a beat series get 0 and stay excluded (see src/lib/hrvQuality.ts).
    // Uncached read: this walks the sidecar once and must not evict the entries
    // the Journal is about to render.
    const stampedHrv = repair(() => stampImportedHrvCoverage(migrated, (id) => readWaveformUncached(id)?.rrRaw), 0);
    // Apple Watch readings filed before their bands could be resolved across
    // the series' seams are missing them; the beats are still in the sidecar.
    const filledBands = repair(() => fillWatchHrvBands(migrated, readWaveformUncached), 0);
    // If a one-time migration (sleep reframing, waveform extraction, HRV
    // coverage) ran, persist immediately so it can't re-run next launch. It
    // goes to the OTHER copy like any save, so the copy just read is still on
    // disk untouched if this write is the one that gets cut off.
    if (movedWaveforms || stampedHrv || filledBands || !(parsed.meta && parsed.meta.sleepReframed)) {
      try {
        const m = writeCopy(s, copyNow, JSON.stringify(migrated), migrated.meta?.lastUpdated || '');
        copyNow = { slot: m.cur, gen: m.gen, stamps: m.stamps };
      } catch { /* keep in memory */ }
    }
    return migrated;
  } catch {
    loadIssue = { kind: 'corrupt', raw };
    stashRecovery(s, raw);
    return defaultState();
  }
}

/* ---------- external store ---------- */
// Count this process against the app version BEFORE the load, on every start:
// "the first run after an update" is only a fact if every run is counted, and
// it used to be counted only when a vanish was being reported.
try { versionRun(); } catch { /* a diagnostic, never a reason not to load */ }
let state: AppState = loadState();
const listeners = new Set<() => void>();
let snapshotVersion = 0;
let cachedSnapshot: { state: AppState; v: number } = { state, v: snapshotVersion };

/** Point lib/units at the journal's own choice. Run from `emit`, so every path
 *  that can change it (a save, an import, Clear all data) is covered and every
 *  subscriber already reads the new system when it is notified. */
function syncUnits() {
  setUnits(resolveUnits(state.settings?.units));
}
syncUnits();

/**
 * Point lib/cycle at a model of the journal as it now stands (see the note in
 * lib/cycle/ambient on why it is ambient). Rebuilt only when what it reads
 * changed: the days map (a fresh reference only when a day was touched), the
 * temperatures, the mode, or the date. Null whenever tracking is off, which is
 * what makes every consumer behave exactly as it did before the feature.
 */
let cycleInputs: unknown[] = [];
function syncCycle() {
  const c = state.settings?.cycle;
  if (!c?.enabled) {
    if (cycleInputs.length) { setCycleModel(null); cycleInputs = []; }
    return;
  }
  const today = todayKey();
  const inputs = [state.days, state.bodyTemp, c.mode, today, c.typicalLength];
  if (inputs.length === cycleInputs.length && inputs.every((v, i) => v === cycleInputs[i])) return;
  cycleInputs = inputs;
  try {
    setCycleModel(buildCycleModel({ days: state.days, temps: state.bodyTemp, mode: c.mode, today, typicalLength: c.typicalLength }));
  } catch (e) {
    // A model that cannot be built is NO model, never a half-built one: every
    // consumer then compares exactly as it did before the feature.
    setCycleModel(null);
    logError('cycle.model', e);
  }
}
syncCycle();

/** The model in force, brought up to date first (the date may have turned
 *  since the last change). Null with tracking off. */
export function currentCycleModel(): CycleModel | null {
  syncCycle();
  return getCycleModelSafe();
}

function emit() {
  syncUnits();
  syncCycle();
  snapshotVersion++;
  cachedSnapshot = { state, v: snapshotVersion };
  listeners.forEach((l) => l());
}

function persistNow() {
  if (__DEV__) {
    // Tripwire: every write path must route waveform arrays through the
    // sidecar (storeWaveform) — an inline array here means one was missed and
    // the journal blob is growing again.
    const offender = findEmbeddedWaveform(state);
    if (offender) console.warn(`[store] inline waveform persisted on ${offender} — route it through storeWaveform()`);
  }
  // SAVES ARE BLOCKED UNTIL A LOAD HAS HAPPENED. While the stores are shut the
  // state in memory is a blank placeholder, not the journal, and writing it
  // would put an empty journal over the real one the moment the key came back.
  const s = stores;
  if (!s || loadIssue?.kind === 'locked' || loadIssue?.kind === 'keyLost') return;
  try {
    const m = writeCopy(s, copyNow, JSON.stringify(state), state.meta?.lastUpdated || '');
    // Only a write that returned moves on. After a throw `copyNow` still names
    // the last good copy, so the retry goes to the same target again.
    copyNow = { slot: m.cur, gen: m.gen, stamps: m.stamps };
  } catch (e) {
    // storage error — state stays in memory. Worth recording: a journal that
    // silently stops persisting looks exactly like one that lost a day's
    // entries on the next launch, and nothing on screen says so.
    logError('store.persist', e);
  }
}

// Persist is debounced so a tap never pays for stringifying the journal; the
// app leaving the foreground is the durability backstop (see flushSave).
const persister = createDebouncedWriter(persistNow, 400);

/* `state.days` gets a fresh reference only when a day was actually touched, so
 * the O(history) useMemos keyed on `days` (Analysis sections, milestones,
 * insights hasData) skip settings-only saves instead of recomputing the whole
 * journal. Every day-writing path already funnels through ensureDay /
 * upsertEntry / deleteEntry / mutate / replaceState, each of which marks this —
 * new code that writes state.days must use one of those, never getState(). */
let daysTouched = true; // first save after load must re-wrap
function touchDays() { daysTouched = true; }

/** Centralized persistence — stamps meta.lastUpdated on every call.
 *  Memory + React notification are synchronous; the disk write is debounced.
 *  Re-wraps `state` (and, when a day was touched, the days map) in fresh
 *  objects before emitting: mutations happen in place, so without new
 *  references useSyncExternalStore consumers and any useMemo keyed on
 *  `state.days` would never see a change (readings used to appear in Progress
 *  only after an unrelated re-render). */
export function save() {
  state = {
    ...state,
    days: daysTouched ? { ...state.days } : state.days,
    meta: { ...(state.meta || { lastImport: null }), lastUpdated: new Date().toISOString() },
  };
  daysTouched = false;
  persister.schedule();
  // A save issued while the app isn't foregrounded can't trust the debounce
  // timer — iOS freezes timers on suspend — so it writes through immediately.
  try {
    if (RNAppState.currentState !== 'active') persister.flush();
  } catch { /* no AppState here (jest / bare node) */ }
  emit();
}

/** Force any debounced journal write to disk now. Called on every foreground
 *  exit; exposed for the rare caller that must not ride the debounce window. */
export function flushSave() {
  persister.flush();
}

// iOS delivers 'inactive' (app-switcher, lock, incoming call overlay) before
// 'background' — flushing on the first non-active transition means even an
// app-switcher swipe-kill persists the last edit. Guarded: AppState is absent
// under jest / bare node.
try {
  RNAppState.addEventListener('change', (next) => {
    // A journal that could not be loaded (the key was unreadable) is tried
    // again on every transition: unlocking the phone is one.
    if (storeBlocked()) retryStoreLoad();
    if (next !== 'active') persister.flush();
    // A morning foreground is a new day for the cycle model's forecast.
    else syncCycle();
  });
} catch {
  // no AppState here — flushSave() remains available to callers
}

/** Is the journal still waiting to be loaded (see `loadIssue`)? */
export function storeBlocked(): boolean {
  return loadIssue?.kind === 'locked' || loadIssue?.kind === 'keyLost';
}

const loadedListeners = new Set<() => void>();

/**
 * Run `cb` once when a journal that was NOT loaded becomes loaded. A no-op
 * when it already is, which is every ordinary launch. For work that read the
 * blank stand-in at startup and concluded "nothing to do": the answer has to
 * be asked again once there is a journal to ask it of.
 */
export function onStoreLoaded(cb: () => void): void {
  if (storeBlocked()) loadedListeners.add(cb);
}

function adopt(next: AppState) {
  journalEpoch++;
  state = next;
  touchDays();
  waveCache.clear();
  emit();
  const waiting = Array.from(loadedListeners);
  loadedListeners.clear();
  waiting.forEach((cb) => { try { cb(); } catch (e) { logError('store.onLoaded', e); } });
}

/**
 * Try the load again after one that could not open the stores. True once the
 * journal is loaded (or was never blocked). Whatever was put into the blank
 * placeholder state in the meantime is dropped: it was never the journal.
 */
export function retryStoreLoad(): boolean {
  if (!storeBlocked()) return true;
  const next = loadState();
  if (storeBlocked()) return false;
  adopt(next);
  return true;
}

// A process started before the first unlock has no screen to drive a retry,
// and may be the one the person opens an hour later. Polled slowly, only while
// blocked; a suspended process runs no timers, so this costs nothing asleep.
const RETRY_MS = 5000;
function pollWhileBlocked() {
  // Only a key that could not be READ can come back on its own.
  if (!storeBlocked() || blockedBy !== 'locked') return;
  setTimeout(() => {
    try { retryStoreLoad(); } catch { /* next tick */ }
    pollWhileBlocked();
  }, RETRY_MS);
}
if (storeBlocked()) pollWhileBlocked();

/**
 * The person has been shown that the journal cannot be opened and chose to go
 * on (restore a snapshot, or start fresh). The ONLY path that gives up on the
 * journal on disk, and it is only ever reached from a tap on the recovery
 * screen. Returns whether the app now has a store it can write to.
 *
 * 'keyLost': the encrypted files are MOVED ASIDE, never deleted (renamed
 * `<name>.lost-<stamp>` beside the originals, where MMKV ignores them), and a
 * new key is made. They cannot be read without the old key, but a key that
 * turns up later (a Keychain restored after the files) could still open them.
 *
 * 'locked': nothing on disk is touched. The session runs on the plaintext
 * store under its own ids, remembered across launches until the key reads
 * again, at which point `migrateLegacyJournal` decides between the two.
 */
export function startOverWithoutJournal(): boolean {
  if (!storeBlocked()) return true;
  try {
    if (loadIssue?.kind === 'keyLost') {
      const stamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
      for (const id of [SECURE_ID, SECURE_ID + SLOT_B, SECURE_ID + RECOVERY_SUFFIX, WAVE_ID]) {
        for (const name of [id, `${id}.crc`]) {
          const f = mmkvFile(name);
          if (f && f.exists) f.rename(`${name}.lost-${stamp}`);
        }
      }
      // Only with the old files provably out of the way may a key be made:
      // `resolveKey` looks again and refuses otherwise.
      const m = mmkvFile(MARKER_ID);
      try { if (m && m.exists) m.delete(); } catch { /* a stale marker reads as two empty copies */ }
    } else {
      plainFallback = true;
      setPlainFallbackChosen(true);
    }
  } catch (e) {
    logError('store.startOver', e);
    return false;
  }
  keyOutcome = null;
  cachedKey = null;
  const next = loadState();
  if (storeBlocked()) return false;
  adopt(next);
  return true;
}

/** Apply a mutation to state and persist. Conservatively assumes the mutation
 *  may have touched days — the generic escape hatch stays safe by default. */
export function mutate(fn: (s: AppState) => void) {
  touchDays();
  fn(state);
  save();
}

export function getState(): AppState {
  return state;
}

/** Replace all state (import). Records lastImport, persists, notifies.
 *  Throws (before touching anything) on a newer-schema file — UI callers
 *  should pre-check with assertImportVersion() for a friendly error. */
export function replaceState(parsed: unknown, importName?: string) {
  assertImportVersion(parsed);
  journalEpoch++;
  state = migrate(parsed);
  touchDays();
  // Rebuild the waveform sidecar to match the imported journal: old exports
  // embed arrays per entry (stripped out here), new exports carry a top-level
  // `waveforms` map keyed by reading id — both shapes import.
  waveCache.clear();
  try {
    wkv().clearAll();
    extractWaveforms(state, putWaveform);
    const imported = collectImportWaveforms(parsed, waveformIds(state));
    for (const id of Object.keys(imported)) putWaveform(id, imported[id]);
  } catch {
    // waveforms are best-effort — the journal itself is intact without them
  }
  // The same band repair a launch runs, so an imported journal reads right now
  // rather than after the next restart.
  try { fillWatchHrvBands(state, readWaveformUncached); } catch { /* next launch retries */ }
  if (importName) state.meta.lastImport = { name: importName, at: new Date().toISOString() };
  // A retained Insights finding is a claim about the journal it was computed
  // from; letting one coast at the loose bar over a different journal would
  // break the strict-entry rule.
  resetFindingMemory();
  resetPressureMemory();
  save();
  // Imports are rare and irreversible-feeling — don't ride the debounce window.
  persister.flush();
}

/** Erase the journal: both MMKV instances (journal + recovery blob + waveform
 *  sidecar) and the in-memory state, back to a fresh install's defaults. The
 *  daily backup snapshots are plaintext files, not MMKV — callers must clear
 *  those too (deleteAllBackups) or the data stays readable in the Files app.
 *  The blank state is written straight back so the next launch loads it rather
 *  than seeing an empty store and offering RestoreGate. */
export function clearAllData() {
  const s = stores;
  if (s) {
    try { s.a.clearAll(); } catch { /* the overwrite below still lands */ }
    try { s.b().clearAll(); } catch { /* the second save lands on it */ }
    try { s.marker.clearAll(); } catch { /* rewritten by the save below */ }
    try { s.recovery().clearAll(); } catch { /* best effort */ }
  }
  copyNow = { slot: null, gen: 0 };
  journalEpoch++;
  try { wkv().clearAll(); } catch { /* strays pruned on next launch */ }
  waveCache.clear();
  // Unlike the rest of the flags MMKV (which is about the person, not the
  // journal), these four are claims ABOUT the erased data and would otherwise
  // outlive it: a retained Insights finding, the report cached from it, the
  // Trend card's pinned headline (still live for the rest of the journal day, so
  // a wiped app keeps congratulating the user on numbers it no longer holds),
  // and the chosen "day one", which now points at a day that does not exist.
  // Today's fired pacing alerts go too: they describe a day being erased, as
  // do the pacing pause lists — which days the budget was withheld on and
  // which the reader revealed — since both name days in the old journal.
  resetFindingMemory();
  resetPressureMemory();
  resetInsightsCache();
  resetTrendMemory();
  resetAlertMemory();
  resetPauseMemory();
  setInsightsAnchor(null);
  state = defaultState();
  touchDays();
  // save() stamps meta.lastUpdated, which also keeps onboarding from re-firing
  // on an app the user has merely reset.
  save();
  persister.flush();
}

/* ---------- day accessors ---------- */
export function getDay(k: string): DayRecord {
  return state.days[k] || blankDay();
}
/** get-or-create a day record (mutating callers pass create=true) */
export function ensureDay(k: string): DayRecord {
  touchDays(); // every caller mutates the returned record before save()
  if (!state.days[k]) state.days[k] = blankDay();
  return state.days[k];
}

export function upsertEntry(dk: string, arrKey: 'readings' | 'activities' | 'meds' | 'symptoms', entry: Entry) {
  const d = ensureDay(dk);
  const arr = d[arrKey];
  const i = arr.findIndex((x) => x.id === entry.id);
  if (i >= 0) arr[i] = entry;
  else arr.push(entry);
  save();
}

/** Deleting a health-imported entry is a permanent "no thanks" — record it so
 *  the import pill never offers that sample back (src/lib/health/declined.ts).
 *  Settings → Apple Health's manual check still shows it. */
function noteDeclinedImport(dk: string, arrKey: 'readings' | 'activities' | 'meds' | 'symptoms', entry: Entry | undefined) {
  // A `healthKey` is enough on its own: a watch-synced reading carries one and
  // is not marked `imported` (it was taken in a session, not offered by the
  // pill), and without this deleting one left the sample free for the next
  // quiet check to file straight back as an undecided "Apple Watch HRV".
  if (!entry || !(entry.imported || typeof entry.healthKey === 'string')) return;
  const kind = arrKey === 'readings' ? 'reading' : arrKey === 'activities' ? 'workout'
    : arrKey === 'meds' ? 'med' : arrKey === 'symptoms' ? 'symptom' : null;
  if (!kind) return;
  const keys = [importFingerprint(dk, kind, entry.type, String(entry.time || ''))];
  if (typeof entry.healthKey === 'string') keys.push(entry.healthKey);
  markDeclinedKeys(keys);
}

export function deleteEntry(dk: string, arrKey: 'readings' | 'activities' | 'meds' | 'symptoms', id: string) {
  const d = ensureDay(dk);
  noteDeclinedImport(dk, arrKey, d[arrKey].find((x) => x.id === id));
  d[arrKey] = d[arrKey].filter((x) => x.id !== id);
  // Only readings carry sidecar waveforms; drop the blob with its entry.
  if (arrKey === 'readings') {
    waveCache.delete(id);
    try { wkv().delete(id); } catch { /* stray blob — pruned on next launch */ }
  }
  save();
}

/** Non-React subscription to any store change (used by the watch relay to
 *  re-push profile context). Returns the unsubscribe. */
export function subscribeStore(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/* ---------- React binding ---------- */
/** Module-level so its identity is stable: an inline closure made every
 *  subscriber unsubscribe and resubscribe on every render. */
function subscribeListener(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function useStore<T>(selector: (snap: { state: AppState; v: number }) => T): T {
  const get = () => selector(cachedSnapshot);
  return useSyncExternalStore(subscribeListener, get, get);
}

/**
 * The live state, re-rendering ONLY when one of the values `deps` names has
 * changed (each compared with Object.is). This is how a component that reads
 * a slice of the journal avoids re-rendering on every save in the app.
 *
 * What a dep may be, because mutations happen IN PLACE (`ensureDay` hands back
 * the stored record and the caller edits it):
 *   - a reference that is REPLACED on change: `s.days` (re-wrapped by
 *     `save()` on any day write), `s.profile` (the profile sheet writes a new
 *     one), `s.pressure` (`addPressureSample` returns a new map) and the type
 *     maps `typeCatalog` replaces wholesale (`s.customTypes`,
 *     `s.hiddenTypes`). NOT `s.settings`: its writers assign fields in place;
 *   - a PRIMITIVE read out of a slice (`s.days[dk]?.food?.water`);
 *   - a FINGERPRINT of a slice that is mutated in place, `fp(...)`. Never the
 *     slice object itself: `s.days[dk]` is the same object before and after
 *     an entry is pushed into it, so a dep on it would never see the change.
 *
 * Name every input the render reads. A missing dep is a section that does not
 * update, which is worse than the re-render this saves.
 */
export function useStateWhen(deps: (s: AppState) => readonly unknown[]): AppState {
  const memo = useRef<{ deps: readonly unknown[]; token: object } | null>(null);
  const get = () => {
    const next = deps(cachedSnapshot.state);
    const prev = memo.current;
    if (prev && prev.deps.length === next.length && prev.deps.every((v, i) => Object.is(v, next[i]))) return prev.token;
    memo.current = { deps: next, token: {} };
    return memo.current.token;
  };
  useSyncExternalStore(subscribeListener, get, get);
  return cachedSnapshot.state;
}

/** The deps of a component that reads across the whole history (the score,
 *  the detectors, milestones, the offer and review gates): any day, the
 *  profile, the type catalog, settings, and the date, since "today" turns over
 *  at midnight with nothing saved. What it skips is every save that touches
 *  none of those, which on a Journal left open is most of them. */
export function historyDeps(s: AppState): unknown[] {
  return [s.days, s.profile, s.customTypes, s.hiddenTypes, fp(s.settings), todayKey()];
}

/** A dep for `useStateWhen` standing for a slice that is mutated in place: its
 *  JSON, which changes whenever anything inside it does. Only for small slices
 *  (one day's entries, a settings block), never the whole journal. */
export function fp(value: unknown): string {
  return value === undefined ? '' : JSON.stringify(value);
}

/** The cycle model in force, re-rendering when it is rebuilt. Null with
 *  cycle-aware tracking off. */
export function useCycleModel(): CycleModel | null {
  return useStore(() => getCycleModelSafe());
}

/** Has the journal been loaded? False only while its key cannot be read or is
 *  missing (see `loadIssue`). Startup work that reads the journal waits on it. */
export function useStoreLoaded(): boolean {
  return useStore(() => !storeBlocked());
}

/** Convenience: re-render on any state change, return the live state. */
/** The active unit system, re-rendering when the setting changes. */
export function useUnits(): UnitSystem {
  return useStore(() => getUnits());
}

export function useAppState(): AppState {
  return useStore((s) => s.state);
}

/** Full journal as export JSON. Exports stay one self-contained file: sidecar
 *  waveforms ride along under a top-level `waveforms` map keyed by entry id
 *  (filtered to ids that exist, so a stray blob can't bloat exports forever).
 *  replaceState() accepts this shape and the old embedded-arrays shape alike.
 *
 *  `pretty` is for the human-facing export in Settings only. It is NOT free:
 *  indentation puts every RR interval and HR sample on its own line, so a year
 *  of waveforms inflates several-fold in both stringify time and bytes written.
 *  Machine-read callers (the daily backup) leave it off. */
export function serializeState(pretty = false): string {
  const out: Record<string, unknown> = { ...state };
  try {
    const ids = waveformIds(state);
    const waveforms: Record<string, WaveformData> = {};
    for (const id of wkv().getAllKeys()) {
      if (!ids.has(id)) continue;
      const w = readWaveformUncached(id);
      if (w) waveforms[id] = w;
    }
    if (Object.keys(waveforms).length) out.waveforms = waveforms;
  } catch {
    // export without waveforms rather than fail the export
  }
  return pretty ? JSON.stringify(out, null, 2) : JSON.stringify(out);
}

/** Bumped whenever the journal is REPLACED rather than edited: an import, a
 *  restore, "Clear all data", a late load. Work that spans several ticks reads
 *  it before and after, so it never finishes on a journal that has since gone. */
let journalEpoch = 0;
export const currentJournalEpoch = (): number => journalEpoch;

const nextTick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

/**
 * The same document `serializeState()` returns, built for the daily snapshot:
 * a few waveforms at a time, yielding in between, and without re-serializing
 * any of them (src/lib/snapshotText.ts). The one-shot version is a single
 * synchronous block that grows with every reading ever taken; this one's
 * longest block is the journal's own stringify, which every save already pays.
 *
 * The journal text and the set of waveform ids are taken in ONE synchronous
 * step, so the snapshot describes a single instant however long the rest
 * takes. A waveform deleted meanwhile is simply absent, as it would be from a
 * snapshot taken a moment later.
 *
 * Resolves null when the journal was replaced while this was running (see
 * `journalEpoch`): a snapshot of a journal the person just erased must not be
 * written after the erase.
 */
export async function serializeStateSliced(opts?: { sliceMs?: number; pause?: () => Promise<void> }): Promise<string | null> {
  const sliceMs = opts?.sliceMs ?? 8;
  const pause = opts?.pause ?? nextTick;
  const epoch = journalEpoch;
  const journalJson = JSON.stringify(state);
  let ids: Set<string>;
  let keys: string[];
  try {
    ids = waveformIds(state);
    keys = wkv().getAllKeys().filter((k) => ids.has(k));
  } catch {
    // snapshot without waveforms rather than no snapshot
    return journalJson;
  }
  const members: string[] = [];
  let sliceStart = Date.now();
  for (const id of keys) {
    if (Date.now() - sliceStart >= sliceMs) {
      await pause();
      if (journalEpoch !== epoch) return null;
      sliceStart = Date.now();
    }
    let raw: string | undefined;
    try { raw = wkv().getString(id); } catch { raw = undefined; }
    const m = waveformMember(id, raw);
    if (m) members.push(m);
  }
  await pause();
  if (journalEpoch !== epoch) return null;
  return assembleSnapshot(journalJson, members);
}

/** Storage facts for the support dump (src/lib/diagnostics/collectApp.ts):
 *  how big the journal blob is, how many waveform blobs sit beside it, and
 *  whether either instance ended up encrypted. Nothing here reads a value —
 *  sizes and key counts only, so it stays cheap and carries no health data.
 *  `encrypted: false` means the Keychain was unavailable and both stores fell
 *  back to plaintext, which is worth knowing when a journal reads as empty
 *  after a restore. */
export function storageStats(): {
  journalBytes: number | null; waveformCount: number | null; waveformBytes: number | null;
  encrypted: boolean; orphanWaveforms: number | null;
} {
  const out = {
    journalBytes: null as number | null,
    waveformCount: null as number | null,
    waveformBytes: null as number | null,
    // What the journal is ACTUALLY open on. This used to re-read the Keychain
    // at the moment of asking, which says the key is readable now and nothing
    // about whether it was when the journal loaded.
    encrypted: !!stores?.encrypted,
    orphanWaveforms: null as number | null,
  };
  try {
    const s = stores;
    out.journalBytes = s && copyNow.slot ? slotStore(s, copyNow.slot).getString(STORAGE_KEY)?.length ?? 0 : s ? 0 : null;
  } catch { /* unreadable */ }
  try {
    const ids = waveformIds(state);
    const keys = wkv().getAllKeys();
    out.waveformCount = keys.length;
    out.orphanWaveforms = keys.filter((k) => !ids.has(k)).length;
    out.waveformBytes = keys.reduce((n, k) => {
      try { return n + (wkv().getString(k)?.length ?? 0); } catch { return n; }
    }, 0);
  } catch { /* unreadable */ }
  return out;
}

export { STORAGE_KEY, keyOf };
