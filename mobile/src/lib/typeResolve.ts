/**
 * Type resolution, with no store attached.
 *
 * `typesFor` was always pure — it takes the state it reads — but it lived in
 * ./typeCatalog beside `addCustomType`/`deleteType`, which import the store.
 * That made "what types does this user have" unreachable from the pure
 * libraries: src/lib/budget resolves an activity's load weight through it and
 * must not pull MMKV and react-native into a unit test. So the pure half lives
 * here and ./typeCatalog re-exports it, leaving every existing import working.
 */
import { ACTIVITY_TYPES, MED_TYPES, SYMPTOM_TYPES, TRIGGER_TYPES } from './registry';
import type { AppState, TypeDef } from './types';

export type TypeKind = 'activities' | 'meds' | 'symptoms' | 'triggers';

export const BUILTIN: Record<TypeKind, Record<string, TypeDef>> = {
  activities: ACTIVITY_TYPES,
  meds: MED_TYPES,
  symptoms: SYMPTOM_TYPES,
  triggers: TRIGGER_TYPES,
};

/** Default field schema for a user-created type of each kind. Custom activities
 *  capture the metrics the analysis cares about: duration and min/max HR. */
export const CUSTOM_FIELDS: Record<TypeKind, TypeDef['fields']> = {
  activities: [
    { key: 'duration', label: 'Duration', unit: 'min' },
    { key: 'minHr', label: 'Min HR' },
    { key: 'maxHr', label: 'Max HR' },
  ],
  meds: [
    { type: 'time', key: 'time', label: 'Time' },
    { type: 'number', key: 'amount', label: 'Amount', optional: true },
  ],
  symptoms: [],
  triggers: [],
};

export const CUSTOM_ICON: Record<TypeKind, string> = {
  activities: 'activity', meds: 'pill', symptoms: 'alert', triggers: 'alert',
};

/** Registry + user-defined types, minus deleted built-ins. Alphabetical by
 *  label so user-created types slot in among the built-ins; "Other …"
 *  catch-alls sink to the bottom. */
export function typesFor(state: AppState, kind: TypeKind): Record<string, TypeDef> {
  const hidden = new Set(state.hiddenTypes?.[kind] || []);
  const merged: Record<string, TypeDef> = {};
  // A built-in added after somebody made their own of the same name ("Fall")
  // gives way to theirs, so the picker never offers the same thing twice.
  const own = state.customTypes?.[kind] || {};
  const ownLabels = new Set(Object.values(own).map((t) => t.label.trim().toLowerCase()));
  Object.keys(BUILTIN[kind]).forEach((k) => {
    if (!hidden.has(k) && !ownLabels.has(BUILTIN[kind][k].label.trim().toLowerCase())) merged[k] = BUILTIN[kind][k];
  });
  Object.assign(merged, own);
  const isOther = (t: TypeDef) => /^other\b/i.test(t.label);
  const out: Record<string, TypeDef> = {};
  Object.keys(merged)
    .sort((a, b) => {
      if (isOther(merged[a]) !== isOther(merged[b])) return isOther(merged[a]) ? 1 : -1;
      return merged[a].label.localeCompare(merged[b].label, undefined, { sensitivity: 'base' });
    })
    .forEach((k) => {
      // A symptom lasts, so its form offers an optional end time, and it can be
      // graded. Stamped here rather than on each registry def so user-created
      // symptoms — including ones saved before this shipped — get both with no
      // migration. A type with a severity of its own (Twitching) keeps it.
      const t = merged[k];
      if (kind === 'symptoms') {
        const ends = !t.ends && !t.noTime;
        const rated = !t.rated && !(t.fields || []).some((f) => f.key === 'severity');
        out[k] = ends || rated ? { ...t, ...(ends ? { ends: true } : {}), ...(rated ? { rated: true } : {}) } : t;
      }
      else if (kind === 'meds') out[k] = withOptionalAmount(t);
      else out[k] = t;
    });
  return out;
}

/** A medication's Amount is optional, whatever its stored definition says.
 *  Stamped at resolve time, for the same reason as a symptom's `ends`: a
 *  user-created medication persisted its own copy of the fields when it was
 *  made, so one saved before Amount became optional would otherwise refuse
 *  every edit of a dose logged without one. Copies, never mutates. */
function withOptionalAmount(t: TypeDef): TypeDef {
  const fields = t.fields || [];
  if (!fields.some((f) => f.key === 'amount' && !f.optional)) return t;
  return { ...t, fields: fields.map((f) => (f.key === 'amount' && !f.optional ? { ...f, optional: true } : f)) };
}

/** True when any day references the type (blocks deletion). */
export function typeInUse(state: AppState, kind: TypeKind, key: string): boolean {
  const days = state.days || {};
  for (const dk of Object.keys(days)) {
    const d = days[dk];
    if (!d) continue;
    if (kind === 'triggers') {
      if ((d.food?.triggers?.[key] || 0) > 0) return true;
    } else if ((d[kind] || []).some((e) => e.type === key)) {
      return true;
    }
  }
  return false;
}

export function slugify(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

