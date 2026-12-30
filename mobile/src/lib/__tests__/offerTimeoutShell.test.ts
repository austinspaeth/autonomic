/**
 * store/ping.ts end to end: a `timeout` from the purchase watchdog is queued
 * HELD, withdrawn when the store confirms the tapped SKU inside the tap
 * window, and POSTed (with the day's headcount) once the window ends when it
 * does not. Storage and the network are fakes.
 */
import type { NewPurchaseEvent, PurchaseOutcomeEvent } from '../../store/iap';
import { TAP_WINDOW_MS } from '../subscriberPing';

const kv = new Map<string, string>();
let outcomeCb: ((o: PurchaseOutcomeEvent) => void) | undefined;
const purchaseCbs: ((e: NewPurchaseEvent) => void)[] = [];
const fetchMock = jest.fn(async () => ({ ok: true, status: 204, json: async () => ({}) }));

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { addEventListener: () => ({ remove() {} }) },
}), { virtual: true });
jest.mock('react-native-mmkv', () => ({
  MMKV: class {
    getString(k: string) { return kv.get(k); }
    set(k: string, v: string) { kv.set(k, String(v)); }
    delete(k: string) { kv.delete(k); }
    remove(k: string) { kv.delete(k); }
    contains(k: string) { return kv.has(k); }
  },
}), { virtual: true });
jest.mock('expo-constants', () => ({ default: { expoConfig: { version: '2.2.0' } } }), { virtual: true });
jest.mock('../../store/errorReport', () => ({ reportFault: () => undefined }));
jest.mock('../../store/tier', () => ({ getTier: () => 'free' }));
jest.mock('../../store/iap', () => ({
  getIapState: () => ({ ready: false, isPro: false, purchasing: false, products: [] }),
  hasRecentTap: () => false,
  onNewPurchase: (cb: (e: NewPurchaseEvent) => void) => { purchaseCbs.push(cb); return () => undefined; },
  onPurchaseOutcome: (cb: (o: PurchaseOutcomeEvent) => void) => { outcomeCb = cb; return () => undefined; },
  paywallBypassed: () => false,
  subscribeIap: () => () => undefined,
  tapOriginFor: () => undefined,
}));

(global as unknown as { __DEV__: boolean }).__DEV__ = false;
(global as unknown as { fetch: unknown }).fetch = fetchMock;

const YEARLY = 'com.autonomic.journal.yearly';
const MONTHLY = 'com.autonomic.journal.monthly';
const T0 = new Date('2026-12-04T15:00:00Z').getTime();

const oflPosts = () => fetchMock.mock.calls
  .map((c) => c as unknown as [string, { method?: string; body?: string }])
  .filter(([url, init]) => url.includes('/ofl/') && init?.method === 'POST')
  .map(([, init]) => JSON.parse(String(init.body)));

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

async function boot() {
  const ping = await import('../../store/ping');
  ping.initPing();
  await jest.runOnlyPendingTimersAsync().catch(() => undefined);
  await settle();
  fetchMock.mockClear();
  return ping;
}

const timeout = (sku = YEARLY, origin: PurchaseOutcomeEvent['origin'] = 'annual'): PurchaseOutcomeEvent =>
  ({ sku, origin, outcome: 'timeout', tappedAt: T0 });
const confirm = (sku: string) => purchaseCbs.forEach((cb) => cb({ sku, acknowledged: false, evidence: 'V' }));

beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers({ now: T0 + 2 * 60_000 });
  kv.clear();
  purchaseCbs.length = 0;
  outcomeCb = undefined;
  fetchMock.mockClear();
});
afterEach(() => jest.useRealTimers());

test('a purchase of the tapped SKU inside the window: no timeout is ever sent', async () => {
  await boot();
  outcomeCb?.(timeout());
  await settle();
  expect(oflPosts()).toEqual([]);

  jest.setSystemTime(T0 + 7 * 60_000);
  confirm(YEARLY);
  await jest.advanceTimersByTimeAsync(TAP_WINDOW_MS);
  await settle();
  expect(oflPosts()).toEqual([]);
  expect(JSON.parse(kv.get('pingOflQueue') || '[]')).toEqual([]);
  // The day's headcount was never spent on it.
  expect(kv.get('pingLastOflA')).toBeUndefined();
});

test('a real timeout is reported once, with the day headcount, when the window ends', async () => {
  await boot();
  outcomeCb?.(timeout());
  await settle();
  await jest.advanceTimersByTimeAsync(TAP_WINDOW_MS);
  await settle();
  const posts = oflPosts();
  expect(posts).toEqual([{ outcome: 'timeout', d: 1 }]);
  expect(kv.get('pingLastOflA')).toBeDefined();
});

test('a purchase of a different SKU leaves the timeout to be reported', async () => {
  await boot();
  outcomeCb?.(timeout(YEARLY));
  confirm(MONTHLY);
  await jest.advanceTimersByTimeAsync(TAP_WINDOW_MS);
  await settle();
  expect(oflPosts().map((b) => b.outcome)).toEqual(['timeout']);
});

test('every other outcome is still sent at once, past a held timeout', async () => {
  await boot();
  outcomeCb?.(timeout());
  outcomeCb?.({ sku: MONTHLY, origin: 'paywall', outcome: 'failed', tappedAt: T0, error: { code: 'network-error' } });
  await settle();
  expect(oflPosts().map((b) => b.outcome)).toEqual(['failed']);
});

test('a held timeout survives a relaunch and is released by the next one past the window', async () => {
  await boot();
  outcomeCb?.(timeout());
  await settle();
  expect(JSON.parse(kv.get('pingOflQueue') || '[]')).toHaveLength(1);

  // Process dies; relaunch after the window.
  jest.resetModules();
  purchaseCbs.length = 0;
  jest.setSystemTime(T0 + TAP_WINDOW_MS + 60_000);
  const ping = await import('../../store/ping');
  ping.initPing();
  await settle();
  expect(oflPosts().map((b) => b.outcome)).toEqual(['timeout']);
});
