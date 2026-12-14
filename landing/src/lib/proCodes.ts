/**
 * One-time Pro codes, sold at /pro/ through Stripe Checkout for people who
 * cannot subscribe in the App Store or Google Play. Nothing renews.
 *
 * The plan ids, prices and day counts are the server's (sls/lambdas/pay/main.js
 * charges 1000 / 2500 / 6000 cents and stamps 30 / 90 / 365 days): change them
 * there first, then here. landing/tests/pro-codes.test.mjs pins this list.
 *
 * Imported by the two pages at build time only: the pages ship no framework
 * runtime (csr = false), so their inline scripts carry their own copy of what
 * they need, interpolated from here.
 */
export type ProPlanId = 'm1' | 'm3' | 'y1';

export const PRO_PLANS: { id: ProPlanId; label: string; price: number; days: number }[] = [
  { id: 'm1', label: '1 month', price: 10, days: 30 },
  { id: 'm3', label: '3 months', price: 25, days: 90 },
  { id: 'y1', label: '1 year', price: 60, days: 365 }
];

/** The plan picked when the page opens. */
export const PRO_DEFAULT_PLAN: ProPlanId = 'y1';

/** How many times one code can be redeemed (reinstalls, a new phone), checked by the server. */
export const PRO_CODE_MAX_USES = 5;

/** The checkout API. On localhost a `?api=` query overrides it, for testing. */
export const PRO_API = 'https://api.autonomic.care';

export const PRO_HELP_EMAIL = 'austin@autonomic.care';

/** `$60`: whole dollars, as the design and the Stripe line item read. */
export const proPrice = (n: number): string => `$${n}`;
