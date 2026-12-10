/**
 * The two pure halves of EntryForm's Save: whether the form may be saved at
 * all, and the entry it writes.
 *
 * Kept out of the component so the rules are tested rather than remembered.
 * The first rule exists because a form whose only number field is OPTIONAL (a
 * medication's Amount, the numbers on High BP / High HR / Twitching) used to
 * refuse every save while that field was empty — and since new logs from the
 * picker are written without those numbers, an entry could be logged but never
 * edited. The refusal was a toast, which draws under the sheet, so the tap
 * looked dead. EntryForm now shows the returned sentence INSIDE the form.
 */
import { isDivider, isNumberField } from './registry';
import type { Entry, FieldDef } from './types';
import { fieldStored } from './units';

/** Form values as `useFormState` holds them. */
export type FormValues = Record<string, string | boolean | undefined>;

export const ENTER_BP = 'Enter a systolic or diastolic pressure to save.';
export const ENTER_VALUE = 'Enter at least one value to save.';

const filled = (v: unknown) => String(v ?? '').trim() !== '';

/**
 * Null when the form can be saved, otherwise the sentence to show above Save.
 *
 * A blood-pressure READING needs one of its two pressures. Any other type is
 * refused only when it has REQUIRED number fields and none is filled in and no
 * checkbox is ticked. An `optional` number field never counts toward that, so
 * a type whose number fields are all optional always saves — with them empty,
 * never with an invented 0.
 */
export function saveBlocker(type: string, fields: FieldDef[], form: FormValues): string | null {
  if (type === 'bp') return filled(form.sys) || filled(form.dia) ? null : ENTER_BP;
  const required = fields.filter((f) => isNumberField(f) && !f.optional);
  if (!required.length) return null;
  if (required.some((f) => filled(form[f.key!]))) return null;
  if (fields.some((f) => f.type === 'check' && !!form[f.key!])) return null;
  return ENTER_VALUE;
}

/**
 * The entry the form writes: `initial` with every keyed field replaced by what
 * the form holds. Text is trimmed and stored as typed (a dose keeps its unit,
 * "400 mg"); an empty field is stored as '' — which every consumer reads as
 * absent, the way a Health import with no recorded dose already stores it —
 * and never as 0. Checkboxes are booleans; distance converts back to miles.
 */
export function applyFormFields(initial: Entry, fields: FieldDef[], form: FormValues): Entry {
  const r: Entry = { ...initial };
  fields.forEach((f) => {
    if (isDivider(f) || !f.key) return;
    if (f.type === 'check') r[f.key] = !!form[f.key];
    // An unanswered severity is UNKNOWN, so it is absent, never stored blank.
    else if (f.type === 'severity') { const v = String(form[f.key] ?? '').trim(); if (v) r[f.key] = v; else delete r[f.key]; }
    else r[f.key] = fieldStored(f.unit, String(form[f.key] ?? '').trim());
  });
  return r;
}
