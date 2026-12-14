/**
 * "Billing unavailable": this install cannot buy through the App Store or
 * Google Play right now, so the app must not show a price or a discount
 * anywhere (there is nothing it could sell at that price) and upgrading goes
 * to the web page instead (autonomic.care/pro, a one-time Pro code).
 *
 * Pure so the rule is testable; `useBillingUnavailable()` in src/store/iap.ts
 * is the reactive shell over the IAP store.
 *
 * Two ways in, and the second is guarded on purpose:
 *  - `blocked`: the store has said this device or account can never buy as
 *    things stand (billingCodes / iap-not-available). Known at once.
 *  - no products, but ONLY once the launch attempts have finished
 *    (`initDone`). A cold start that has not finished its retries has no
 *    products either, and treating it as unavailable would flash the web
 *    upgrade at somebody whose store is merely slow to come up.
 * Products loading later (ensureIapReady on paywall open, retryBlockedStore,
 * the foreground re-heal) flips it straight back.
 *
 * Never for a Pro install (nothing to sell) and never for a bypassed build
 * (dev / TestFlight / sideload), which is Pro without a store.
 */
export type BillingInput = {
  ready: boolean;
  isPro: boolean;
  bypassed: boolean;
  blocked?: string;
  productCount: number;
  initDone: boolean;
};

export const billingUnavailable = (s: BillingInput): boolean =>
  s.ready && !s.isPro && !s.bypassed
  && (!!s.blocked || (s.initDone && s.productCount === 0));

/**
 * May an offer card be RAISED (its milestone spent, the shared offer clock
 * taken) right now? Only once the store is known to sell: billing available
 * AND either the launch attempts have finished or products are already in.
 * A cold start still retrying is not yet an answer, and raising then would
 * spend an offer on a phone that turns out to have no store, so it defers.
 */
export const offerCanRaise = (s: BillingInput): boolean =>
  !billingUnavailable(s) && (s.initDone || s.productCount > 0);

/* The live answer, for the few non-React readers in src/lib that must not
 * import the IAP store (and expo-iap with it). src/store/iap.ts registers
 * itself at load; until then, and in tests, the answer is "available". */
let liveAnswer: () => boolean = () => false;
export function registerBillingUnavailable(fn: () => boolean): void { liveAnswer = fn; }
export const billingUnavailableNow = (): boolean => {
  try { return liveAnswer(); } catch { return false; }
};

/** Where a user who cannot buy in the store upgrades. */
export const PRO_WEB_URL = 'https://autonomic.care/pro/';
