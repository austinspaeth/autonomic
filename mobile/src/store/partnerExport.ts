/**
 * "Show the stand test export button on this phone."
 *
 * The partner export (lib/pots/standExport) is not a feature anybody has been
 * told about yet, so its button is hidden unless this switch is on. The switch
 * lives on the support dump (8-second hold on the Settings brand card), beside
 * the analytics exclusion, for the same reason: nobody else needs it.
 *
 * Plaintext flags MMKV: it is about the phone, not the journal, so it never
 * rides an export and survives "Clear all data". Silent on failure.
 */
import { useSyncExternalStore } from 'react';
import { MMKV } from 'react-native-mmkv';

const FLAGS_ID = 'autonomic.flags';
const KEY = 'partnerExportOn';

let kv: MMKV | null | undefined;
let mem: boolean | null = null;
const subs = new Set<() => void>();

function store(): MMKV | null {
  if (kv !== undefined) return kv;
  try { kv = new MMKV({ id: FLAGS_ID }); } catch { kv = null; }
  return kv;
}

export function isPartnerExportOn(): boolean {
  if (mem === null) {
    try { mem = store()?.getBoolean(KEY) ?? false; } catch { mem = false; }
  }
  return mem;
}

export function setPartnerExportOn(on: boolean): void {
  mem = on;
  try { if (on) store()?.set(KEY, true); else store()?.delete(KEY); } catch { /* in-memory only */ }
  subs.forEach((cb) => cb());
}

const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };

export function usePartnerExportOn(): boolean {
  return useSyncExternalStore(subscribe, isPartnerExportOn);
}
