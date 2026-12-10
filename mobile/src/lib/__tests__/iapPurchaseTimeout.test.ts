/**
 * The purchase watchdog still settles a silent attempt as `timeout` after two
 * minutes (the button must not stay on "Starting…"), and the event it emits
 * carries what the ping shell needs to HOLD that report: the SKU and the tap
 * time. A purchase landing after it settles nothing a second time.
 */
const requestPurchase = jest.fn(async () => undefined);
let onPurchase: ((p: unknown) => Promise<void> | void) | undefined;

jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
jest.mock('react', () => ({ useSyncExternalStore: () => undefined }));
jest.mock('expo-iap', () => ({
  initConnection: async () => true,
  endConnection: async () => true,
  fetchProducts: async () => [{ id: 'com.autonomic.journal.yearly', displayPrice: '$49.99' }],
  getAvailablePurchases: async () => [],
  requestPurchase: () => requestPurchase(),
  finishTransaction: async () => undefined,
  deepLinkToSubscriptions: async () => undefined,
  purchaseUpdatedListener: (fn: (p: unknown) => void) => { onPurchase = fn; return { remove() {} }; },
  purchaseErrorListener: () => ({ remove() {} }),
}), { virtual: true });
jest.mock('../../../modules/app-env', () => ({
  isSideloadedAndroidBuild: () => false,
  isTestFlightBuild: () => false,
}));
jest.mock('../diagnostics/errorLog', () => ({ logError: () => undefined }));

(global as unknown as { __DEV__: boolean }).__DEV__ = false;

beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers();
  onPurchase = undefined;
});
afterEach(() => jest.useRealTimers());

test('the watchdog emits timeout with the SKU and tap time, and a late purchase settles nothing again', async () => {
  const iap = await import('../../store/iap');
  const outcomes: { outcome: string; sku: string; tappedAt?: number; origin?: string }[] = [];
  iap.onPurchaseOutcome((o) => outcomes.push(o));
  const purchases: string[] = [];
  iap.onNewPurchase((e) => purchases.push(`${e.sku}:${e.evidence}`));

  const before = Date.now();
  const started = await iap.subscribe(iap.LEGACY_YEARLY_SKU, 'annual');
  expect(started).toBe(true);

  jest.advanceTimersByTime(120_000);
  expect(outcomes).toHaveLength(1);
  expect(outcomes[0]).toMatchObject({ outcome: 'timeout', sku: iap.LEGACY_YEARLY_SKU, origin: 'annual' });
  expect(outcomes[0].tappedAt).toBeGreaterThanOrEqual(before);
  expect(iap.getIapState().purchasing).toBe(false);

  // Face ID finally clears: the store delivers the purchase five minutes on.
  jest.advanceTimersByTime(5 * 60_000);
  await onPurchase?.({
    productId: iap.LEGACY_YEARLY_SKU, purchaseState: 'purchased', transactionId: 't1',
    originalTransactionIdentifierIOS: 't1', transactionDate: Date.now(),
  });
  // Still one outcome (settled once), and the purchase is reported as a
  // verified new purchase of the tapped SKU, which is what withdraws the
  // held timeout in store/ping.ts.
  expect(outcomes).toHaveLength(1);
  expect(purchases).toContain(`${iap.LEGACY_YEARLY_SKU}:V`);
});
