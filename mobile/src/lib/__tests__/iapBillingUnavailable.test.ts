/**
 * The shell over src/lib/billingUnavailable.ts: `initDone` is what tells a
 * cold start still retrying apart from a store that returned nothing, and a
 * price is only ever one the store confirmed.
 */
const initConnection = jest.fn(async () => true);
const fetchProducts = jest.fn();

jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
jest.mock('react', () => ({ useSyncExternalStore: () => undefined, useMemo: (f: () => unknown) => f() }));
jest.mock('expo-iap', () => ({
  initConnection: (...a: unknown[]) => initConnection(...(a as [])),
  endConnection: async () => true,
  fetchProducts: (...a: unknown[]) => fetchProducts(...a),
  getAvailablePurchases: async () => [],
  requestPurchase: async () => undefined,
  finishTransaction: async () => undefined,
  deepLinkToSubscriptions: async () => undefined,
  purchaseUpdatedListener: () => ({ remove() {} }),
  purchaseErrorListener: () => ({ remove() {} }),
}), { virtual: true });
jest.mock('../../../modules/app-env', () => ({
  isSideloadedAndroidBuild: () => false,
  isTestFlightBuild: () => false,
}));
jest.mock('../diagnostics/errorLog', () => ({ logError: jest.fn() }));

(global as unknown as { __DEV__: boolean }).__DEV__ = false;

const yearly = { id: 'com.autonomic.journal.yearly', platform: 'android', displayPrice: '$49.99', subscriptionOffers: [] };
const monthly = { id: 'com.autonomic.journal.monthly', platform: 'android', displayPrice: '$7.99', subscriptionOffers: [] };

beforeEach(() => {
  jest.resetModules();
  fetchProducts.mockReset();
});

test('no products after the launch attempts is unavailable, and products later flip it back', async () => {
  fetchProducts.mockResolvedValueOnce([]);
  const iap = await import('../../store/iap');
  const { billingUnavailableNow } = await import('../billingUnavailable');
  expect(iap.isBillingUnavailable()).toBe(false); // not ready yet
  await iap.initIap();
  expect(iap.getIapState().initDone).toBe(true);
  expect(iap.isBillingUnavailable()).toBe(true);
  expect(billingUnavailableNow()).toBe(true);
  expect(iap.canRaiseOffer()).toBe(false);
  expect(iap.confirmedPrices(iap.getIapState(), ['com.autonomic.journal.yearly'])).toBeNull();

  fetchProducts.mockResolvedValue([yearly, monthly]);
  await iap.ensureIapReady();
  expect(iap.isBillingUnavailable()).toBe(false);
  expect(billingUnavailableNow()).toBe(false);
  expect(iap.canRaiseOffer()).toBe(true);
  expect(iap.confirmedPrices(iap.getIapState(), ['com.autonomic.journal.monthly', 'com.autonomic.journal.yearly']))
    .toEqual(['$7.99', '$49.99']);
  // A SKU the store did not return has no confirmed price, so nothing paints.
  expect(iap.confirmedPrices(iap.getIapState(), ['com.autonomic.journal.yearly.founder'])).toBeNull();
});
