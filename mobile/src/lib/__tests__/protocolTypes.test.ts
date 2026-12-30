/** A deleted type may not go on being a clean-day requirement. */
import { defaultState, migrate } from '../migrate';
import { dropMissingTypes } from '../protocolTypes';
import { DEFAULT_PROTOCOL, protocolCriteria, resolveProtocol } from '../scoring/day';
import { todayKey } from '../dates';
import type { AppState, Protocol, TypeDef } from '../types';

const mockHolder: { state: AppState | null } = { state: null };
jest.mock('../../store/store', () => ({ getState: () => mockHolder.state, save: jest.fn() }));
// eslint-disable-next-line import/first
import { deleteType } from '../typeCatalog';

const def = (label: string): TypeDef => ({ label, icon: 'pill', fields: [], userDefined: true });
const proto: Protocol = {
  ...DEFAULT_PROTOCOL,
  salt: { enabled: true, mg: 3000 },
  meds: { enabled: true, types: ['custom-sodium', 'custom-iron'] },
};
const journal = () => {
  const s = defaultState();
  s.customTypes = { meds: { 'custom-sodium': def('Sodium'), 'custom-iron': def('Iron') } };
  s.settings.protocol = proto;
  return s;
};
const keys = (p?: Protocol) => protocolCriteria({}, todayKey(), resolveProtocol(p)).map((c) => c.key);

it('deleting a medication takes it off the checklist and records the change', () => {
  const s = (mockHolder.state = journal());
  deleteType('meds', 'custom-sodium');
  expect(keys(s.settings.protocol)).not.toContain('meds:custom-sodium');
  expect(keys(s.settings.protocol)).toEqual(expect.arrayContaining(['meds:custom-iron', 'salt']));
  const h = s.settings.protocolHistory!;
  expect(h[h.length - 1].protocol.meds.types).toEqual(['custom-iron']);
});

it('repairs a journal that was already stuck, on load', () => {
  const s = journal();
  delete s.customTypes!.meds!['custom-sodium'];
  const out = migrate(JSON.parse(JSON.stringify(s)));
  expect(out.settings.protocol!.meds.types).toEqual(['custom-iron']);
  expect(out.settings.protocol!.salt).toEqual(proto.salt);
});

it('drops a hidden built-in, and leaves a protocol with nothing missing untouched', () => {
  const p: Protocol = { ...DEFAULT_PROTOCOL, activities: { enabled: true, types: ['walk', 'yoga'] } };
  expect(dropMissingTypes(p, {})).toBe(p);
  expect(dropMissingTypes(p, { hiddenTypes: { activities: ['yoga'] } }).activities.types).toEqual(['walk']);
});

it('never widens a named trigger rule to every trigger', () => {
  const p: Protocol = { ...DEFAULT_PROTOCOL, triggers: { enabled: true, types: ['custom-gone'] } };
  expect(dropMissingTypes(p, {}).triggers).toEqual({ enabled: false, types: [] });
});
