/**
 * When a backup snapshot is owed. Pure, so the rule is tested without the file
 * system; src/lib/backup.ts is the shell.
 */

export const NAME_RE = /^autonomic-backup-\d{4}-\d{2}-\d{2}\.json$/;

/**
 * Is a snapshot owed, given the newest one on disk? Pure + tested.
 *
 * With `staleDays` unset the rule is the daily one: owed unless today's exists.
 * With it set, owed only once the newest snapshot is at least that many days
 * old (or there is none), which is the rule for a background wake-up: the
 * snapshot is a whole-journal stringify, too heavy to run on every one, and
 * worth running there only when no foreground launch has taken one in days.
 */
export function snapshotOwed(existing: string[], today: string, staleDays?: number): boolean {
  const names = existing.filter((n) => NAME_RE.test(n)).sort();
  const todayName = `autonomic-backup-${today}.json`;
  if (names.includes(todayName)) return false;
  if (staleDays == null) return true;
  const newest = names[names.length - 1];
  if (!newest) return true;
  const at = Date.parse(`${newest.slice('autonomic-backup-'.length, -'.json'.length)}T00:00:00Z`);
  const now = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(at) || !Number.isFinite(now)) return true;
  return (now - at) / 86_400_000 >= staleDays;
}

/** Background wake-ups take a snapshot only when the newest is this old. */
export const BACKGROUND_SNAPSHOT_STALE_DAYS = 3;
