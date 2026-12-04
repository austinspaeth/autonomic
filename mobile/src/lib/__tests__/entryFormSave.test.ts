/**
 * Editing a logged medication with no Amount used to be impossible: Save was
 * refused with "Enter a value" because Amount was the form's only number
 * field, and the refusal was a toast drawn UNDER the sheet, so the tap looked
 * dead. New logs never noticed, because the picker writes the entry directly.
 * High BP, High HR and Twitching had the same trap.
 *
 * What is pinned here:
 *  - the INVARIANT behind the bug: anything the log picker can write (every
 *    medication and symptom, built-in or custom, logged with no numbers) can
 *    be saved again from its edit form untouched;
 *  - nothing is invented: an empty Amount is stored as '' (what a Health
 *    import with no dose already stores, read as absent everywhere), never 0;
 *  - a dose that IS there survives an edit as typed, unit included;
 *  - the rule still bites where it should (activities, readings, blood
 *    pressure), and the set of types it was relaxed for is exactly the
 *    intended one, so a later edit cannot quietly widen it;
 *  - custom medications saved before Amount was optional are covered with no
 *    migration, and resolving never mutates the registry.
 */
import { ACTIVITY_TYPES, entryFields, isNumberField, MED_TYPES, READING_TYPES, SYMPTOM_TYPES } from '../registry';
import { typesFor } from '../typeCatalog';
import { CUSTOM_FIELDS, type TypeKind } from '../typeResolve';
import { applyFormFields, ENTER_BP, ENTER_VALUE, saveBlocker, type FormValues } from '../entryFormSave';
import type { AppState, Entry, FieldDef, TypeDef } from '../types';

// typeCatalog's write helpers pull in the MMKV store; typesFor itself is pure.
jest.mock('../../store/store', () => ({ getState: jest.fn(), save: jest.fn() }));

const state = (customTypes: Partial<Record<TypeKind, Record<string, TypeDef>>> = {}) =>
  ({ hiddenTypes: {}, customTypes } as unknown as AppState);

/** A custom type exactly as the journal holds it: JSON, written by a build in
 *  which Amount was NOT optional (the shape every existing install carries). */
const legacyCustomMed = (label: string, dosage?: string): TypeDef => JSON.parse(JSON.stringify({
  label, icon: 'pill', userDefined: true, ...(dosage ? { dosage } : {}),
  fields: [
    { type: 'time', key: 'time', label: 'Time' },
    { type: 'number', key: 'amount', label: 'Amount' },
  ],
}));

/** What `useFormState` opens an edit form holding, for the fields this test
 *  cares about: stored text as-is, an absent value as '', checks as booleans,
 *  a select's first option when unset. */
function formFor(fields: FieldDef[], entry: Entry): FormValues {
  const out: FormValues = {};
  fields.forEach((f) => {
    if (!f.key) return;
    if (f.type === 'check') out[f.key] = !!entry[f.key];
    else if (f.type === 'select') out[f.key] = (entry[f.key] as string) ?? (f.options ? f.options[0] : '');
    else out[f.key] = entry[f.key] != null ? String(entry[f.key]) : '';
  });
  return out;
}

/** The entry `LogPicker.logSelected` writes for one picked type. */
function pickerEntry(type: string, def: TypeDef, kind: 'meds' | 'symptoms'): Entry {
  const e: Entry = { id: 'e1', type, time: '08:15', note: '' };
  if (kind === 'meds' && def.dosage) e.amount = def.dosage;
  return e;
}

/** Re-save an entry from its edit form after changing only `changes`. */
function resave(type: string, def: TypeDef, entry: Entry, changes: FormValues = {}) {
  const fields = entryFields(def);
  const form = { ...formFor(fields, entry), ...changes };
  const why = saveBlocker(type, fields, form);
  return { why, saved: why ? null : applyFormFields(entry, fields, form) };
}

describe('the reported bug: editing a medication logged with no dose', () => {
  const meds = typesFor(state(), 'meds');

  it('saves a Time-only edit, keeping the dose absent', () => {
    const entry: Entry = { id: 'm1', type: 'allegra', time: '08:00', note: '' };
    const { why, saved } = resave('allegra', meds.allegra, entry, { time: '09:30' });
    expect(why).toBeNull();
    expect(saved!.time).toBe('09:30');
    expect(saved!.amount).toBe('');
    expect(saved!.id).toBe('m1');
  });

  it('saves a Notes-only edit', () => {
    const entry: Entry = { id: 'm1', type: 'pepsidAc', time: '08:00', note: '' };
    const { why, saved } = resave('pepsidAc', meds.pepsidAc, entry, { note: '  with food ' });
    expect(why).toBeNull();
    expect(saved!.note).toBe('with food');
    expect(saved!.time).toBe('08:00');
  });

  it('never writes 0 or any placeholder for a missing dose', () => {
    // Both an entry with no amount key and a Health import's '' must stay empty.
    for (const amount of [undefined, '']) {
      const entry: Entry = { id: 'm1', type: 'allegra', time: '08:00', note: '', ...(amount === undefined ? {} : { amount }) };
      const { saved } = resave('allegra', meds.allegra, entry, { note: 'x' });
      expect(saved!.amount).toBe('');
      expect(saved!.amount).not.toBe(0);
      expect(saved!.amount).not.toBe('0');
    }
  });

  it('keeps a dose that is there, exactly as typed, unit included', () => {
    const entry: Entry = { id: 'm1', type: 'allegra', time: '08:00', note: '', amount: '180 mg' };
    const { why, saved } = resave('allegra', meds.allegra, entry, { time: '10:00' });
    expect(why).toBeNull();
    expect(saved!.amount).toBe('180 mg');
  });

  it('saves a dose the user types in while editing (trimmed)', () => {
    const entry: Entry = { id: 'm1', type: 'allegra', time: '08:00', note: '' };
    expect(resave('allegra', meds.allegra, entry, { amount: ' 2 capsules ' }).saved!.amount).toBe('2 capsules');
  });

  it('lets a dose be cleared, storing it empty rather than refusing', () => {
    const entry: Entry = { id: 'm1', type: 'allegra', time: '08:00', note: '', amount: '180 mg' };
    const { why, saved } = resave('allegra', meds.allegra, entry, { amount: '' });
    expect(why).toBeNull();
    expect(saved!.amount).toBe('');
  });

  it('keeps fields the form does not show (scores, import markers) intact', () => {
    const entry: Entry = { id: 'm1', type: 'allegra', time: '08:00', note: 'Moderate · From Apple Health', imported: true, healthKey: 'med-1' };
    const { saved } = resave('allegra', meds.allegra, entry, { time: '08:05' });
    expect(saved!.imported).toBe(true);
    expect(saved!.healthKey).toBe('med-1');
  });
});

describe('invariant: anything the log picker writes can be saved again untouched', () => {
  const customMed = { 'custom-magnesium': legacyCustomMed('Magnesium', '400mg'), 'custom-coq10': legacyCustomMed('CoQ10') };
  const customSymptom = { 'custom-brain-fog': JSON.parse(JSON.stringify({ label: 'Brain fog', icon: 'alert', userDefined: true, fields: CUSTOM_FIELDS.symptoms })) };
  const s = state({ meds: customMed, symptoms: customSymptom });

  (['meds', 'symptoms'] as const).forEach((kind) => {
    const types = typesFor(s, kind);
    it(`covers every ${kind} type (${Object.keys(types).length}, custom included)`, () => {
      const refused = Object.keys(types).filter((k) => {
        const entry = pickerEntry(k, types[k], kind);
        return resave(k, types[k], entry).why !== null;
      });
      expect(refused).toEqual([]);
    });
  });

  it('High BP, High HR and Twitching save a Time/Notes edit with their numbers empty', () => {
    const symptoms = typesFor(state(), 'symptoms');
    for (const k of ['highBp', 'labileHr', 'twitching']) {
      const entry = pickerEntry(k, symptoms[k], 'symptoms');
      const { why, saved } = resave(k, symptoms[k], entry, { time: '14:00', note: 'after lunch' });
      expect(why).toBeNull();
      expect(saved!.time).toBe('14:00');
      expect(saved!.note).toBe('after lunch');
      entryFields(symptoms[k]).filter(isNumberField).forEach((f) => expect(saved![f.key!]).toBe(''));
    }
  });

  it('High BP still keeps the numbers somebody does enter', () => {
    const symptoms = typesFor(state(), 'symptoms');
    const entry = pickerEntry('highBp', symptoms.highBp, 'symptoms');
    const { saved } = resave('highBp', symptoms.highBp, entry, { sys: '150', dia: '95' });
    expect(saved!.sys).toBe('150');
    expect(saved!.dia).toBe('95');
  });
});

describe('custom medications saved before Amount was optional', () => {
  it('get an optional Amount from typesFor, with no migration', () => {
    const stored = legacyCustomMed('Magnesium', '400mg');
    const resolved = typesFor(state({ meds: { 'custom-magnesium': stored } }), 'meds')['custom-magnesium'];
    expect(resolved.fields!.find((f) => f.key === 'amount')!.optional).toBe(true);
    expect(resolved.dosage).toBe('400mg');
    expect(resolved.label).toBe('Magnesium');
    // The stored definition is not touched: it is the user's journal.
    expect(stored.fields!.find((f) => f.key === 'amount')!.optional).toBeUndefined();
  });

  it('save a no-dose edit', () => {
    const def = typesFor(state({ meds: { 'custom-coq10': legacyCustomMed('CoQ10') } }), 'meds')['custom-coq10'];
    const entry: Entry = { id: 'c1', type: 'custom-coq10', time: '07:00', note: '' };
    expect(resave('custom-coq10', def, entry, { note: 'x' }).why).toBeNull();
  });

  it('new custom medications are created with Amount optional', () => {
    expect(CUSTOM_FIELDS.meds!.find((f) => f.key === 'amount')!.optional).toBe(true);
  });

  it('resolving does not mutate the built-in registry or hand out shared field objects', () => {
    const before = JSON.stringify(MED_TYPES);
    const resolved = typesFor(state({ meds: { 'custom-x': legacyCustomMed('X') } }), 'meds');
    expect(JSON.stringify(MED_TYPES)).toBe(before);
    // Built-ins are already optional, so they resolve to the registry's own object.
    expect(resolved.allegra).toBe(MED_TYPES.allegra);
  });

  it('every resolved medication, built-in or custom, has an optional Amount', () => {
    const resolved = typesFor(state({ meds: { 'custom-x': legacyCustomMed('X') } }), 'meds');
    Object.values(resolved).forEach((def) => {
      const amount = (def.fields || []).find((f) => f.key === 'amount');
      if (amount) expect(amount.optional).toBe(true);
    });
  });
});

describe('the rule still bites where it should', () => {
  it('refuses a blood-pressure reading with neither pressure', () => {
    const fields = entryFields(READING_TYPES.bp);
    expect(saveBlocker('bp', fields, formFor(fields, { id: 'r', type: 'bp', time: '08:00', note: '' }))).toBe(ENTER_BP);
    expect(saveBlocker('bp', fields, { sys: '120' })).toBeNull();
    expect(saveBlocker('bp', fields, { dia: ' 80 ' })).toBeNull();
    expect(saveBlocker('bp', fields, { sys: '  ', dia: '' })).toBe(ENTER_BP);
  });

  it('refuses an empty resting-HR reading', () => {
    const fields = entryFields(READING_TYPES.restingHr);
    expect(saveBlocker('restingHr', fields, {})).toBe(ENTER_VALUE);
  });

  it('refuses an activity with no numbers and no ticks, and accepts one with either', () => {
    // Find an activity that has both number fields and a checkbox.
    const k = Object.keys(ACTIVITY_TYPES).find((t) => {
      const f = entryFields(ACTIVITY_TYPES[t]);
      return f.some(isNumberField) && f.some((x) => x.type === 'check');
    })!;
    const fields = entryFields(ACTIVITY_TYPES[k]);
    const num = fields.find(isNumberField)!;
    const check = fields.find((f) => f.type === 'check')!;
    expect(saveBlocker(k, fields, { time: '08:00', note: 'hi' })).toBe(ENTER_VALUE);
    expect(saveBlocker(k, fields, { [num.key!]: '30' })).toBeNull();
    expect(saveBlocker(k, fields, { [check.key!]: true })).toBeNull();
    expect(saveBlocker(k, fields, { [num.key!]: '   ' })).toBe(ENTER_VALUE);
  });

  it('treats whitespace as empty, and 0 as a real value', () => {
    const fields: FieldDef[] = [{ type: 'number', key: 'x', label: 'X' }];
    expect(saveBlocker('t', fields, { x: '  ' })).toBe(ENTER_VALUE);
    expect(saveBlocker('t', fields, { x: '0' })).toBeNull();
  });

  it('counts only REQUIRED number fields toward the rule', () => {
    const fields: FieldDef[] = [
      { type: 'number', key: 'a', label: 'A' },
      { type: 'number', key: 'b', label: 'B', optional: true },
    ];
    expect(saveBlocker('t', fields, { b: '5' })).toBe(ENTER_VALUE);
    expect(saveBlocker('t', fields, { a: '5' })).toBeNull();
    expect(saveBlocker('t', [{ type: 'number', key: 'b', optional: true }], {})).toBeNull();
    expect(saveBlocker('t', [], {})).toBeNull();
  });

  it('relaxed exactly the intended types and no others', () => {
    // Types with number fields where none is required. Widening this set means
    // a type that used to insist on a value now saves empty: decide that on
    // purpose, and update this list.
    const relaxed: string[] = [];
    const scan = (prefix: string, map: Record<string, TypeDef>) => Object.keys(map).forEach((k) => {
      const nums = entryFields(map[k]).filter(isNumberField);
      if (nums.length && nums.every((f) => f.optional)) relaxed.push(`${prefix}:${k}`);
    });
    scan('readings', READING_TYPES);
    scan('activities', ACTIVITY_TYPES);
    scan('symptoms', SYMPTOM_TYPES);
    scan('meds', MED_TYPES);
    expect(relaxed.sort()).toEqual([
      ...Object.keys(MED_TYPES).map((k) => `meds:${k}`),
      'symptoms:highBp', 'symptoms:labileHr', 'symptoms:twitching',
    ].sort());
  });
});

describe('applyFormFields', () => {
  it('stores checks as booleans, trims text, and skips dividers', () => {
    const fields: FieldDef[] = [
      { type: 'number', key: 'n', label: 'N' },
      { divider: true },
      { type: 'check', key: 'c', label: 'C' },
      { type: 'textarea', key: 'note', label: 'Notes' },
    ];
    const r = applyFormFields({ id: 'a', type: 't', time: '08:00', note: '' }, fields, { n: ' 12 ', c: '' as unknown as boolean, note: ' hi ' });
    expect(r).toEqual({ id: 'a', type: 't', time: '08:00', n: '12', c: false, note: 'hi' });
  });

  it('does not mutate the entry it started from', () => {
    const initial: Entry = { id: 'a', type: 'allegra', time: '08:00', note: '' };
    applyFormFields(initial, entryFields(MED_TYPES.allegra), { time: '09:00', amount: '1', note: 'x' });
    expect(initial).toEqual({ id: 'a', type: 'allegra', time: '08:00', note: '' });
  });
});
