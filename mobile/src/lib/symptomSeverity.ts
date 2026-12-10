/**
 * How bad a symptom was: Mild, Moderate or Severe, always OPTIONAL.
 *
 * Every symptom offers it (stamped at resolve time in `typesFor`, like a
 * symptom's end time, so a user-created symptom gets it with no migration).
 * Nothing is ever graded on the user's behalf: an entry with no severity is
 * UNKNOWN, never Mild, which is why the field has no default.
 *
 * `severityOf` is the ONE reader, because a grade reaches the journal three
 * ways: the field itself; Twitching's own older select (Minor / Severe); and
 * an Apple Health import from before the field existed, which carried its
 * grade at the start of the note ("Moderate · From Apple Health").
 */
import type { Entry, FieldDef } from './types';

export const SEVERITIES = ['Mild', 'Moderate', 'Severe'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** The field `entryFields` adds to a rated type, before the note. */
export const SEVERITY_FIELD: FieldDef = { type: 'severity', key: 'severity', label: 'Severity (optional)', optional: true };

const WORD: Record<string, Severity> = { mild: 'Mild', minor: 'Mild', moderate: 'Moderate', severe: 'Severe' };

/** A severity word, or null for anything else (an empty value included). */
export function asSeverity(v: unknown): Severity | null {
  return typeof v === 'string' ? WORD[v.trim().toLowerCase()] ?? null : null;
}

/** An entry's severity, wherever it was recorded, or null when unknown. */
export function severityOf(e: Entry): Severity | null {
  const own = asSeverity(e.severity);
  if (own) return own;
  if (e.imported) {
    const m = /^(Mild|Moderate|Severe)\b/.exec(String(e.note || ''));
    if (m) return m[1] as Severity;
  }
  return null;
}
