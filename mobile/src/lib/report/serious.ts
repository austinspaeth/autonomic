/**
 * The serious symptoms every doctor report puts first, in one fixed order:
 * the Symptom Report's box and the Autonomic Report's stars both read this
 * list. Its own module so neither report imports the other.
 */
import { BUILTIN } from '../typeResolve';
import type { AppState } from '../types';

/** The serious symptoms, in the order they are always shown, by the short
 *  names a clinician reads ("Near faint / presyncope" is the picker's). */
export const SERIOUS: { type: string; name: string }[] = [
  { type: 'syncope', name: 'Fainting' },
  { type: 'fall', name: 'Fall' },
  { type: 'chestPain', name: 'Chest pain' },
  { type: 'shortnessOfBreath', name: 'Shortness of breath' },
  { type: 'presyncope', name: 'Near fainting' },
];
export const SERIOUS_TYPES = new Set(SERIOUS.map((s) => s.type));

/**
 * The type a symptom entry counts under in a report. A symptom the user made
 * themselves under a serious symptom's name ("Fall", "Fainting") IS that
 * symptom, so it is starred, ordered and counted with it, never listed twice.
 */
export function reportSymptomType(state: AppState, type: string): string {
  const own = state.customTypes?.symptoms?.[type];
  if (!own) return type;
  const label = own.label.trim().toLowerCase();
  const hit = SERIOUS.find((s) => s.name.toLowerCase() === label
    || (BUILTIN.symptoms[s.type]?.label || '').toLowerCase() === label);
  return hit ? hit.type : type;
}
