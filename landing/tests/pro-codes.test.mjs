/* The /pro/ code plans and the site's subscription prices.
 *
 * The one-time code plans are charged by the server (sls/lambdas/pay/main.js:
 * 1000 / 2500 / 6000 cents) and stated on /pro/ from $lib/proCodes. A plan
 * added or repriced on one side only would sell something at a price the page
 * does not say, so the list is pinned here: exactly three, in this order.
 *
 * site.ts `pricing` is the 2027 store price list (mobile/src/store/iap.ts);
 * every price on the site is derived from it.
 *
 * Node 24 strips the TypeScript types, so both modules are imported as is.
 */
import fs from 'node:fs';
import assert from 'node:assert/strict';

const { PRO_PLANS, PRO_DEFAULT_PLAN, PRO_API } = await import('../src/lib/proCodes.ts');
const { pricing, yearlySavePct } = await import('../src/lib/site.ts');

assert.deepEqual(
  PRO_PLANS.map((p) => [p.id, p.label, p.price, p.days]),
  [
    ['m1', '1 month', 10, 30],
    ['m3', '3 months', 25, 90],
    ['y1', '1 year', 60, 365]
  ],
  'the /pro/ plans are 1 month $10, 3 months $25, 1 year $60'
);
assert.equal(PRO_DEFAULT_PLAN, 'y1', '1 year is preselected');
assert.equal(PRO_API, 'https://api.autonomic.care');

const page = fs.readFileSync(new URL('../src/routes/(site)/pro/+page.svelte', import.meta.url), 'utf8');
assert.match(page, /from '\$lib\/proCodes'/, 'the /pro/ page renders its plans from $lib/proCodes');
assert.match(page, /\{#each PRO_PLANS as p\}/, 'the picker is built from PRO_PLANS, not typed out');
const typed = page.match(/\$\d+(\.\d+)?/g) || [];
assert.deepEqual(typed, [], `the /pro/ page types no price of its own: ${typed.join(', ')}`);
assert.match(page, /\/pay\/checkout/, 'the page posts to /pay/checkout');
assert.doesNotMatch(page, /one phone/i, 'a code is not limited to one phone');

const code = fs.readFileSync(new URL('../src/routes/(site)/pro/code/+page.svelte', import.meta.url), 'utf8');
assert.match(code, /noindex/, '/pro/code/ is noindex');
assert.match(code, /\/pay\/code\?session_id=/, '/pro/code/ polls /pay/code');

assert.equal(pricing.monthly, 9.99, 'Pro is $9.99 a month');
assert.equal(pricing.yearly, 59.99, 'Pro is $59.99 a year');
assert.equal(yearlySavePct, 50, 'yearly saves 50% against twelve months');

console.log('pro-codes: ok');
