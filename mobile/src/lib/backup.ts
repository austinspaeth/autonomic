/**
 * Automatic daily JSON backups. On every launch, if no backup exists for today
 * (and there is any data to protect), the full state is written as a JSON export
 * to `<Documents>/backups/`. Only the newest KEEP files are retained — the
 * oldest is deleted as a new one rotates in.
 *
 * The Documents directory is included in the device's iCloud/iTunes backup, so
 * these snapshots survive a reinstall via device restore without any cloud
 * account or sync code. With UIFileSharingEnabled + LSSupportsOpeningDocumentsInPlace
 * set, the user can also browse `backups/` in the Files app ("On My iPhone →
 * Autonomic") and airdrop/copy a snapshot out manually.
 *
 * These snapshots are deliberately plaintext: they are the recovery path of
 * last resort, readable without the app (and without the Keychain key that
 * encrypts the primary MMKV store — see src/store/store.ts). At rest they are
 * covered by iOS file protection / whole-disk encryption and, in iCloud
 * backups, by Apple's backup encryption. The privacy policy discloses this.
 */
import { AppState } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { currentJournalEpoch, getState, replaceState, serializeStateSliced, storeBlocked } from '../store/store';
import { todayKey } from './dates';
import { runAfterInteractions } from './defer';
import { logError } from './diagnostics/errorLog';
import { BACKGROUND_SNAPSHOT_STALE_DAYS, NAME_RE, snapshotOwed } from './backupDue';
import { clearJournalVanished, journalVanished } from './vanish';

export { BACKGROUND_SNAPSHOT_STALE_DAYS };

const KEEP = 5;

const backupDir = () =>
  FileSystem.documentDirectory ? `${FileSystem.documentDirectory}backups` : null;

/** The snapshot holding the most bytes — the best proxy for "the most journal",
 *  and a free one: a size read, never a parse. Parsing every snapshot to count
 *  its days would mean tens of megabytes of JSON on the launch path, which is
 *  exactly the memory spike this whole change exists to stop causing. */
async function largestSnapshot(dir: string, names: string[]): Promise<string | null> {
  let best: string | null = null;
  let bestSize = -1;
  for (const name of names) {
    try {
      const info = await FileSystem.getInfoAsync(`${dir}/${name}`);
      const size = info.exists && typeof (info as { size?: number }).size === 'number'
        ? (info as { size: number }).size
        : 0;
      if (size > bestSize) { bestSize = size; best = name; }
    } catch {
      // unreadable — not a candidate worth protecting
    }
  }
  return best;
}

let running: Promise<void> | null = null;
let watching = false;

/**
 * Take today's snapshot if one is owed. Called on launch, on every return to
 * the foreground (a process can live for days, and launch-only meant a phone
 * that was never cold-started kept its newest snapshot from last week), and
 * from the background wake-up with `staleDays`.
 */
export function runDailyBackup(opts?: { staleDays?: number }): Promise<void> {
  if (!watching) {
    watching = true;
    try {
      // Deferred like the launch call: the snapshot is one long synchronous
      // stringify, and a return to the app should not pay for it up front.
      AppState.addEventListener('change', (next) => {
        if (next === 'active') runAfterInteractions(() => { void runDailyBackup(); });
      });
    } catch { /* no AppState here */ }
  }
  if (running) return running;
  running = snapshotNow(opts).finally(() => { running = null; });
  return running;
}

async function snapshotNow(opts?: { staleDays?: number }): Promise<void> {
  try {
    const dir = backupDir();
    if (!dir) return; // no document directory on this platform (e.g. web)
    // A journal that has not been LOADED is not an empty journal, and its
    // blank stand-in must never be snapshotted as though it were.
    if (storeBlocked()) return;
    if (!Object.keys(getState().days).length) return; // nothing to back up yet

    await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
    const existing = (await FileSystem.readDirectoryAsync(dir)).filter((n) => NAME_RE.test(n));

    const today = `autonomic-backup-${todayKey()}.json`;
    if (!snapshotOwed(existing, todayKey(), opts?.staleDays)) return;

    // Built in slices (see serializeStateSliced), so a large journal never
    // blocks the app for the length of the whole snapshot.
    const epoch = currentJournalEpoch();
    const text = await serializeStateSliced();
    // Null: the journal was erased or replaced while this was being built.
    if (text == null) return;
    await FileSystem.writeAsStringAsync(`${dir}/${today}`, text);
    // The write itself takes a moment. If the journal was erased during it,
    // this file is a copy of what was just erased and must not outlive it.
    if (currentJournalEpoch() !== epoch) {
      await FileSystem.deleteAsync(`${dir}/${today}`, { idempotent: true }).catch(() => {});
      return;
    }

    // Date-stamped names sort chronologically; trim from the oldest end.
    const all = [...existing, today].sort();

    // While a vanish is unresolved, PROTECT the biggest snapshot. It is the one
    // holding the pre-loss history, and KEEP is 5 — so a user who lost a
    // journal, tapped "Start fresh" and logged one thing a day had every good
    // snapshot rotated out inside five days, the app looking like it worked
    // throughout. Protect that one file rather than freezing rotation outright:
    // a freeze grows the directory without bound, and these files run to tens
    // of megabytes on a phone that may be short of space for the very reason
    // the write failed in the first place.
    const keepAlways = journalVanished() ? await largestSnapshot(dir, all) : null;

    while (all.length > KEEP) {
      const oldest = all.find((n) => n !== keepAlways);
      if (!oldest) break; // unreachable while KEEP >= 1, but never spin
      all.splice(all.indexOf(oldest), 1);
      await FileSystem.deleteAsync(`${dir}/${oldest}`, { idempotent: true }).catch(() => {});
    }
  } catch (e) {
    // Backups are best-effort — never let them interfere with app startup.
    // Logged because the snapshots are the recovery path for a corrupt
    // journal, so one that stopped being written matters before it's needed.
    logError('backup.daily', e);
  }
}

/** Delete every snapshot (the whole backups directory). Part of "clear all
 *  data" in Settings: these files are plaintext copies of the journal that the
 *  user can browse in the Files app, so a wipe that spared them would not be
 *  one. runDailyBackup() recreates the directory when there's data again. */
export async function deleteAllBackups(): Promise<void> {
  const dir = backupDir();
  if (!dir) return;
  await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
}

/** One restorable snapshot from Documents/backups, newest first. */
export interface BackupSnapshot {
  name: string;   // autonomic-backup-YYYY-MM-DD.json
  uri: string;
  date: string;   // YYYY-MM-DD day key from the filename
  days: number;   // logged days inside, so the picker can show what's at stake
}

/** List the on-device snapshots that actually contain data, newest first.
 *  Unreadable or empty files are skipped rather than offered. */
export async function listBackups(): Promise<BackupSnapshot[]> {
  const dir = backupDir();
  if (!dir) return [];
  const names = await FileSystem.readDirectoryAsync(dir).catch(() => [] as string[]);
  const out: BackupSnapshot[] = [];
  for (const name of names.filter((n) => NAME_RE.test(n)).sort().reverse()) {
    const uri = `${dir}/${name}`;
    try {
      const parsed = JSON.parse(await FileSystem.readAsStringAsync(uri));
      const days = parsed && parsed.days ? Object.keys(parsed.days).length : 0;
      if (days) out.push({ name, uri, date: name.slice('autonomic-backup-'.length, -'.json'.length), days });
    } catch {
      // skip snapshots we can't read or parse
    }
  }
  return out;
}

/** Replace the journal with a snapshot's contents. Returns the restored day
 *  count. Throws (store untouched) if the file is unreadable or newer-schema. */
export async function restoreBackup(snap: BackupSnapshot): Promise<number> {
  const parsed = JSON.parse(await FileSystem.readAsStringAsync(snap.uri));
  replaceState(parsed, snap.name);
  const days = Object.keys(getState().days).length;
  // The journal is back, so rotation may resume. Only on a restore that landed
  // something — replaceState throws before touching the store on a bad file.
  if (days) clearJournalVanished();
  return days;
}
