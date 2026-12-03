/**
 * The shell over ./heardFrom: whether the card has been raised, in the
 * plaintext flags MMKV.
 *
 * Flags MMKV, not the journal: it is about the PERSON, so it never rides an
 * export or import and it survives "Clear all data" — erasing a journal is not
 * a request to be asked again. Silent on failure: an unwritable store degrades
 * to in-memory for the session.
 */
import { MMKV } from 'react-native-mmkv';
import { EMPTY_HEARD_FROM, parseHeardFromMemory, type HeardFromMemory } from './heardFrom';

const FLAGS_ID = 'autonomic.flags';
const KEY = 'heardFrom';

let kv: MMKV | null | undefined;
let mem: HeardFromMemory | null = null;

function store(): MMKV | null {
  if (kv !== undefined) return kv;
  try { kv = new MMKV({ id: FLAGS_ID }); } catch { kv = null; }
  return kv;
}

export function heardFromMemory(): HeardFromMemory {
  if (mem) return mem;
  try { mem = parseHeardFromMemory(store()?.getString(KEY)); } catch { mem = EMPTY_HEARD_FROM; }
  return mem;
}

/** The card is being raised. Stamped BEFORE it renders: a close is as final
 *  as an answer, and nothing reports back that the card was seen. */
export function noteHeardFromAsked(): void {
  mem = { asked: true };
  try { store()?.set(KEY, JSON.stringify(mem)); } catch { /* in-memory only */ }
}
