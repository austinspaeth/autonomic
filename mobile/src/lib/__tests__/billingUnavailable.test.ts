import { billingUnavailable, billingUnavailableNow, offerCanRaise, registerBillingUnavailable, type BillingInput } from '../billingUnavailable';

const base: BillingInput = { ready: true, isPro: false, bypassed: false, productCount: 0, initDone: true };

describe('billingUnavailable', () => {
  it('is true once the launch attempts finished with no products', () => {
    expect(billingUnavailable(base)).toBe(true);
  });
  it('is true when the store latched blocked, even mid-retries', () => {
    expect(billingUnavailable({ ...base, initDone: false, blocked: 'Update the Play Store' })).toBe(true);
    expect(billingUnavailable({ ...base, productCount: 3, blocked: 'x' })).toBe(true);
  });
  it('is false while the cold start is still retrying', () => {
    expect(billingUnavailable({ ...base, initDone: false })).toBe(false);
  });
  it('is false before the store is ready', () => {
    expect(billingUnavailable({ ...base, ready: false, blocked: 'x' })).toBe(false);
  });
  it('flips back when products arrive', () => {
    expect(billingUnavailable({ ...base, productCount: 2 })).toBe(false);
  });
  it('is never true for Pro or a bypassed build', () => {
    expect(billingUnavailable({ ...base, isPro: true, blocked: 'x' })).toBe(false);
    expect(billingUnavailable({ ...base, bypassed: true, blocked: 'x' })).toBe(false);
  });
});

describe('offerCanRaise', () => {
  it('defers while the cold start is still retrying', () => {
    expect(offerCanRaise({ ...base, initDone: false })).toBe(false);
  });
  it('raises once products are in, even before the retries end', () => {
    expect(offerCanRaise({ ...base, initDone: false, productCount: 3 })).toBe(true);
  });
  it('never raises while billing is unavailable', () => {
    expect(offerCanRaise(base)).toBe(false);
    expect(offerCanRaise({ ...base, productCount: 3, blocked: 'x' })).toBe(false);
  });
  it('raises for a bypassed build once init is done (dev previews)', () => {
    expect(offerCanRaise({ ...base, bypassed: true })).toBe(true);
  });
});

describe('billingUnavailableNow', () => {
  it('answers through the registered shell, and safely when it throws', () => {
    registerBillingUnavailable(() => true);
    expect(billingUnavailableNow()).toBe(true);
    registerBillingUnavailable(() => { throw new Error('no store'); });
    expect(billingUnavailableNow()).toBe(false);
    registerBillingUnavailable(() => false);
    expect(billingUnavailableNow()).toBe(false);
  });
});
