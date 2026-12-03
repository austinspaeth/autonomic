/**
 * "How did you hear about Autonomic?" — the pure half.
 *
 * Asked ONCE per install, ever. The card is spent the moment it is raised:
 * closing it (the ✕, a tap outside, Android back) is an answer too, and it
 * never comes back. Answering sends one `hdy` ping carrying the answer letter;
 * the cohort key every ping already carries is what tells the dashboards which
 * install day and platform it came from.
 *
 * When: once the install holds a completed HRV reading, and only while the
 * user is looking at the Journal with nothing open over it. An existing install
 * that already has a reading meets it on its next open; a new one meets it
 * after its first reading, once the results card has closed. Asking before the
 * app has done the one thing it exists for would be asking a stranger.
 *
 * The shell (flags MMKV) is ./heardFromMemory; the calm-moment wiring is in
 * features/HeardFrom.
 */

export interface HeardFromMemory {
  /** The card has been raised. Permanent: it is never raised twice. */
  asked: boolean;
}

export const EMPTY_HEARD_FROM: HeardFromMemory = { asked: false };

export function parseHeardFromMemory(raw: string | null | undefined): HeardFromMemory {
  if (!raw) return EMPTY_HEARD_FROM;
  try {
    const v = JSON.parse(raw) as Partial<HeardFromMemory> | null;
    return { asked: !!v?.asked };
  } catch {
    return EMPTY_HEARD_FROM;
  }
}

export interface HeardFromMoment {
  memory: HeardFromMemory;
  /** The journal holds at least one completed HRV reading. */
  hasReading: boolean;
  /** The Journal tab is the one on screen. */
  journalFocused: boolean;
  /** Sheets open over it. */
  sheetDepth: number;
  /** A live reading is running (possibly minimized, which empties the stack). */
  capturing: boolean;
  /** The app is in the foreground. */
  active: boolean;
}

/** Is right now the moment to raise the card? */
export function heardFromDue(m: HeardFromMoment): boolean {
  return !m.memory.asked && m.hasReading && m.journalFocused && m.sheetDepth === 0 && !m.capturing && m.active;
}
