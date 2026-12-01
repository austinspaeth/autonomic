/**
 * Deciding what the journal's encryption key IS at this moment. Pure (the
 * Keychain and the file check are passed in) so the two rules that used to
 * cost a journal are unit tested; src/store/store.ts is the wiring.
 *
 * The two rules, both measured against a real MMKV build:
 *
 * 1. A key that cannot be READ is not a missing key. The read throws while the
 *    device is locked before its first unlock (and for any other Keychain
 *    failure). That used to return null and open a plaintext store, so the
 *    journal read as empty in a process that then lived on into the foreground.
 *    Now it is `threw`: nothing is opened, nothing is written, and the caller
 *    tries again later.
 *
 * 2. A key that is genuinely absent is only replaced when there is nothing it
 *    could have encrypted. Opening an encrypted MMKV file with a NEW key reads
 *    as an empty store, silently, and the first write after that overwrites
 *    the old data in place. So with encrypted journal files on disk the answer
 *    is `missing`: no key is made, and the person is sent to the recovery
 *    screen with the files still there.
 */

export type KeyOutcome =
  /** Read from the Keychain. */
  | { kind: 'found'; key: string }
  /** Made and saved now: nothing encrypted existed. */
  | { kind: 'new'; key: string }
  /** Not in the Keychain, and an encrypted journal is on disk. No key made. */
  | { kind: 'missing' }
  /** The Keychain could not be read or written. `reason` is one stable word. */
  | { kind: 'threw'; reason: string }
  /** This binary has no secure store at all (jest, web, an old dev client). */
  | { kind: 'unsupported' };

/**
 * One stable word for a Keychain failure, so a fault row groups by cause.
 * expo-secure-store does not pass the OSStatus through; it passes Apple's
 * sentence for it, and these are the sentences its iOS module can produce.
 */
export function keyErrorWord(e: unknown): string {
  const msg = String((e as { message?: unknown } | null)?.message ?? e ?? '').toLowerCase();
  if (msg.includes('interaction is not allowed')) return 'locked';       // errSecInteractionNotAllowed -25308
  if (msg.includes('no keychain is available')) return 'unavailable';    // errSecNotAvailable -25291
  if (msg.includes('authentication failed')) return 'auth';              // errSecAuthFailed -25293
  if (msg.includes('unable to decode')) return 'decode';                 // errSecDecode -26275
  if (msg.includes('parameters passed')) return 'param';                 // errSecParam -50
  if (msg.includes('allocate memory')) return 'memory';                  // errSecAllocate -108
  if (msg.includes('not implemented')) return 'unimplemented';           // errSecUnimplemented -4
  if (msg.includes('already exists')) return 'duplicate';                // errSecDuplicateItem -25299
  if (msg.includes('entitlement')) return 'entitlement';                 // errSecMissingEntitlement -34018
  if (msg.includes('decrypt')) return 'decrypt';                         // Android Keystore
  if (msg.includes('keystore')) return 'keystore';
  return 'other';
}

export function resolveKey(deps: {
  /** Is there a secure store in this binary at all? */
  available: boolean;
  /** Read the saved key. Null when there is none. May throw. */
  read: () => string | null;
  /** Save a key. May throw. */
  write: (key: string) => void;
  /** Make a new random key. */
  generate: () => string;
  /** Is an encrypted journal on disk? Null when that cannot be known. */
  encryptedJournalExists: () => boolean | null;
}): KeyOutcome {
  if (!deps.available) return { kind: 'unsupported' };
  let existing: string | null;
  try {
    existing = deps.read();
  } catch (e) {
    return { kind: 'threw', reason: keyErrorWord(e) };
  }
  if (existing) return { kind: 'found', key: existing };
  let onDisk: boolean | null;
  try { onDisk = deps.encryptedJournalExists(); } catch { onDisk = null; }
  if (onDisk === true) return { kind: 'missing' };
  // Nothing encrypted to lose (a fresh install), or no way to look, which is
  // every binary before this rule existed and behaves as they did.
  try {
    const key = deps.generate();
    deps.write(key);
    return { kind: 'new', key };
  } catch (e) {
    // A key that was not saved must never be used: the store it encrypted
    // would be unreadable on the next launch.
    return { kind: 'threw', reason: keyErrorWord(e) };
  }
}
