/**
 * Keeping the clean-day protocol honest about which types still exist.
 *
 * The protocol holds type KEYS. Deleting a type used to leave its key behind,
 * and the editor lists only types that exist, so the requirement stayed on the
 * checklist (and failed every day) with no row left anywhere to untick it. A
 * user who moved from logging sodium as a medication to the salt tracker could
 * not get sodium off their protocol at all.
 *
 * Pure: no store, no native, no React.
 */
import type { AppState, Protocol } from './types';
import { typesFor } from './typeResolve';

/** `protocol` without the types this journal no longer has. The SAME object
 *  when there is nothing to drop, so callers can tell. */
export function dropMissingTypes(
  protocol: Protocol, catalog: Pick<AppState, 'customTypes' | 'hiddenTypes'>,
): Protocol {
  const kept = (kind: 'meds' | 'activities' | 'triggers') => {
    const have = typesFor(catalog as AppState, kind);
    return protocol[kind].types.filter((k) => Object.prototype.hasOwnProperty.call(have, k));
  };
  const meds = kept('meds');
  const activities = kept('activities');
  const triggers = kept('triggers');
  if (meds.length === protocol.meds.types.length
    && activities.length === protocol.activities.types.length
    && triggers.length === protocol.triggers.types.length) return protocol;
  return {
    ...protocol,
    meds: { ...protocol.meds, types: meds },
    activities: { ...protocol.activities, types: activities },
    // An EMPTY trigger list means "avoid every trigger", so losing the last
    // named one must switch the rule off rather than widen it to all of them.
    triggers: {
      ...protocol.triggers,
      types: triggers,
      enabled: protocol.triggers.enabled && !(protocol.triggers.types.length > 0 && triggers.length === 0),
    },
  };
}
