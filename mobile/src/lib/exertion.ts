/**
 * A hand-set exertion line for the pacing budget (profile.exertionBpm).
 *
 * Its own tiny module so the migrator and the scoring context can both reach
 * the one range check without importing each other.
 */

/** The range a hand-set exertion line may take. Outside it the number is a
 *  typo (or a resting rate), never a line, and the derived one is used. */
export const EXERTION_BPM_MIN = 60;
export const EXERTION_BPM_MAX = 220;

/** The number as a usable line, or undefined when it is not one. */
export function validExertionBpm(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isInteger(n) && n >= EXERTION_BPM_MIN && n <= EXERTION_BPM_MAX ? n : undefined;
}
