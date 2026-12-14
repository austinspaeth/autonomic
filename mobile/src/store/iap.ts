/**
 * Store billing bridge (StoreKit 2 on iOS, Google Play Billing on Android) —
 * a tiny external store (mirrors src/store/store.ts) that tracks whether the
 * user holds a Pro subscription. React reads it through `useIap()`; the rest
 * of the app never touches expo-iap directly.
 *
 * Model: two auto-renewable plans (yearly / monthly) — one subscription group
 * on the App Store, two subscription products with matching IDs on Google
 * Play. Holding *either* is Pro. Freemium gating happens a layer up:
 * src/store/tier.ts folds `isPro` together with the local 14-day trial window
 * into a Tier, and locked surfaces raise the PaywallCard sheet on demand.
 *
 * Fails open: any store error leaves `isPro` at its last known value and
 * never throws into the UI, so a store hiccup can't brick the app. It also
 * never *grants* Pro on error — entitlement only flips true on a real
 * active-entitlement hit (or a fresh purchase).
 *
 * Billing lib: **expo-iap** (Play Billing 8 on Android, StoreKit 2 on iOS).
 * Native module — requires a dev/EAS build, not Expo Go, and a rebuild after
 * install (the runtime fingerprint changes; this can't ship as an OTA update).
 */
import { useMemo, useSyncExternalStore } from 'react';
import { AppState as RNAppState, Platform } from 'react-native';
import {
  initConnection, endConnection, fetchProducts, getAvailablePurchases,
  requestPurchase, finishTransaction, deepLinkToSubscriptions,
  purchaseUpdatedListener, purchaseErrorListener,
  type ProductSubscription, type SubscriptionOffer,
  type ExpoPurchaseError, type Purchase,
} from 'expo-iap';
import { isSideloadedAndroidBuild, isTestFlightBuild } from '../../modules/app-env';
import { appleNetworkFailure } from '../lib/appleNetwork';
import { blockedMessage, classifyPlayCode, inappVerdict } from '../lib/billingCodes';
import { logError } from '../lib/diagnostics/errorLog';
import { describeError } from '../lib/diagnostics/format';
import { billingUnavailable, offerCanRaise, registerBillingUnavailable, type BillingInput } from '../lib/billingUnavailable';
import type { PurchaseOutcome } from '../lib/ping';
import { purchaseEvidence, TAP_WINDOW_MS, type PurchaseEvidence } from '../lib/subscriberPing';

/** Product IDs — identical in App Store Connect and the Play Console; the
 *  price lists are below. On Google Play each is its own subscription product
 *  with one base plan. All of them are listed together in fetchProducts.
 *
 *  NEITHER STORE CARRIES A FREE-TRIAL INTRO OFFER TODAY. The only free access
 *  is the app's own local window (`TRIAL_DAYS`, src/lib/tier.ts), which needs
 *  no store involvement. `hasTrial()` is therefore false in production and the
 *  paywall says "Upgrade to Pro" — that is the expected state, not a fetch
 *  that came back thin. Nothing hardcodes a trial length: if an offer is ever
 *  configured, `trialDaysOf` reads its real length off the product and the
 *  copy follows on builds already shipped. */
/* ---------- the price lists ----------
 *
 * TWO GENERATIONS of products, and every one of them stays in PRO_SKUS for
 * good: a subscriber is GRANDFATHERED on whatever they bought, keeps renewing
 * at that price, and must still be recognised as Pro by every later build.
 * What changes on PRICING_2027_START_MS is only what the app SELLS, and
 * the new PRODUCTS are ANDROID ONLY.
 *
 *   2026 (legacy)                                2027 (Android, from Jan 1 2027)
 *   yearly          $49.99                       yearly2027       $59.99
 *   monthly          $7.99                       monthly2027       $9.99
 *   yearly.founder  $35.99  (the annual sale)    yearlypromo2027  $39.99
 *   yearly.promo    $24.99  -- unchanged, sold by promo codes + the cancel survey
 *
 * iOS NEVER SWITCHES PRODUCT. It goes on selling the 2026 ids, and their
 * prices rise to the 2027 figures on Jan 1 through a price change scheduled
 * in App Store Connect on the SAME products, so the store's own price is
 * what the paywall shows and only the offline fallback has to know the date
 * (`fallbackPrice`). On Android the 2026 ids stop being sold and their
 * subscribers stay grandfathered at the old price.
 *
 * Same ids on both stores. Each discounted year is a SEPARATE product, not a
 * discount on the regular year, and so RENEWS at its own price ("locked in",
 * not "off the first year"): Apple can only target a cut on an existing
 * product through server-signed offers, and this app has no signing endpoint.
 * On the App Store every product must sit in ONE subscription group, or a user
 * could hold two at once.
 *
 * Call sites never name a generation: they ask `yearlySku()`, `monthlySku()`
 * or `saleSku()`, which answer from the platform and the clock at the
 * moment of asking, so a
 * build shipped in December flips on its own at midnight and a session left
 * open across it does not go on selling a product that has been withdrawn.
 * Anything that READS an active subscription asks `isMonthlySku` rather than
 * comparing against one id. */
export const LEGACY_YEARLY_SKU = 'com.autonomic.journal.yearly';
export const LEGACY_MONTHLY_SKU = 'com.autonomic.journal.monthly';
/** The 2026 discounted year, once the "founding member" year. Grandfathered. */
export const LEGACY_SALE_YEARLY_SKU = 'com.autonomic.journal.yearly.founder';
/**
 * The $24.99 year. Not on the paywall and not on any card: its only doors are
 * a `promo` access code (AccessCode) and the cancel survey's "Too expensive"
 * answer. Unchanged by the 2027 prices.
 */
export const PROMO_YEARLY_SKU = 'com.autonomic.journal.yearly.promo';

export const YEARLY_2027_SKU = 'com.autonomic.journal.yearly2027';
export const MONTHLY_2027_SKU = 'com.autonomic.journal.monthly2027';
/**
 * The annual sale year. Sold by the three offer cards (the in-trial card, the
 * 50/90/365-day annual card and the holiday card), never by the paywall.
 */
export const SALE_YEARLY_2027_SKU = 'com.autonomic.journal.yearlypromo2027';

/** Midnight US Eastern, Jan 1 2027: when the 2027 prices start (new products
 *  on Android, a price change on the same products on iOS). Written with an
 *  explicit offset so it is one global instant. */
export const PRICING_2027_START_MS = Date.parse('2027-01-01T00:00:00-05:00');
const after2027 = (now = Date.now()) => now >= PRICING_2027_START_MS;
/** Does this install sell the 2027 PRODUCTS? Android from Jan 1 only. */
const on2027 = (now?: number) => Platform.OS === 'android' && after2027(now);

/** The regular yearly plan the app sells right now. */
export const yearlySku = (now?: number) => (on2027(now) ? YEARLY_2027_SKU : LEGACY_YEARLY_SKU);
/** The monthly plan the app sells right now. */
export const monthlySku = (now?: number) => (on2027(now) ? MONTHLY_2027_SKU : LEGACY_MONTHLY_SKU);
/** The annual sale year the offer cards sell right now. */
export const saleSku = (now?: number) => (on2027(now) ? SALE_YEARLY_2027_SKU : LEGACY_SALE_YEARLY_SKU);

/** Is this product billed monthly? Either generation. */
export const isMonthlySku = (sku?: string | null) => sku === LEGACY_MONTHLY_SKU || sku === MONTHLY_2027_SKU;

export const PRO_SKUS = [
  YEARLY_2027_SKU, MONTHLY_2027_SKU, SALE_YEARLY_2027_SKU,
  LEGACY_YEARLY_SKU, LEGACY_MONTHLY_SKU, PROMO_YEARLY_SKU, LEGACY_SALE_YEARLY_SKU,
];
const isProSku = (id?: string) => !!id && PRO_SKUS.includes(id);

/** Fallback prices shown before the store returns the localized ones. */
export const FALLBACK_PRICE: Record<string, string> = {
  [YEARLY_2027_SKU]: '$59.99', [MONTHLY_2027_SKU]: '$9.99', [SALE_YEARLY_2027_SKU]: '$39.99',
  [LEGACY_YEARLY_SKU]: '$49.99', [LEGACY_MONTHLY_SKU]: '$7.99', [PROMO_YEARLY_SKU]: '$24.99',
  [LEGACY_SALE_YEARLY_SKU]: '$35.99',
};

/** What each 2026 product costs on iOS from Jan 1 2027, where the price rose
 *  on the same product rather than moving to a new one. */
const IOS_2027_PRICE: Record<string, string> = {
  [LEGACY_YEARLY_SKU]: FALLBACK_PRICE[YEARLY_2027_SKU],
  [LEGACY_MONTHLY_SKU]: FALLBACK_PRICE[MONTHLY_2027_SKU],
  [LEGACY_SALE_YEARLY_SKU]: FALLBACK_PRICE[SALE_YEARLY_2027_SKU],
};

/** The fallback price of a product right now, on this platform. */
export const fallbackPrice = (sku: string, now?: number): string =>
  (Platform.OS === 'ios' && after2027(now) && IOS_2027_PRICE[sku]) || FALLBACK_PRICE[sku];

/** User-facing store name for UI copy. */
export const storeName = () => (Platform.OS === 'android' ? 'Google Play' : 'App Store');

/** Our own app id — Play's manage-subscriptions deep link needs it. */
const ANDROID_PACKAGE = 'com.autonomic.journal';

/* ---------- product display helpers (both platforms) ---------- */

/** Our normalized view of a store subscription. The app only needs the SKU, the
 *  recurring price to show, and whether it carries a free trial — so we keep
 *  consumers decoupled from expo-iap's product shape (which keys the SKU as
 *  `id`, not `productId`). */
export type IapProduct = {
  productId: string;
  displayPrice: string;   // localized recurring price
  trial: boolean;         // carries a free-trial intro offer for this user
  raw: ProductSubscription;
};

/**
 * A Play offer we can actually buy. expo-iap 6 (openiap 4) folded Play's
 * `subscriptionOfferDetailsAndroid` into the cross-platform
 * `subscriptionOffers` list, with the Play-only fields suffixed: the token is
 * `offerTokenAndroid` and the phases are `pricingPhasesAndroid`. Both are
 * nullable in that shape, so an entry without a token is not an offer to us —
 * Play Billing cannot start a subscription purchase without one.
 */
type AndroidOffer = SubscriptionOffer & { offerTokenAndroid: string };
const androidOffers = (p: ProductSubscription): AndroidOffer[] =>
  ((p.platform === 'android' ? p.subscriptionOffers : []) || [])
    .filter((o): o is AndroidOffer => !!o.offerTokenAndroid);
const phasesOf = (o: SubscriptionOffer | undefined) => o?.pricingPhasesAndroid?.pricingPhaseList || [];

/** Play Billing marks a free-trial pricing phase with a zero price. */
const offerHasTrial = (o: SubscriptionOffer) =>
  phasesOf(o).some((ph) => Number(ph.priceAmountMicros) === 0);

/** The offer to buy on Android: the free-trial offer when Play says this user
 *  is eligible (ineligible offers are filtered out of the product details),
 *  otherwise the base plan. */
const bestAndroidOffer = (p: ProductSubscription | undefined): AndroidOffer | undefined => {
  if (!p) return undefined;
  const offers = androidOffers(p);
  return offers.find(offerHasTrial) ?? offers[0];
};

/** Localized recurring price of a plan, from whichever store returned it. */
const recurringPrice = (p: ProductSubscription, sku: string): string => {
  if (p.platform === 'ios') return p.displayPrice || fallbackPrice(sku);
  const phases = phasesOf(bestAndroidOffer(p));
  const paid = phases.find((ph) => Number(ph.priceAmountMicros) > 0);
  return paid?.formattedPrice || p.displayPrice || fallbackPrice(sku);
};

/** Does this plan carry an introductory free trial for this user? */
const productHasTrial = (p: ProductSubscription): boolean => {
  if (p.platform === 'ios') return p.introductoryPricePaymentModeIOS === 'free-trial';
  return androidOffers(p).some(offerHasTrial);
};

const normalize = (p: ProductSubscription): IapProduct => ({
  productId: p.id,
  displayPrice: recurringPrice(p, p.id),
  trial: productHasTrial(p),
  raw: p,
});

/** Localized recurring price of a plan (used by the paywall). */
export const priceOf = (product: IapProduct | undefined, sku: string): string =>
  product?.displayPrice || fallbackPrice(sku);

/** Does this plan carry an introductory free trial for this user? */
export const hasTrial = (product: IapProduct | undefined): boolean => !!product?.trial;

/**
 * Length in days of the STORE's free-trial intro offer on a plan, or null.
 *
 * Read from the product rather than hardcoded, because it is not ours to state:
 * the app's own full-access window is TRIAL_DAYS (src/lib/tier.ts, local, no
 * store involved), while this one is whatever App Store Connect / the Play
 * Console says, and the two have been different numbers. The paywall used to
 * print "7-day free trial" beside a `hasTrial()` boolean, which quietly became
 * a false claim the moment either side moved. Null when the store didn't say,
 * and the caller then drops the number rather than inventing one.
 */
const PERIOD_DAYS: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };
export const trialDaysOf = (product: IapProduct | undefined): number | null => {
  const raw = product?.raw;
  if (!raw || !product?.trial) return null;
  if (raw.platform === 'ios') {
    const unit = PERIOD_DAYS[raw.introductoryPriceSubscriptionPeriodIOS || ''];
    const n = Number(raw.introductoryPriceNumberOfPeriodsIOS);
    return unit && Number.isFinite(n) && n > 0 ? unit * n : null;
  }
  // Play states the free phase as an ISO-8601 duration ("P1W", "P14D").
  const free = phasesOf(bestAndroidOffer(raw))
    .find((ph) => Number(ph.priceAmountMicros) === 0);
  const m = free?.billingPeriod?.match(/^P(?:(\d+)W)?(?:(\d+)D)?$/);
  if (!m) return null;
  const days = (Number(m[1] || 0) * 7) + Number(m[2] || 0);
  return days > 0 ? days : null;
};

/** Let a local dev build through the paywall so you're never locked out of your
 *  own app before the products exist in App Store Connect. */
const BYPASS_IN_DEV = true;

/** Let TestFlight builds through the paywall too, so beta testers can use the
 *  app before the App Store Connect subscription products exist. TestFlight and
 *  the App Store ship the *same* production binary, so we can't key this off a
 *  build flag — we detect the sandbox receipt at runtime (see modules/app-env).
 *  The real App Store build has a production receipt and stays gated. */
const BYPASS_IN_TESTFLIGHT = true;

/** Android twin of the TestFlight bypass: builds that Google Play did not
 *  install (adb / shared APKs — internal test builds) can't purchase through
 *  Play Billing at all, so gating them would hard-lock testers out. Play
 *  installs are unaffected — their installer is com.android.vending. */
const BYPASS_IN_SIDELOAD = true;

/** Whether this build should skip the paywall entirely (treated as Pro). */
const shouldBypassPaywall = () =>
  (BYPASS_IN_DEV && __DEV__) ||
  (BYPASS_IN_TESTFLIGHT && isTestFlightBuild()) ||
  (BYPASS_IN_SIDELOAD && isSideloadedAndroidBuild());

/** Is this build's Pro status granted by a bypass above rather than by the
 *  store? The cohort ping asks, because a dev/TestFlight/sideload build is
 *  `isPro` without anyone having paid, and counting those as conversions
 *  would make the number meaningless. */
export const paywallBypassed = () => shouldBypassPaywall();

/** TEMP (dev only): force the paywall to show with fallback prices and no
 *  store calls, so it can be previewed in a simulator without a native
 *  rebuild. Leave false in committed code. */
const PREVIEW_PAYWALL = false;

/** TEMP (dev only): force "billing unavailable" (no prices or discounts
 *  anywhere, upgrade goes to the web page), ignoring the dev bypass. Pair with
 *  FORCE_TIER = 'free' (src/store/tier.ts) to reach the locked surfaces.
 *  Leave false in committed code. */
const FORCE_BILLING_UNAVAILABLE = false;

/** The Play purchase token behind `activeSku`, kept beside it (never in the
 *  observable state, never sent anywhere) for a plan change. */
let activeToken: string | undefined;

type IapState = {
  ready: boolean;
  isPro: boolean;
  products: IapProduct[];   // yearly + monthly, in that order
  activeSku?: string;       // which plan is currently entitled (if any)
  /** Epoch ms of the last time the store actually ANSWERED the entitlement
   *  question. `ready` is also set when the connection failed, with `isPro`
   *  still at its default, so "ready and not Pro" can be a store that never
   *  answered; this cannot. The lapse ping reads it. */
  answeredAt?: number;
  /** The store says the entitlement it answered with is acknowledged (always
   *  true on iOS). The sale ping reads it: a purchase whose own acknowledgement
   *  call errored may have been acknowledged all the same. */
  activeAcked?: boolean;
  purchasing: boolean;
  /** Last purchase failure, in the user's words. Cleared when a purchase
   *  starts. Never set for a user cancellation — that isn't a failure. */
  error?: string;
  /** Set once this device has told us it can NEVER complete a purchase, in the
   *  user's words and naming the one thing they can do about it. Distinct from
   *  `error`, which is about an attempt: this is about the device, it is not
   *  cleared by trying again, and it is known BEFORE the tap. Every buy button
   *  reads it and offers the remedy in place of a button that cannot work. */
  blocked?: string;
  /** The launch's product attempts have all finished (or there were none to
   *  make). Until then "no products" is a cold start still retrying, not a
   *  store that cannot sell; `billingUnavailable` waits for it. */
  initDone?: boolean;
};
let state: IapState = { ready: false, isPro: false, products: [], purchasing: false };
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const set = (p: Partial<IapState>) => { state = { ...state, ...p }; emit(); };

let purchaseSub: { remove: () => void } | undefined;
let errorSub: { remove: () => void } | undefined;
let started = false;
/** True only after a successful `initConnection()`. Kept separate from
 *  `started` so a connection that failed at launch (Play services not ready on
 *  a cold boot, no network) can be retried when the user actually taps buy —
 *  otherwise the app spends the whole session with no products, and every tap
 *  on Upgrade is a silent no-op. */
let connected = false;

const storeUnavailable = () =>
  (Platform.OS !== 'ios' && Platform.OS !== 'android') || shouldBypassPaywall() || (__DEV__ && PREVIEW_PAYWALL);

/** Play's billing service is a BOUND SERVICE, and the binding does not survive
 *  the Play Store updating itself, the process being backgrounded for a while,
 *  or a transient failure at cold start. Once it drops, every call fails with
 *  "Billing client not ready" (`service-error` / `service-disconnected`) until
 *  something calls initConnection again — which nothing did. That is how a
 *  reachable, correctly-configured store still produced a paywall whose button
 *  did nothing for a whole session. Anything below that talks to the store goes
 *  through `withBilling`, which reconnects once and retries. */
const NOT_READY = new Set(['service-error', 'service-disconnected', 'connection-closed', 'not-prepared', 'init-connection']);

/** Play FLATTENS every `queryProductDetailsAsync` failure into one code.
 *  Whatever Billing answered — a dead binding, no network, an account that
 *  can't buy subscriptions — openiap-google rethrows it as `query-product`
 *  ("Failed to query product"), and the response code that actually says which
 *  rides alongside as `responseCode`. So a dropped binding reached `withBilling`
 *  wearing a code that isn't in NOT_READY, the reconnect never fired, and all
 *  three launch attempts failed identically against the same dead client.
 *
 *  WHICH codes those are is `classifyPlayCode` (src/lib/billingCodes.ts, pure
 *  + tested), because that mapping IS the diagnosis and it was short by two:
 *  SERVICE_TIMEOUT and NETWORK_ERROR fell through as terminal, so a phone with
 *  no signal spent all three launch attempts against a client it never
 *  reconnected. Note NETWORK_ERROR is 12, whose Play `debugMessage` reads "An
 *  internal error occurred." — the obvious guess from the text is wrong. */
const responseCodeOf = (e: unknown): number | undefined => {
  const c = (e as { responseCode?: unknown } | undefined)?.responseCode;
  return typeof c === 'number' ? c : undefined;
};

const isDisconnected = (e: unknown) =>
  NOT_READY.has(codeOf(e))
  || classifyPlayCode(responseCodeOf(e)) === 'transient'
  || /not ready|disconnect/i.test(String((e as Error)?.message ?? ''));

/** A terminal store refusal, arriving as `query-product` with a response code
 *  that says this device or account can never complete a purchase as things
 *  stand. TWO codes reach here, and they are different obstacles with
 *  different remedies (`blockedMessage` in src/lib/billingCodes.ts):
 *  FEATURE_NOT_SUPPORTED is a Play Store app too old to serve the
 *  ProductDetails API, BILLING_UNAVAILABLE is an account that cannot buy.
 *  Neither is reachable from our side: not a reconnect, not a console change,
 *  not a retry a minute later.
 *
 *  It has to be its own state rather than another `error` string because of
 *  what it does to the funnel. The paywall and both offer cards fall back to
 *  FALLBACK_PRICE, which is the REAL price list, so a device that can return
 *  no products still draws a complete, healthy-looking card with a live
 *  button; the tap fires the accepted-offer ping and then dies in
 *  `loadProducts` before `requestPurchase` is ever reached. That is an offer
 *  recorded as accepted that could not have converted. Knowing before the tap
 *  is what lets the button be replaced by the remedy instead of refused after
 *  it.
 *
 *  BILLING_UNAVAILABLE was missing here for the whole of 1.26–1.28, which is
 *  the largest live signature in the fault report: those users met a paywall
 *  at the correct prices whose button could not work, and were told nothing. */

/** Latch a terminal store refusal. Returns true if this error was one.
 *  Logged ONCE per session under its own tag: it repeats on every launch of an
 *  affected phone, and left under `iap.init` it would both flush the 40-entry
 *  support log and inflate the fault report's occurrence count off a handful of
 *  devices. */
function noteBlocked(e: unknown): boolean {
  const byCode = blockedMessage(responseCodeOf(e));
  // `iap-not-available` is `connect()`'s own refusal: purchases switched off
  // under Screen Time or by device management. Just as terminal until the user
  // changes a setting, and unlatched it was logged again by every retry and
  // every entitlement check (iap.init, iap.retryProducts, iap.entitlement) off
  // the same handful of phones. `retryBlockedStore` is the way back.
  const msg = byCode ?? (codeOf(e) === 'iap-not-available' ? purchaseMessage(e) : null);
  if (!msg) return false;
  if (!state.blocked) {
    logError('iap.storeIncapable', iapDetail(e));
    blockedFault = e;
    set({ blocked: msg, ready: true });
    // The one-time probe asks Play a question only a response code raises.
    if (byCode) void probeOneTime(e);
  }
  return true;
}

/* ---------- is this device subs-blocked, or store-blocked? ----------
 *
 * `iap.storeIncapable` counts phones that cannot buy a SUBSCRIPTION. It cannot
 * say whether a one-time product would have sold, and that is the whole
 * question behind "should we offer a year as a single purchase": the answer is
 * a population size, and nothing we log today carries it.
 *
 * So on the launch that latches `blocked`, ask. `inappVerdict` reads the answer
 * (src/lib/billingCodes.ts, pure + tested, and note that an EMPTY list is a
 * pass there — no one-time product exists in the console, so a healthy device
 * finds nothing and that is not a refusal).
 *
 * It reports on its OWN tag rather than as a field on the existing one, for two
 * reasons. The fault report ranks by breadth, so a device a one-time product
 * would recover becomes a row that can be read directly as a headcount in
 * install-days, instead of a substring inside the message of a bigger row. And
 * `iap.storeIncapable` still fires SYNCHRONOUSLY, exactly as before: folding
 * the probe into that message would have made the report wait on a store call,
 * and an app killed in between would have lost the signature altogether on
 * precisely the phones having the worst time.
 *
 * Runs at most once per session — the answer cannot change under us, and a
 * manual retry must not spend another round trip re-asking it.
 */
let probed = false;
const PROBE_TIMEOUT_MS = 6_000;

async function probeOneTime(blockedBy: unknown): Promise<void> {
  if (probed || Platform.OS !== 'android') return;
  probed = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Deliberately NOT through `withBilling`: the connection is demonstrably up
    // (Play just answered it with a response code), and a blocking code is
    // never transient, so a reconnect here would be churn on a device that has
    // already given its answer.
    const probe = fetchProducts({ skus: PRO_SKUS, type: 'in-app' })
      .then(() => inappVerdict({ threw: false }))
      .catch((err) => inappVerdict({ threw: true, code: responseCodeOf(err) }));
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), PROBE_TIMEOUT_MS);
    });
    const verdict = await Promise.race([probe, timeout]);
    if (verdict !== 'ok') return;
    // The finding: subscriptions are refused, one-time products are not.
    logError('iap.subsOnlyBlocked', iapDetail(blockedBy, 'in-app products served'));
  } catch { /* a probe must never break the paywall it is diagnosing */ } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Take the latch off and ask the store again.
 *
 * Google's own guidance for BILLING_UNAVAILABLE is that an automatic retry is
 * pointless but a MANUAL one is not, because the user can go and fix the thing
 * the code is complaining about: update the Play Store, sign in, switch to an
 * account that can buy. Every one of those is a trip out of the app and back.
 *
 * Until now there was no way back. `blocked` was latched at launch, nothing
 * ever cleared it, `ensureIapReady` returned early on it and `subscribe` refused
 * without touching the store, so a user who did exactly what the notice told
 * them to returned to the same dead card and could only fix it by force-killing
 * the app. The notice named a remedy the app then ignored.
 *
 * Resolves true when products came back, i.e. the card can show a real button.
 */
export async function retryBlockedStore(): Promise<boolean> {
  if (!state.blocked) return true;
  set({ blocked: undefined, error: undefined });
  blockedFault = undefined;
  // The latch is also what made the connection unreachable, so rebuild it:
  // whatever the user just changed (an updated Play Store, a different account)
  // happened underneath a binding established before it.
  connected = false;
  set({ products: [] });
  try {
    await reconnect();
    await loadProducts();
    await refreshEntitlement();
  } catch (e) {
    if (!noteBlocked(e)) {
      logError('iap.retryBlocked', iapDetail(e));
      set({ error: purchaseMessage(e) });
    }
  }
  return !state.blocked && state.products.length > 0;
}

/** The store's own answer at the moment we latched `blocked`, kept so a later
 *  tap can be settled with the code that ACTUALLY refused rather than a
 *  hardcoded one. The two blocking codes are different faults, and
 *  `/ping/ofl` groups by exactly these fields, so mislabelling one as the
 *  other would merge two unrelated problems into one row. */
let blockedFault: unknown;

/** What `describeError` cannot see, folded into the message so the fault report
 *  carries the diagnosis instead of the same opaque line every time. Play's
 *  `query-product` is the whole reason this exists: the code names the CALL that
 *  failed, never the reason, and the reason is a number in a sibling field. */
function iapDetail(e: unknown, note?: string): unknown {
  const d = e as { responseCode?: number; debugMessage?: string; isEmptyProductList?: boolean } | undefined;
  const net = networkFailureOf(e);
  const bits = [
    d?.responseCode != null ? `response ${d.responseCode}` : '',
    d?.isEmptyProductList ? 'no products returned' : '',
    // Before the message: Ping redacts the NSURL number, and the name survives.
    net ? net.name : '',
    d?.debugMessage ? String(d.debugMessage) : '',
    note || '',
  ].filter(Boolean);
  if (!bits.length) return e;
  return Object.assign(new Error(`${describeError(e)} [${bits.join('; ')}]`), { code: codeOf(e) });
}

/** Re-establish the billing connection for real.
 *
 *  Calling `initConnection()` again is NOT enough on Android: expo-iap's native
 *  module short-circuits it on a cached `connectionReady` flag (ExpoIapModule.kt)
 *  that a service disconnect never clears — only `endConnection()` (or the
 *  module being destroyed) does. So a plain retry resolves `true` against a dead
 *  binding and the next call fails "Billing client not ready" all over again,
 *  which is precisely why this never self-healed. Tear down, then connect. */
async function reconnect() {
  connected = false;
  try { await endConnection(); } catch { /* nothing to tear down */ }
  await connect();
}

/** Run a store call, re-establishing a dropped connection once and retrying.
 *
 *  The CONNECT itself gets the same one retry. It used to sit outside the
 *  `try`, so an `init-connection` failure ("Failed to initialize connection",
 *  Play's BillingClient never finishing setup) threw straight out on the first
 *  try. On the Failures tab that was `iap.init` on 10 Android install-days in a
 *  week, half of them on 1.40.0, with the same phones then failing
 *  `iap.retryProducts` and `iap.entitlement` 5 to 6 times each: phones that
 *  saw a paywall with fallback prices and a button that could not work. */
async function withBilling<T>(fn: () => Promise<T>): Promise<T> {
  try {
    await connect();
  } catch (e) {
    if (!isDisconnected(e)) throw e;
    await reconnect();
  }
  try {
    return await fn();
  } catch (e) {
    if (!isDisconnected(e)) throw e;
    await reconnect();
    return fn();
  }
}

/** Connect once, register the purchase listeners once. Throws on failure so
 *  callers can report it; leaves `connected` false so the next call retries. */
async function connect() {
  if (connected) return;
  // `initConnection` RESOLVES FALSE rather than throwing when the platform
  // refuses billing outright — on iOS that is `AppStore.canMakePayments`, i.e.
  // In-app Purchases switched off under Screen Time, or an MDM-managed device.
  // Trusting it to have thrown left `connected` true against a store that
  // rejects every call, so the refusal surfaced a layer later as an
  // unexplained `iap-not-available` out of fetchProducts.
  const ok = await initConnection();   // expo-iap is StoreKit 2 on iOS by default
  if (ok === false) {
    throw Object.assign(
      new Error(`${storeName()} purchases are unavailable on this device.`),
      { code: 'iap-not-available' },
    );
  }
  connected = true;
  if (!purchaseSub) {
    purchaseSub = purchaseUpdatedListener(async (purchase) => {
      // Fires on a new purchase, a trial start, and each renewal.
      // Android can deliver PENDING purchases (e.g. cash top-up pending);
      // don't grant Pro or acknowledge until it completes.
      if (purchase.purchaseState === 'pending') { settleAttempt('pending'); return; }
      // Decided BEFORE the acknowledgement, which is what flips Play's flag,
      // and put on record before anything else can see Pro (see
      // `noteNewPurchase`): an entitlement check landing during the await
      // below would otherwise find Pro with no purchase behind it.
      const evidence = evidenceOf(purchase);
      const txn = txnOf(purchase);
      const original = originalOf(purchase);
      if (evidence) noteNewPurchase({ sku: purchase.productId, acknowledged: false, evidence, txn, original });
      const acked = await acknowledge(purchase, 'iap.ack');
      if (evidence && acked) noteNewPurchase({ sku: purchase.productId, acknowledged: true, evidence, txn, original });
      activeToken = purchase.purchaseToken || undefined;
      set({ isPro: true, activeSku: purchase.productId, activeAcked: acked, purchasing: false, error: undefined });
      settleAttempt('purchased');
    });
  }
  if (!errorSub) {
    errorSub = purchaseErrorListener((e) => {
      // The store's own failure path (Play's dialog closing on an error, a
      // declined card). A cancel is not a failure and says nothing.
      if (isCancel(e)) { settleAttempt('cancelled', e); set({ purchasing: false }); return; }
      // openiap ALSO emits here when a plain product fetch fails (launch,
      // paywall open, every return to the foreground), not only when a
      // purchase does. With no purchase in flight that is not a purchase
      // error: the caller that fetched catches the same failure and logs it
      // under its own tag (iap.init / iap.retryProducts). Taking it here put a
      // phone with no signal on the Failures tab as `iap.purchaseError` on
      // every foreground, and set "This plan isn't available" on a paywall
      // nobody had tapped.
      if (!attempt && !state.purchasing && PRODUCT_FETCH_CODES.has(codeOf(e))) return;
      logError('iap.purchaseError', iapDetail(e));
      settleAttempt(outcomeOf(e), e);
      set({ purchasing: false, error: purchaseMessage(e) });
    });
  }
}

/** Fetch the subscription products, if we don't already hold them. Throws. */
async function loadProducts(): Promise<IapProduct[]> {
  if (state.products.length) return state.products;
  const fetched = (await withBilling(
    () => fetchProducts({ skus: PRO_SKUS, type: 'subs' }),
  )) as ProductSubscription[] | null;
  const products = (fetched || [])
    .map(normalize)
    // Keep a stable order: yearly first, then monthly.
    .sort((a, b) => PRO_SKUS.indexOf(a.productId) - PRO_SKUS.indexOf(b.productId));
  set({ products });
  return products;
}

/** Call once at app start. Dev/TestFlight builds resolve straight to Pro. */
export async function initIap() {
  if (started) return;
  started = true;
  if (__DEV__ && PREVIEW_PAYWALL) { set({ ready: true, isPro: false, products: [], initDone: true }); return; }
  if ((Platform.OS !== 'ios' && Platform.OS !== 'android') || shouldBypassPaywall()) {
    set({ ready: true, isPro: true, initDone: true });
    return;
  }
  // Play Billing is frequently not up yet at cold start ("Billing client not
  // ready"), so a single attempt at launch is a coin flip — and losing it used
  // to cost the whole session. Back off and try again; the user isn't waiting
  // on this (`ready` is set after the first attempt so the UI never blocks).
  for (let attempt = 0; attempt < INIT_ATTEMPTS; attempt += 1) {
    try {
      await loadProducts();
      await refreshEntitlement();
      break;
    } catch (e) {
      // A device that cannot serve ProductDetails will answer the next two
      // attempts identically, so stop rather than spend 6.5s of backoff proving
      // it. `noteBlocked` has already logged, under a tag that says which.
      if (noteBlocked(e)) break;
      // Not fatal: treated as not-Pro (the paywall shows, the app is not
      // bricked). Logged because "it says I'm not subscribed" arrives with no
      // other evidence. Only the last attempt is logged, so a cold-start
      // hiccup that heals on retry doesn't flush the 40-entry support log.
      if (attempt === INIT_ATTEMPTS - 1) logError('iap.init', iapDetail(e));
      else await delay(INIT_BACKOFF_MS[attempt]);
    } finally {
      set({ ready: true });
    }
  }
  set({ initDone: true });
  // The billing connection also dies while the app is backgrounded. Re-heal on
  // the way back in, rather than at the moment the user taps buy.
  try {
    RNAppState.addEventListener('change', (s) => {
      if (s !== 'active') return;
      void ensureIapReady();
      void refreshEntitlement();
    });
  } catch { /* no AppState here (jest / bare node) */ }
}

const INIT_ATTEMPTS = 3;
const INIT_BACKOFF_MS = [1_500, 5_000];
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Re-attempt the store connection + product fetch. Called when the paywall
 *  opens, so a card raised after a failed launch still has real prices and a
 *  working button. Silent: the card shows fallback prices either way. */
export async function ensureIapReady() {
  if (storeUnavailable() || state.products.length || state.blocked) return;
  try {
    await loadProducts();
  } catch (e) {
    if (noteBlocked(e)) return;
    logError('iap.retryProducts', iapDetail(e));
    // The store still could not be reached after a torn-down reconnect, so a
    // tap on the button would fail the same way. Say so on the card now,
    // naming what the user can do, rather than after the tap. Only for a
    // connection that will not come up: other failures keep the card silent,
    // as before. Cleared when the paywall reopens or a purchase starts.
    if (isDisconnected(e)) set({ error: purchaseMessage(e) });
  }
}

/** Active entitlements only — StoreKit 2 currentEntitlements on iOS, the
 *  owned-purchase query on Android — so presence of either SKU (not pending)
 *  == an active entitlement (paid or in the free-trial window). */
export async function refreshEntitlement(): Promise<boolean> {
  if (__DEV__ && PREVIEW_PAYWALL) return false;   // preview: never call the store
  if ((Platform.OS !== 'ios' && Platform.OS !== 'android') || shouldBypassPaywall()) return state.isPro;
  try {
    const active = await withBilling(() => getAvailablePurchases(
      Platform.OS === 'ios' ? { onlyIncludeActiveItemsIOS: true } : undefined,
    ));
    const hit = (active || []).find((p) => isProSku(p.productId) && p.purchaseState !== 'pending');
    // Play refunds a purchase left unacknowledged for three days, and the
    // listener's own acknowledgement can fail (or never run: the app killed
    // the moment the sheet closed, or a payment that cleared long after it
    // did). Every entitlement check retries it, and an unacknowledged purchase
    // is by definition one no install has processed, so it is also reported as
    // the new purchase it is — on record BEFORE `isPro` is set, for the reason
    // `noteNewPurchase` gives.
    const unacked = Platform.OS === 'android' && !!hit
      && (hit as { isAcknowledgedAndroid?: boolean | null }).isAcknowledgedAndroid === false;
    const evidence = unacked && hit ? evidenceOf(hit) : null;
    const txn = hit ? txnOf(hit) : undefined;
    if (hit && evidence) noteNewPurchase({ sku: hit.productId, acknowledged: false, evidence, txn });
    const storeAcked = !!hit && (Platform.OS !== 'android' || !unacked || (!!txn && ackedThisSession.has(txn)));
    activeToken = hit?.purchaseToken || undefined;
    set({ isPro: !!hit, activeSku: hit?.productId, activeAcked: storeAcked, answeredAt: Date.now() });
    if (hit && unacked) {
      const acked = await acknowledge(hit, 'iap.ackRetry');
      if (acked) {
        if (evidence) noteNewPurchase({ sku: hit.productId, acknowledged: true, evidence, txn });
        set({ activeAcked: true });
      }
    }
  } catch (e) {
    // Keep the last known entitlement.
    if (!noteBlocked(e)) logError('iap.entitlement', iapDetail(e));
  }
  return state.isPro;
}

/* ---------- failure reporting ----------
 * A purchase that fails silently is indistinguishable from a dead button, and
 * that is exactly how this reached a user's phone: `subscribe()` swallowed
 * every error, so an empty product list (a store connection that never came
 * up, a plan not live in the console) made "Upgrade to Pro" do nothing at all,
 * with nothing in the support dump either. Every failure below now lands in
 * `state.error` AND in the error log. */

const codeOf = (e: unknown): string =>
  String((e as ExpoPurchaseError | undefined)?.code ?? '');

/** Codes openiap uses when fetching products, rather than buying one. */
const PRODUCT_FETCH_CODES = new Set(['query-product', 'empty-sku-list', 'not-prepared']);

/** An App Store call that never reached Apple: no signal, a timeout, cellular
 *  data off for the app. iOS only in practice; the text test is harmless on
 *  Android, whose network failures arrive as response code 12 instead. */
const networkFailureOf = (e: unknown) => {
  const d = e as { message?: unknown; debugMessage?: unknown } | undefined;
  return appleNetworkFailure(`${String(d?.message ?? '')} ${String(d?.debugMessage ?? '')}`);
};

/** Backing out of the store's own sheet. Not a failure, and says nothing. */
const isCancel = (e: unknown) => {
  const c = codeOf(e).toLowerCase();
  return c.includes('cancel') || /cancell?ed/i.test(String((e as Error)?.message ?? ''));
};

/** What to tell the user. Deliberately plain, and always ending somewhere they
 *  can act — the store's name, or "try again". */
function purchaseMessage(e: unknown): string {
  const store = storeName();
  // Read BEFORE the code switch. Play flattens this into `query-product`,
  // which is bucketed below with the genuinely transient "not live yet" cases
  // and answered "try again shortly" — the one thing that is definitely false
  // here, since no amount of retrying updates the Play Store app.
  const terminal = blockedMessage(responseCodeOf(e));
  if (terminal) return terminal;
  // Also read before the switch: StoreKit 2 reports a product query that
  // never reached Apple as `query-product`, which the switch would answer
  // "This plan isn't available on your App Store account yet".
  if (networkFailureOf(e)) return `Couldn’t reach ${store}. Check your connection and try again.`;
  switch (codeOf(e)) {
    case 'network-error':
    case 'service-timeout':
      return `Couldn’t reach ${store}. Check your connection and try again.`;
    case 'iap-not-available':
      // NOT a hiccup and not worth a "try again": the device has been told not
      // to allow purchases, and no amount of retrying changes that. iOS can
      // name the exact switch, so it does.
      return Platform.OS === 'ios'
        ? 'In-app purchases are turned off on this device. Turn them on in Settings, under Screen Time, in Content & Privacy Restrictions.'
        : `${store} won’t allow purchases on this device. Check that purchases aren’t restricted for this account, then try again.`;
    case 'billing-unavailable':
    case 'service-disconnected':
    case 'service-error':
    case 'init-connection':
      return `${store} isn’t available on this device right now. Make sure you’re signed in to ${store}, then try again.`;
    case 'item-unavailable':
    case 'sku-not-found':
    case 'query-product':
      return `This plan isn’t available on your ${store} account yet. Try again shortly.`;
    case 'already-owned':
    case 'duplicate-purchase':
      return 'You already have a subscription. Tap Restore purchase.';
    case 'deferred-payment':
    case 'pending':
      return `${store} is still processing this purchase. Pro unlocks as soon as it clears.`;
    case 'developer-error':
      return `${store} rejected the request for this plan. Please contact support.`;
    default: {
      const m = String((e as Error)?.message ?? '').trim();
      return m ? `Purchase couldn’t start: ${m}` : 'Purchase couldn’t start. Please try again.';
    }
  }
}

/** Clear a stale failure (e.g. when the paywall re-opens). */
export const clearIapError = () => { if (state.error) set({ error: undefined }); };

/* ---------- purchase outcomes ----------
 * Which way a purchase attempt ended, told to whoever asked
 * (`onPurchaseOutcome`). The cohort ping is the one listener, and it reports
 * only attempts an OFFER card started: `oac` counts the tap and `sub` the
 * entitlement, and the gap between them (a cancelled sheet, a declined payment,
 * a store that never answered) otherwise has no shape at all.
 *
 * One attempt at a time, settled ONCE. The same failure can arrive twice (the
 * error listener AND `requestPurchase` rejecting) and whichever lands first owns
 * it. A listener rather than an import, because ./ping already imports this. */

/** Where a purchase was started from.
 *
 *  'paywall' is the ordinary one and was missing here for a long time, which
 *  meant `reportOfferOutcome` dropped every attempt made from the app's MAIN
 *  purchase door: it reports only attempts carrying an origin. So the one path
 *  most purchases take was the one path with no failure reporting at all. */
export type PurchaseOrigin = 'annual' | 'founder' | 'holiday' | 'paywall';
export type PurchaseOutcomeEvent = {
  sku: string; origin?: PurchaseOrigin; outcome: PurchaseOutcome; error?: unknown;
  /** When the buy tap behind this attempt was made. A `timeout` is held from
   *  here until the tap window ends (lib/offerHold.ts), since a purchase of
   *  the same SKU inside it means the attempt did not fall through. */
  tappedAt?: number;
};

let attempt: { sku: string; origin?: PurchaseOrigin; tappedAt: number } | undefined;

/**
 * The last buy tap, kept PAST its attempt's settlement: an attempt the
 * watchdog timed out, or one Play delivered minutes later, still ends in a
 * purchase somebody just made. A tap followed by the store confirming that SKU
 * inside the window is what makes a sale VERIFIED (see `purchaseEvidence`).
 * Memory only: a relaunch forgets it, which is the conservative direction.
 */
let lastTap: { sku: string; at: number; origin?: PurchaseOrigin } | undefined;
const recentTap = () => (lastTap && Date.now() - lastTap.at < TAP_WINDOW_MS ? lastTap : undefined);
/** Did this session tap buy inside the tap window? The restore ping waits. */
export const hasRecentTap = () => !!recentTap();
/** Where the buy tap behind a purchase of `sku` was made, when this session
 *  made one inside the tap window. The same tap that makes a sale VERIFIED is
 *  the only thing that can say which door it came through. */
export const tapOriginFor = (sku: string): PurchaseOrigin | undefined => {
  const t = recentTap();
  return t && t.sku === sku ? t.origin : undefined;
};

/* ---------- new purchases ----------
 * A purchase THIS install made, told to whoever asked. The cohort ping is the
 * one listener: it reports `sub` for these and `rst` for an entitlement with no
 * purchase behind it, which is how a reinstall stopped counting as a sale.
 *
 * It MUST be told before `isPro` flips. `set()` notifies synchronously, and a
 * listener that sees Pro with no purchase on record — the launch having long
 * since answered "not subscribed" — reads it as a subscription that already
 * existed and sends `rst`. That is how every purchase made more than fifteen
 * seconds into a session was counted as a restore AND, one foreground later,
 * as a sale. */
export type NewPurchaseEvent = {
  sku: string; acknowledged: boolean; evidence: PurchaseEvidence; txn?: string;
  /** StoreKit's original transaction id (iOS only): one per subscription. */
  original?: string;
};
const newPurchaseListeners = new Set<(e: NewPurchaseEvent) => void>();
export function onNewPurchase(cb: (e: NewPurchaseEvent) => void): () => void {
  newPurchaseListeners.add(cb);
  return () => newPurchaseListeners.delete(cb);
}
function noteNewPurchase(e: NewPurchaseEvent) {
  newPurchaseListeners.forEach((l) => {
    try { l(e); } catch { /* a reporter must never break a purchase */ }
  });
}

/** The store's id for one purchase: Play's token (stable across renewals, new
 *  on a resubscription), StoreKit's transaction id. Local only. */
const txnOf = (p: Purchase): string | undefined => (Platform.OS === 'android'
  ? p.purchaseToken || undefined
  : (p.transactionId ?? p.id) || undefined);

/** The subscription's original transaction id. iOS only: Play's token is
 *  already one per subscription. */
const originalOf = (p: Purchase): string | undefined => {
  if (Platform.OS === 'android') return undefined;
  const o = (p as { originalTransactionIdentifierIOS?: string | null }).originalTransactionIdentifierIOS;
  return o ? String(o) : undefined;
};

/** How this purchase is known to be new, or null if it is not. */
function evidenceOf(p: Purchase): PurchaseEvidence | null {
  const tap = recentTap();
  return purchaseEvidence({
    platform: Platform.OS,
    tappedSku: tap?.sku,
    tappedAt: tap?.at,
    productId: p.productId,
    transactionDate: p.transactionDate,
    isAcknowledgedAndroid: (p as { isAcknowledgedAndroid?: boolean | null }).isAcknowledgedAndroid,
    transactionId: p.transactionId ?? p.id,
    originalTransactionId: (p as { originalTransactionIdentifierIOS?: string | null }).originalTransactionIdentifierIOS,
  });
}

/**
 * Finish a transaction; resolves whether the purchase now stands acknowledged.
 *
 * Android is the platform where this MATTERS: Play refunds an unacknowledged
 * purchase after three days, so a failure here is a sale that will undo itself
 * and is logged. An already-acknowledged purchase is not asked again. On iOS a
 * failure still counts as done (nothing refunds it), but StoreKit replays the
 * transaction on every launch until it is finished, so it is logged as
 * `<tag>.ios`, once per transaction per session.
 */
const ackedThisSession = new Set<string>();
async function acknowledge(purchase: Purchase, tag: string): Promise<boolean> {
  const android = Platform.OS === 'android';
  if (android && (purchase as { isAcknowledgedAndroid?: boolean | null }).isAcknowledgedAndroid === true) return true;
  // The listener and an entitlement check can hold the same purchase at once,
  // and the second must not ask Play again (or log its refusal as a fault).
  const token = purchase.purchaseToken || undefined;
  if (android && token && ackedThisSession.has(token)) return true;
  try {
    await withBilling(() => finishTransaction({ purchase, isConsumable: false }));
    if (token) ackedThisSession.add(token);
    return true;
  } catch (e) {
    if (!android) {
      // Still counted as done: nothing on iOS refunds an unfinished
      // transaction. But it is REPLAYED to the listener on every launch,
      // background launches included, and one subscriber's first-year
      // transaction arrived a dozen times a day while this catch said nothing.
      // OpenIAP treats finishing an already-finished transaction as success,
      // so what lands here is a real refusal (a payload it could not decode,
      // an id it could not parse). Logged once per transaction per session.
      const id = purchase.transactionId ?? purchase.id;
      if (id && !finishFailedThisSession.has(id)) {
        finishFailedThisSession.add(id);
        logError(`${tag}.ios`, iapDetail(e));
      }
      return true;
    }
    logError(tag, iapDetail(e));
    return false;
  }
}
const finishFailedThisSession = new Set<string>();
const outcomeListeners = new Set<(o: PurchaseOutcomeEvent) => void>();

export function onPurchaseOutcome(cb: (o: PurchaseOutcomeEvent) => void): () => void {
  outcomeListeners.add(cb);
  return () => outcomeListeners.delete(cb);
}

function settleAttempt(outcome: PurchaseOutcome, error?: unknown) {
  const a = attempt;
  if (!a) return;
  attempt = undefined;
  outcomeListeners.forEach((l) => {
    try { l({ ...a, outcome, error }); } catch { /* a reporter must never break a purchase */ }
  });
}

/** Ask to Buy and a Play cash payment arrive as ERRORS with these codes. Neither
 *  is a refusal: the store took the order, has not charged it, and may yet. */
const PENDING_CODES = new Set(['deferred-payment', 'pending']);
const outcomeOf = (e: unknown): PurchaseOutcome => (PENDING_CODES.has(codeOf(e)) ? 'pending' : 'failed');

/** Start the subscribe/free-trial flow for a specific plan. Success arrives via
 *  the listener. Defaults to yearly. Resolves true when the store flow was
 *  handed off; false when it couldn't start (and `state.error` says why). */
export async function subscribe(sku: string = yearlySku(), origin?: PurchaseOrigin): Promise<boolean> {
  if (state.purchasing) return false;
  const tappedAt = Date.now();
  attempt = { sku, origin, tappedAt };
  lastTap = { sku, at: tappedAt, origin };
  // Already known impossible on this device. Say so without touching the store,
  // so the answer is the remedy rather than another failed round trip.
  if (state.blocked) {
    settleAttempt('unstarted', blockedFault ?? { code: 'store-blocked', message: state.blocked });
    set({ error: state.blocked });
    return false;
  }
  set({ purchasing: true, error: undefined });
  // Whether the store was actually asked. A failure before it is ours (no
  // products, no offer token); a failure after it is the store's answer.
  let reached = false;
  try {
    if (storeUnavailable()) throw new Error(`${storeName()} purchases aren’t available in this build.`);
    // Retry the connection/fetch here rather than trusting launch: on Android
    // the Play Billing connection often isn't up yet at cold start. A plan the
    // launch fetch missed is also re-fetched here, so a session that started
    // with no products can still buy.
    let products = await loadProducts();
    // Play offer tokens belong to the ProductDetails they came from, and the
    // ones we cached are stale after a reconnect (or simply old, in a session
    // left open for days). If the plan is missing a usable offer, re-query
    // before deciding it can't be bought.
    if (Platform.OS === 'android' && !bestAndroidOffer(products.find((s) => s.productId === sku)?.raw)) {
      set({ products: [] });
      products = await loadProducts();
    }
    if (Platform.OS === 'android') {
      // Play Billing needs the chosen offer's token alongside the sku.
      const product = products.find((s) => s.productId === sku)?.raw;
      const offer = bestAndroidOffer(product);
      if (!offer) {
        throw Object.assign(
          new Error(product ? `No purchasable offer on ${sku}` : `${sku} not returned by Google Play`),
          { code: product ? 'sku-offer-mismatch' : 'sku-not-found' },
        );
      }
      reached = true;
      // Buying a DIFFERENT product while one is active is a plan change on
      // Play only if it says so: without the old purchase token and a
      // replacement, Play sells a second subscription billed beside the first.
      // `deferred` starts the new plan at the next renewal, which is the fair
      // shape for the one path that does this (the cancel survey's cheaper
      // year). iOS needs nothing: plans in one subscription group replace each
      // other, and the store decides when.
      const replacing = state.isPro && state.activeSku && state.activeSku !== sku && activeToken
        ? { purchaseToken: activeToken, subscriptionProductReplacementParams: { oldProductId: state.activeSku, replacementMode: 'deferred' as const } }
        : {};
      await withBilling(() => requestPurchase({
        type: 'subs',
        request: { google: { skus: [sku], subscriptionOffers: [{ sku, offerToken: offer.offerTokenAndroid }], ...replacing } },
      }));
    } else {
      reached = true;
      await withBilling(() => requestPurchase({ type: 'subs', request: { apple: { sku } } }));
    }
    // The store sheet is up. purchasing clears on the purchase or error
    // listener; the watchdog below covers a flow that ends with neither
    // (backing out of Play's sheet doesn't always emit an error), which would
    // otherwise leave the button stuck on "Starting…" for the whole session.
    armPurchaseWatchdog();
    return true;
  } catch (e) {
    if (isCancel(e)) { settleAttempt('cancelled', e); set({ purchasing: false }); return false; }
    if (!noteBlocked(e)) logError('iap.purchase', iapDetail(e));
    settleAttempt(reached ? outcomeOf(e) : 'unstarted', e);
    set({ purchasing: false, error: purchaseMessage(e) });
    return false;
  }
}

let watchdog: ReturnType<typeof setTimeout> | undefined;
function armPurchaseWatchdog() {
  if (watchdog) clearTimeout(watchdog);
  watchdog = setTimeout(() => {
    watchdog = undefined;
    // Neither listener answered. A no-op when one already did.
    settleAttempt('timeout');
    if (state.purchasing) set({ purchasing: false });
  }, 120_000);
}

/** Apple requires a visible "Restore purchases" control (harmless on Play).
 *  Reports its own outcome: a restore that finds nothing has to SAY so, or it
 *  is another button that looks broken. */
export async function restore(): Promise<boolean> {
  set({ error: undefined });
  const pro = await refreshEntitlement();
  if (!pro) set({ error: `No active subscription found on this ${storeName()} account.` });
  return pro;
}

/** Deep-link to the store's Manage-Subscriptions screen (cancel / change plan). */
export async function manageSubscription() {
  try {
    await deepLinkToSubscriptions({ skuAndroid: state.activeSku ?? yearlySku(), packageNameAndroid: ANDROID_PACKAGE });
  } catch { /* best effort */ }
}

export function useIap(): IapState {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => state,
    () => state,
  );
}

/**
 * Can this install NOT buy through the store right now? Then no price or
 * discount may be shown anywhere and upgrading opens PRO_WEB_URL
 * (src/lib/billingUnavailable.ts holds the rule). Reactive: products loading
 * later flips it back.
 */
const billingInput = (s: IapState): BillingInput => ({
  ready: s.ready,
  isPro: s.isPro,
  bypassed: shouldBypassPaywall(),
  blocked: s.blocked,
  productCount: s.products.length,
  initDone: !!s.initDone,
});

export const isBillingUnavailable = (s: IapState = state): boolean =>
  (__DEV__ && FORCE_BILLING_UNAVAILABLE) || billingUnavailable(billingInput(s));

// holidayOwnsSlot (src/lib/upsell/holidayMemory) asks this without importing
// the store: a hidden holiday card must not hold the slot it cannot use.
registerBillingUnavailable(() => isBillingUnavailable(state));

/** May an offer card be RAISED now (src/lib/billingUnavailable.ts)? A card
 *  that may not is DEFERRED: no memory stamped, no shared clock taken. */
export const canRaiseOffer = (s: IapState = state): boolean =>
  !(__DEV__ && FORCE_BILLING_UNAVAILABLE) && offerCanRaise(billingInput(s));

const useIapSelect = (pick: (s: IapState) => boolean): boolean => useSyncExternalStore(
  (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
  () => pick(state),
  () => pick(state),
);

export const useBillingUnavailable = (): boolean => useIapSelect(isBillingUnavailable);
export const useCanRaiseOffer = (): boolean => useIapSelect(canRaiseOffer);

/**
 * Prices the STORE has confirmed, in the order asked, or null unless every one
 * of them came back from the store (and billing is available). Nothing that
 * shows a price may paint `fallbackPrice` on its own: on a phone that turns
 * out to have no store, a fallback is a price nobody can buy at, so a price
 * line waits for the products (and an offer card waits to render at all).
 */
export const confirmedPrices = (s: IapState, skus: string[]): string[] | null => {
  if (isBillingUnavailable(s)) return null;
  const out: string[] = [];
  for (const sku of skus) {
    const prod = s.products.find((x) => x.productId === sku);
    if (!prod?.displayPrice) return null;
    out.push(prod.displayPrice);
  }
  return out;
};

/** `confirmedPrices` as a hook. The key keeps the snapshot stable. */
export function useConfirmedPrices(skus: string[]): string[] | null {
  const key = useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => confirmedPrices(state, skus)?.join('\u0000') ?? '',
    () => confirmedPrices(state, skus)?.join('\u0000') ?? '',
  );
  return useMemo(() => (key ? key.split('\u0000') : null), [key]);
}

/** Non-React access for the watch entitlement relay (src/lib/watch). */
export const getIapState = (): IapState => state;
export function subscribeIap(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
