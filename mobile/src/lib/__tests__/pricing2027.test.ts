/**
 * The 2027 price lists: on Android what the app SELLS flips to the new
 * products at midnight US Eastern on Jan 1 2027; iOS keeps selling the 2026
 * products, whose prices rise on the same ids. Every product either
 * generation ever sold stays Pro.
 */
jest.mock('react-native', () => ({ Platform: { OS: 'android' }, AppState: { addEventListener: () => ({ remove() {} }) } }));
jest.mock('react', () => ({ useSyncExternalStore: () => undefined }));
jest.mock('expo-iap', () => ({}), { virtual: true });
jest.mock('../diagnostics/errorLog', () => ({ logError: () => undefined }));
jest.mock('../../../modules/app-env', () => ({ isSideloadedAndroidBuild: () => false, isTestFlightBuild: () => false }));

import * as iap from '../../store/iap';
import { Platform } from 'react-native';

const mockPlatform = Platform as { OS: string };

const before = Date.parse('2026-12-31T23:59:59-05:00');
const after = Date.parse('2027-01-01T00:00:00-05:00');

afterEach(() => { mockPlatform.OS = 'android'; });

test('sells the 2026 products until the switch', () => {
  expect(iap.yearlySku(before)).toBe('com.autonomic.journal.yearly');
  expect(iap.monthlySku(before)).toBe('com.autonomic.journal.monthly');
  expect(iap.saleSku(before)).toBe('com.autonomic.journal.yearly.founder');
});

test('sells the 2027 products on Android from midnight Eastern on Jan 1', () => {
  expect(iap.PRICING_2027_START_MS).toBe(after);
  expect(iap.yearlySku(after)).toBe('com.autonomic.journal.yearly2027');
  expect(iap.monthlySku(after)).toBe('com.autonomic.journal.monthly2027');
  expect(iap.saleSku(after)).toBe('com.autonomic.journal.yearlypromo2027');
});

test('iOS keeps selling the 2026 products after Jan 1', () => {
  mockPlatform.OS = 'ios';
  for (const now of [before, after]) {
    expect(iap.yearlySku(now)).toBe('com.autonomic.journal.yearly');
    expect(iap.monthlySku(now)).toBe('com.autonomic.journal.monthly');
    expect(iap.saleSku(now)).toBe('com.autonomic.journal.yearly.founder');
  }
});

test('iOS fallback prices rise on the same products on Jan 1', () => {
  mockPlatform.OS = 'ios';
  expect(iap.fallbackPrice(iap.LEGACY_YEARLY_SKU, before)).toBe('$49.99');
  expect(iap.fallbackPrice(iap.LEGACY_MONTHLY_SKU, before)).toBe('$7.99');
  expect(iap.fallbackPrice(iap.LEGACY_SALE_YEARLY_SKU, before)).toBe('$35.99');
  expect(iap.fallbackPrice(iap.LEGACY_YEARLY_SKU, after)).toBe('$59.99');
  expect(iap.fallbackPrice(iap.LEGACY_MONTHLY_SKU, after)).toBe('$9.99');
  expect(iap.fallbackPrice(iap.LEGACY_SALE_YEARLY_SKU, after)).toBe('$39.99');
  expect(iap.fallbackPrice(iap.PROMO_YEARLY_SKU, after)).toBe('$24.99');
});

test('Android fallback prices for the 2026 products stay grandfathered', () => {
  expect(iap.fallbackPrice(iap.LEGACY_YEARLY_SKU, after)).toBe('$49.99');
  expect(iap.fallbackPrice(iap.YEARLY_2027_SKU, after)).toBe('$59.99');
});

test('every product ever sold is still recognised, so old plans are grandfathered', () => {
  for (const sku of [
    'com.autonomic.journal.yearly', 'com.autonomic.journal.monthly',
    'com.autonomic.journal.yearly.promo', 'com.autonomic.journal.yearly.founder',
    'com.autonomic.journal.yearly2027', 'com.autonomic.journal.monthly2027',
    'com.autonomic.journal.yearlypromo2027',
  ]) expect(iap.PRO_SKUS).toContain(sku);
});

test('fallback prices are the new list, and the $24.99 year is unchanged', () => {
  expect(iap.FALLBACK_PRICE[iap.YEARLY_2027_SKU]).toBe('$59.99');
  expect(iap.FALLBACK_PRICE[iap.MONTHLY_2027_SKU]).toBe('$9.99');
  expect(iap.FALLBACK_PRICE[iap.SALE_YEARLY_2027_SKU]).toBe('$39.99');
  expect(iap.FALLBACK_PRICE[iap.PROMO_YEARLY_SKU]).toBe('$24.99');
});

test('a monthly plan of either generation reads as monthly', () => {
  expect(iap.isMonthlySku('com.autonomic.journal.monthly')).toBe(true);
  expect(iap.isMonthlySku('com.autonomic.journal.monthly2027')).toBe(true);
  expect(iap.isMonthlySku('com.autonomic.journal.yearly2027')).toBe(false);
  expect(iap.isMonthlySku(undefined)).toBe(false);
});
