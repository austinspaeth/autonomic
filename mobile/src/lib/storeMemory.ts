/**
 * Two facts about this install's STORAGE that have to outlive the journal they
 * describe, so they sit in the plaintext flags MMKV (never exported, kept by
 * "Clear all data"), the way lib/vanish.ts does:
 *
 * - which app version ran here before this one, and how many launches the
 *   current version has had. A journal that reads back empty on the FIRST
 *   launch after an update is a different bug from one lost to an interrupted
 *   save, and nothing else on the phone can tell the two apart.
 * - whether the person chose to carry on without the Keychain key (see
 *   `startOverWithoutJournal` in src/store/store.ts).
 *
 * `versionStep` is pure and tested; the rest is the shell. Silent on failure.
 */
import { MMKV } from 'react-native-mmkv';

const FLAGS_ID = 'autonomic.flags';
const VERSION_KEY = 'storeVersionRun';
const PLAIN_KEY = 'storePlainFallback';

export type VersionRun = {
  /** The version running now. */
  cur: string;
  /** The version that ran before it, null when none is known. */
  prev: string | null;
  /** Launches of `cur` so far, this one included. */
  launches: number;
};

/** Fold one launch of `current` into what was stored. */
export function versionStep(stored: unknown, current: string): VersionRun {
  const s = (stored && typeof stored === 'object' ? stored : {}) as Partial<VersionRun>;
  if (typeof s.cur !== 'string' || !s.cur) return { cur: current, prev: null, launches: 1 };
  if (s.cur !== current) return { cur: current, prev: s.cur, launches: 1 };
  const n = Number.isFinite(s.launches) ? Math.max(0, Math.floor(s.launches as number)) : 0;
  return { cur: current, prev: typeof s.prev === 'string' ? s.prev : null, launches: Math.min(n + 1, 9999) };
}

let kv: MMKV | null | undefined;
function store(): MMKV | null {
  if (kv !== undefined) return kv;
  try { kv = new MMKV({ id: FLAGS_ID }); } catch { kv = null; }
  return kv;
}

function appVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return String(require('expo-constants').default?.expoConfig?.version ?? '?');
  } catch {
    return '?';
  }
}

let run: VersionRun | undefined;

/** This process's launch, counted once. */
export function versionRun(): VersionRun {
  if (run) return run;
  const current = appVersion();
  let stored: unknown = null;
  try {
    const raw = store()?.getString(VERSION_KEY);
    stored = raw ? JSON.parse(raw) : null;
  } catch { stored = null; }
  run = versionStep(stored, current);
  try { store()?.set(VERSION_KEY, JSON.stringify(run)); } catch { /* in-memory only */ }
  return run;
}

/** Did the person choose to run on the plaintext store because the Keychain
 *  would not answer? Read on every launch that finds the key unreadable. */
export function plainFallbackChosen(): boolean {
  try { return store()?.getBoolean(PLAIN_KEY) === true; } catch { return false; }
}

export function setPlainFallbackChosen(on: boolean): void {
  try {
    if (on) store()?.set(PLAIN_KEY, true);
    else store()?.delete(PLAIN_KEY);
  } catch { /* in-memory only */ }
}
