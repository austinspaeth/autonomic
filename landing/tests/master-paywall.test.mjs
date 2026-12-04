/* The paywall, tier and build cards of the App usage view, rendered against a
   fixture whose answers are worked out by hand below.

   Separate from master-ping.test.mjs on purpose: that file pins the counters
   that existed before these fields did, and the thing most worth protecting
   here is that ADDING them changed none of its numbers. This file pins what
   the new cards claim, and — the part that actually bites — what they refuse
   to claim on days and builds that could not answer.

   The fixture is relative to today, since the view anchors its range to the
   newest ping day:

     A  born T-4, 10 installs
     B  born T-3, 4 installs

   The paywall counter starts at T-2, two days after the opens do, so T-4 and
   T-3 are days the app was demonstrably open and this counter was not running.
   They must read as a gap, never as "nobody met a wall".                     */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';

const PAGE = new URL('../build/master/index.html', import.meta.url).pathname;
if (!fs.existsSync(PAGE)) {
  console.error(`No built page at ${PAGE} — run \`npm run build\` first.`);
  process.exit(1);
}

const results = [];
const check = (name, ok, detail) => results.push({ name, ok, detail });

const pad = (n) => (n < 10 ? '0' + n : '' + n);
const iso = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const T = (back) => { const d = new Date(); d.setDate(d.getDate() - back); return iso(d); };

/* Opens carry a tier from the start: 35 install-days over the window, of which
   6 are Pro. Two of the T-4 pings come from a build too old to say, and THOSE
   must stay out of the denominator — the Pro share is 6 of 33 (18.2%), not 6 of
   35, or retiring an old build would look like people converting. */
const OPEN = {
  [T(4)]: { [T(4)]: { F: 8, '?': 2 } },
  [T(3)]: { [T(4)]: { F: 4, P: 1 }, [T(3)]: { F: 4 } },
  [T(2)]: { [T(4)]: { F: 3, P: 2 }, [T(3)]: { F: 2 } },
  [T(1)]: { [T(4)]: { F: 2, P: 2 }, [T(3)]: { F: 1 } },
  [T(0)]: { [T(4)]: { F: 2, P: 1 }, [T(3)]: { F: 1 } },
};

/* Paywalls, from T-2 only. Progress ranges lead the walls (5), Insights next
   (3), the AI reports one each — and 4 taps on the Settings Upgrade button,
   which is NOT a wall and must be kept out of the ranking. If it were counted,
   Settings would tie Insights and the card would name the wrong front door. */
const PAY = {
  [T(2)]: { [T(4)]: { R: 2, I: 1, S: 2 } },
  [T(1)]: { [T(4)]: { R: 2, I: 1, O: 1 }, [T(3)]: { S: 1 } },
  [T(0)]: { [T(4)]: { R: 1, I: 1, M: 1, S: 1 } },
};

/* Builds — one map per day, summing to that day's opens, which is the property
   that makes an adoption share meaningful at all. 1.26.0 is the new release and
   reaches 15 of the 35 pings (42.9%); 2 are from builds too old to name
   themselves (5.71%), which the card must show rather than divide away. */
const BUILDS = {
  [T(4)]: { 'I-F-1.25.1': 8, 'I-?-?': 2 },
  [T(3)]: { 'I-F-1.25.1': 6, 'I-P-1.26.0': 1, 'A-F-1.26.0': 2 },
  [T(2)]: { 'I-F-1.25.1': 3, 'I-P-1.26.0': 2, 'A-F-1.26.0': 2 },
  [T(1)]: { 'I-F-1.25.1': 1, 'I-P-1.26.0': 2, 'A-F-1.26.0': 2 },
  [T(0)]: { 'I-P-1.26.0': 1, 'A-F-1.26.0': 3 },
};

/* One row per (cohort, tier), the way the endpoint decodes them. Platform is
   split iOS-odd-half so the platform arithmetic is exercised too. */
const split = (n) => [['I', Math.ceil(n / 2)], ['A', n - Math.ceil(n / 2)]].filter((p) => p[1] > 0);

const shapeTiered = (map, slotKey) => Object.keys(map).sort().map((day) => ({
  day,
  total: Object.values(map[day]).reduce(
    (a, m) => a + Object.values(m).reduce((x, y) => x + y, 0), 0),
  cohorts: Object.keys(map[day]).sort().reduce((rows, cohort) => rows.concat(
    Object.keys(map[day][cohort]).sort().reduce((out, letter) => out.concat(
      split(map[day][cohort][letter]).map(([platform, count]) => {
        const row = {
          cohort,
          cohortDate: cohort.slice(5, 7) + cohort.slice(8, 10) + cohort.slice(2, 4),
          platform,
          slot: null,
          method: null,
          surface: null,
          tier: null,
          count,
        };
        if (slotKey === 'tier') row.tier = letter === '?' ? null : letter;
        else { row.slot = letter; row.surface = letter; row.tier = 'F'; }
        return row;
      }),
    ), []),
  ), []),
  builds: Object.keys(BUILDS[day] || {}).map((key) => {
    const [platform, tier, version] = key.split('-');
    return {
      key,
      platform,
      tier: tier === '?' ? null : tier,
      version: version === '?' ? null : version,
      count: BUILDS[day][key],
    };
  }),
}));

/* The capture pair. 20 readings begun over the 3 counted days and 13 finished
   — a 65% completion rate, and the split is the point: the camera finishes 6 of
   12 (50%) where the strap finishes 7 of 8 (87.5%). A pooled rate would hide
   exactly that. */
const CAP = {
  [T(2)]: { [T(4)]: { F: 4, B: 3 } },
  [T(1)]: { [T(4)]: { F: 4, B: 3 } },
  [T(0)]: { [T(4)]: { F: 4, B: 2 } },
};
const HRV = {
  [T(2)]: { [T(4)]: { F: 2, B: 3 } },
  [T(1)]: { [T(4)]: { F: 3, B: 2 } },
  [T(0)]: { [T(4)]: { F: 1, B: 2 } },
};

/* The offer funnel. The annual card is shown 10 times, accepted 2, dismissed 3
   — so 5 were IGNORED, which is the outcome with no gesture attached and has to
   be counted rather than left implied.

   Per day, which is what the outcome chart and the table under it draw:

     T-2  A shown 4, dismissed 2      → 2 ignored
     T-1  A shown 4, accepted 1       → 3 ignored
     T-0  A shown 2, accepted 1, dismissed 1 → 0 ignored

   The founding-member card carries the case the range totals hide: raised once
   on T-2 and accepted on T-1, the way a card seen in the evening is answered
   after midnight. So T-1 holds an F accept against no F show, its `ignored` is
   a clamp rather than a count, and the table has to say so rather than print a
   zero that reads as "everybody responded".

   And one card on T-0 from a build sending a letter this dashboard does not
   know. It is in the chart's bars, which pool every letter, so it has to be in
   a row too or the table and the chart quietly stop adding up. */
/* Purchase attempts that did not become a subscription (POST /ping/ofl), in
   the shape readOfferFailures returns. The PAYWALL (P) leads: 3 cancelled, 3
   failed (network-error twice, Play response 6 once), 1 timeout. The
   holiday card (H) failed once, the annual card (A) went pending once. One P
   row is from BEFORE the range and must not be counted. */
const ofail = (day, offer, outcome, attempts, extra = {}) => ({
  key: `${day}#${offer}#${outcome}#${extra.hash || 'aaaaaaaa'}`, day, offer, outcome,
  code: extra.code || null, response: extra.response ?? null, sub: extra.sub || null, msg: '',
  attempts, installs: attempts, platforms: extra.platforms || { I: attempts }, versions: {}, tiers: {},
});
const OFFER_FAILURES = [
  ofail(T(40), 'P', 'cancelled', 9),
  ofail(T(2), 'P', 'cancelled', 2),
  ofail(T(1), 'P', 'cancelled', 1, { hash: 'bbbbbbbb' }),
  ofail(T(1), 'P', 'failed', 1, { code: 'network-error', hash: 'cccccccc' }),
  ofail(T(0), 'P', 'failed', 1, { code: 'network-error', hash: 'dddddddd' }),
  ofail(T(0), 'P', 'failed', 1, { response: 6, hash: 'eeeeeeee', platforms: { A: 1 } }),
  ofail(T(0), 'P', 'timeout', 1, { hash: 'ffffffff' }),
  ofail(T(1), 'H', 'failed', 1, { code: 'service-error', hash: '11111111' }),
  ofail(T(2), 'A', 'pending', 1, { hash: '22222222' }),
];

const OSH = {
  [T(2)]: { [T(4)]: { A: 4, F: 1 } }, [T(1)]: { [T(4)]: { A: 4 } },
  [T(0)]: { [T(4)]: { A: 2, '?': 1 } },
};
const OAC = { [T(1)]: { [T(4)]: { A: 1, F: 1 } }, [T(0)]: { [T(4)]: { A: 1 } } };
const ODM = { [T(2)]: { [T(4)]: { A: 2 } }, [T(0)]: { [T(4)]: { A: 1 } } };

/* The per-letter routes. Somebody who opens both views in a day is counted in
   both — that is the whole reason these are capped per letter — so Insights (7)
   and Progress (5) are independent headcounts and must never be added. */
const SEE = { [T(2)]: { [T(4)]: { I: 3, P: 2 } }, [T(1)]: { [T(4)]: { I: 2, P: 2 } }, [T(0)]: { [T(4)]: { I: 2, P: 1 } } };
const POT = { [T(1)]: { [T(4)]: { T: 2, E: 1 } }, [T(0)]: { [T(4)]: { E: 2 } } };
const NOT = { [T(2)]: { [T(4)]: { M: 3, C: 2 } } };
/* Once per install ever, so this is a population joining, not a daily event. */
const ERR = { [T(1)]: { [T(4)]: { '?': 2 } }, [T(0)]: { [T(4)]: { '?': 1 } } };

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = [b64u({ alg: 'RS256' }), b64u({ email: 'austinspaeth@msn.com', exp: Math.floor(Date.now() / 1000) + 3600 }), 'sig'].join('.');

const dom = new JSDOM(fs.readFileSync(PAGE, 'utf8'), {
  url: 'https://autonomic.care/master/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
});
const { window } = dom;
window.scrollTo = () => {};
window.Element.prototype.scrollIntoView = () => {};

window.fetch = (url, opts) => {
  const body = JSON.parse(opts.body);
  const target = (opts.headers['X-Amz-Target'] || '').split('.').pop();
  const reply = (obj) => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(obj)) });

  if (target === 'InitiateAuth') return reply({ Session: 's1', ChallengeName: 'CUSTOM_CHALLENGE', ChallengeParameters: { USERNAME: 'austinspaeth@msn.com' } });
  if (target === 'RespondToAuthChallenge') return reply({ AuthenticationResult: { IdToken: idToken, AccessToken: 'at', RefreshToken: 'rt' } });
  if (body.action === 'LOAD') {
    return reply({
      entries: [], events: [],
      settings: { trialDays: 7, wallDays: 14, currency: '$' },
      ui: { view: 'ping' },
    });
  }
  if (body.action === 'PINGS') {
    return reply({
      since: body.payload.since,
      open: shapeTiered(OPEN, 'tier'),
      sub: [],
      act: [],
      hrv: [],
      pay: shapeTiered(PAY, 'surface'),
      cap: shapeTiered(CAP, 'surface'),
      hrv: shapeTiered(HRV, 'surface'),
      osh: shapeTiered(OSH, 'surface'),
      oac: shapeTiered(OAC, 'surface'),
      odm: shapeTiered(ODM, 'surface'),
      see: shapeTiered(SEE, 'surface'),
      pot: shapeTiered(POT, 'surface'),
      not: shapeTiered(NOT, 'surface'),
      err: shapeTiered(ERR, 'surface'),
      offerFailures: OFFER_FAILURES,
    });
  }
  return reply({ ok: true });
};

const errors = [];
window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));

await new Promise((r) => window.addEventListener('load', r));
await new Promise((r) => setTimeout(r, 200));
const $ = (id) => window.document.getElementById(id);

$('gateEmail').value = 'austinspaeth@msn.com';
$('gateSubmit').click();
await new Promise((r) => setTimeout(r, 150));
[...$('gateCodeRow').querySelectorAll('input')].forEach((el, i) => {
  el.value = '1234'[i];
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
});
await new Promise((r) => setTimeout(r, 300));

window.document.querySelector('.tab[data-view="ping"]').click();
await new Promise((r) => setTimeout(r, 400));

const text = (id) => ($(id).textContent || '').replace(/\s+/g, ' ').trim();

/* ---------------------------------------------------------------- paywall */

check('the paywall card drew a chart', $('pgPayDaily').querySelectorAll('path, rect').length > 0);

/* 15 walls-and-taps over 20 install-days, but only the 3 counted days are in
   the denominator: 15 of 15 install-days on T-2..T-0. The two earlier days are
   before the counter and have to be SAID, not silently dropped. */
check('the paywall note says how many days it had to leave out',
  /left out because the counter was not running yet/.test(text('pgPayNote')), text('pgPayNote'));

check('the paywall note reports a share of install-days',
  /of install-days on the app met the paywall/.test(text('pgPayNote')), text('pgPayNote'));

check('the paywall note says these are people, not taps',
  /share of the people who were there and not the number of times a lock fired/.test(text('pgPayNote')));

/* ---------------------------------------------------------------- surfaces */

check('the front door is the Progress range, which leads the WALLS',
  /front door to Pro is .*Progress range/.test(text('pgSurfaceNote')), text('pgSurfaceNote'));

/* The load-bearing one. Settings has 4 and Insights 3; if Settings were ranked
   as a wall it would come second and, with one more tap, first. It must be
   named separately and kept out. */
check('the deliberate Settings taps are counted apart from the walls',
  /A further 4 went looking for it in Settings, which is not a wall/.test(text('pgSurfaceNote')),
  text('pgSurfaceNote'));

check('Settings is never called the front door',
  !/front door to Pro is Settings/.test(text('pgSurfaceNote')), text('pgSurfaceNote'));

/* ------------------------------------------------------------------- tier */

/* 6 Pro of the 33 pings that named a tier = 18.2%. NOT 6 of 35: the two pings
   from a build too old to say are `?`, and folding them into Free would make the
   share sag while that build was still out there — and jump, falsely, the day it
   was retired. */
check('the Pro share is measured against the pings that named a tier',
  /18\.2%/.test(text('pgTierNote')) && /6 of 33/.test(text('pgTierNote')), text('pgTierNote'));

check('the tier rows name the counter each one is read off',
  /Pro share of actives/.test(text('pgTierNote'))
  && /Pro share of the people meeting walls/.test(text('pgTierNote')), text('pgTierNote'));

check('the tier chart drew a band per tier', $('pgTiers').querySelectorAll('path, rect').length > 0);

/* ------------------------------------------------------------------ build */

/* 1.26.0 is on 15 of the 35 pings = 42.9%, and the 2 that could not say are
   5.71%. Both numbers are shown; 15 of 33 (45.5%) would be the share of the
   builds new enough to answer, which is a claim about the wrong population. */
check('adoption is a share of every ping, including the ones that could not say',
  /1\.26\.0.*is on 42\.9%/.test(text('pgBuildNote')), text('pgBuildNote'));

check('the builds too old to name themselves are disclosed',
  /5\.71% came from builds too old to say/.test(text('pgBuildNote')), text('pgBuildNote'));

check('the build chart drew a band per version', $('pgBuilds').querySelectorAll('path, rect').length > 0);

/* The adoption twin. Counts move with the day's active total, so the same
   release can be spreading and still draw a narrower band; shares are what make
   the climb readable. On the last day every ping is 1.26.0, so its share is
   100% even though that is only four pings. */
check('the share chart drew a band per version too',
  $('pgBuildShare').querySelectorAll('path, rect').length > 0);
check('adoption is reported against the latest day with pings',
  /1\.26\.0 is on 100\.0% of the latest day/.test(text('pgBuildShareNote')), text('pgBuildShareNote'));
check('and says how long the release has been out',
  /first seen .*4 days ago so far/.test(text('pgBuildShareNote')), text('pgBuildShareNote'));

/* --------------------------------------------------------- capture funnel */

check('the capture funnel drew both counters', $('pgFunnel').querySelectorAll('path, rect').length > 0);

/* 13 of 20 finished = 65%, and 7 were begun and walked away from. That gap is
   the only place an abandoned reading exists at all: neither counter shows it. */
check('the funnel reports the completion rate over install-days',
  /65\.0% of started readings were finished/.test(text('pgFunnelNote')), text('pgFunnelNote'));

check('the readings walked away from are counted, not implied',
  /7 readings were begun and walked away from/.test(text('pgFunnelNote')), text('pgFunnelNote'));

/* The per-sensor split is the reason the card exists. Pooled, 65% is a number
   to worry about; split, it says which sensor to put in front of a new user. */
check('the funnel splits by sensor',
  /Phonecamera50\.0%/.test(text('pgFunnelNote').replace(/\s+/g, ''))
  && /Cheststrap87\.5%/.test(text('pgFunnelNote').replace(/\s+/g, '')),
  text('pgFunnelNote'));

/* --------------------------------------------------------------- offers */

/* The card's two headline tiles: how many were RAISED, and how many were
   TAKEN. Two tiles rather than one with a rate on it, because they answer
   different questions — the first is a fact about the app's own pacing, the
   second a fact about the people — and the rate between them lives in the
   funnel rows below, over enough cards to carry a decimal point. */
const offerTiles = [...$('pgOfferTiles').querySelectorAll('.tile')].map((el) => ({
  label: el.querySelector('.label').textContent.trim(),
  value: el.querySelector('.value').textContent.trim(),
  meta: (el.querySelector('.meta') || { textContent: '' }).textContent.replace(/\s+/g, ' ').trim(),
  splits: [...el.querySelectorAll('.split')].map((s) => s.textContent.replace(/\s+/g, ' ').trim()),
}));
const raised = offerTiles.find((t) => t.label === 'Offers raised');
const taken = offerTiles.find((t) => t.label === 'Offers accepted');

/* Every card raised, the one with the unreadable letter included: the tile is
   the route pooled, so it must agree with the bars and the day table rather
   than with the two offers the app currently knows how to name. */
check('the raised tile counts every offer the route carried',
  raised && raised.value === '12', raised && raised.value);

/* TWO split rows, not one. What became of these cards and who they were raised
   in front of are two partitions of the same count, and run together they read
   as one list of six things that sums to nothing. */
check('the raised tile splits by outcome and by platform, on separate rows',
  raised.splits.length === 2, JSON.stringify(raised.splits));
check('the outcome row adds back up to the cards raised',
  /accepted 3/.test(raised.splits[0]) && /dismissed 3/.test(raised.splits[0]) &&
  /ignored 6/.test(raised.splits[0]), raised.splits[0]);
check('and the platform row says which store they were raised on',
  /iOS 7/.test(raised.splits[1]) && /Android 5/.test(raised.splits[1]), raised.splits[1]);

/* The accepted tile splits by OFFER TYPE and only that. The two cards are
   aimed at different people — one whose access lapsed months ago, one who has
   just been convinced — so which is actually being bought is the whole
   question, and a second row underneath would answer a quieter one at the same
   volume. */
check('the accepted tile counts the buy-button taps', taken && taken.value === '3', taken && taken.value);
check('and splits them by which offer was taken, and only that',
  taken.splits.length === 1 && /Annual offer \(founder price\) 2/.test(taken.splits[0]) &&
  /Founding member 1/.test(taken.splits[0]), JSON.stringify(taken.splits));

/* The distinction that must survive any rewording, on the tile as much as in
   the note below it. */
check('the accepted tile does not call a tap a purchase',
  /not a completed purchase/.test(taken.meta), taken.meta);

check('the offer card drew a band per outcome', $('pgOffers').querySelectorAll('path, rect').length > 0);

/* The chart is now about WHAT HAPPENED rather than which card was raised: the
   three outcomes are the legend, and the offer type moved to the table below
   where it can be read beside its own outcomes. */
const offerLegend = $('pgOffers').querySelector('.legend').textContent;
check('the chart is legended by outcome, not by offer',
  ['Accepted', 'Dismissed', 'Ignored'].every((n) => offerLegend.includes(n)) &&
  !/Annual offer/.test(offerLegend), offerLegend);

/* 2 accepted of 10 shown = 20%, 3 dismissed, and the remaining 5 ignored. */
check('the offer funnel reports accepts over shows',
  /20\.0%/.test(text('pgOfferNote')) && /2 accepted of 10 shown/.test(text('pgOfferNote')),
  text('pgOfferNote'));

check('the ignored outcome is counted rather than left implied',
  /5 ignored/.test(text('pgOfferNote')), text('pgOfferNote'));

/* The distinction that must survive any rewording: a tap on the buy button is
   not a purchase, and calling this "converted" would close that gap silently. */
check('accepted is not described as a purchase',
  /tap on the card's buy button, not a completed purchase/.test(text('pgOfferNote')),
  text('pgOfferNote'));

/* ------------------------------------- purchases that did not complete */

/* Per DOOR (the paywall and each offer card), what became of every attempt
   that did not end in a purchase: the five outcomes the client reports, never
   pooled into one "incomplete", and the store's own codes for the failures. */
const fails = text('pgOfferFails');
check('the paywall has its own row of failed purchases',
  /Paywall/.test(fails), fails);
const failRow = (name) => [...$('pgOfferFails').querySelectorAll('.mini-rows > div')]
  .find((d) => d.querySelector('span').textContent === name);
const pw = failRow('Paywall');
check('and it splits by outcome: 7 taps = 3 cancelled, 3 failed, 1 timeout (nothing from before the range)',
  !!pw && pw.querySelector('b').textContent === '7' &&
  /3 cancelled · 3 failed · 1 timeout/.test(pw.textContent), pw && pw.textContent);
check('with the top error codes for the failures',
  /network-error 2/.test(fails) && /Play response 6 1/.test(fails), fails);
check('the holiday card is named, not a bare letter',
  /Holiday offer/.test(fails) && !/\bH 1\b/.test(fails), fails);
check('the annual card carries its new name',
  /Annual offer \(founder price\)/.test(fails) && /1 pending/.test(fails), fails);
check('and nobody calls a cancel a failure',
  /cancelled/.test(fails) && /not a failure/i.test(fails), fails);

/* ---------------------------------------------------- offers, day by day */

/* It arrives COLLAPSED. Two offers over a ninety-day range is a couple of
   hundred rows of ones and zeroes between the reader and the next card, and
   everything it says in aggregate is already said above it. The rows are
   BUILT either way — this is a disclosure, not a lazy render — so the
   assertions below read them straight out of the hidden table. */
check('the day-by-day table starts collapsed',
  $('pgOfferDaysTable').classList.contains('hidden'));
check('...behind a button that says how much is behind it',
  /Show all \d+ rows/.test($('pgOfferDaysToggle').textContent), $('pgOfferDaysToggle').textContent);

$('pgOfferDaysToggle').click();
check('...and one press opens it', !$('pgOfferDaysTable').classList.contains('hidden'));
check('...and the button turns around', /Hide all/.test($('pgOfferDaysToggle').textContent),
  $('pgOfferDaysToggle').textContent);
$('pgOfferDaysToggle').click();
check('...and closes it again', $('pgOfferDaysTable').classList.contains('hidden'));

const offerRows = [...$('pgOfferDays').querySelectorAll('tbody tr')]
  .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim()));

check('every day carrying an offer gets a row per offer type',
  offerRows.length === 6, JSON.stringify(offerRows));

/* Newest first: the range can be ninety rows long and the day being asked
   about is almost always the last one. */
check('the newest day leads the table',
  offerRows[0][2] === '2' && offerRows[0][3] === '1' && offerRows[0][4] === '1' && offerRows[0][5] === '0',
  JSON.stringify(offerRows[0]));

check('the offer type is named on its own row rather than pooled',
  offerRows.filter((r) => /Annual offer \(founder price\)/.test(r[1])).length === 3 &&
  offerRows.filter((r) => /Founding member/.test(r[1])).length === 2,
  offerRows.map((r) => r[1]).join(' | '));

/* Shown, and then what became of it. T-2's annual card: 4 raised, 2 dismissed,
   nothing accepted, so 2 were ignored — and the three add back up to the 4. */
const t2Annual = offerRows.find((r) => /Annual offer \(founder price\)/.test(r[1]) && r[2] === '4' && r[4] === '2');
check('the outcomes add back up to the offers raised',
  !!t2Annual && t2Annual[3] === '0' && t2Annual[5] === '2', JSON.stringify(t2Annual));

/* The caveat the range totals hide: an offer raised in the evening is answered
   after midnight and lands on the next day's row, against a `shown` it was
   never part of. `ignored` is then a clamp and not a count of anything — it has
   to read as unknown, never as a zero saying everybody responded. */
const crossed = offerRows.find((r) => /Founding member/.test(r[1]) && r[2] === '0');
check('a day answering more offers than it raised leaves ignored blank, not zero',
  !!crossed && crossed[3] === '1' && crossed[5] === '–', JSON.stringify(crossed));

check('and the table says why that row is blank',
  /answered more offers than were raised/.test(text('pgOfferDays')) &&
  /counted on the day the gesture landed/.test(text('pgOfferDays')), text('pgOfferDays'));

/* No per-day accept RATE, for the reason the range trend is on the count: a
   percentage over three events moves in thirty-point jumps that mean nothing. */
check('the day table is counts, never a per-day accept rate',
  !/%/.test(offerRows.map((r) => r.join(' ')).join(' ')),
  offerRows.map((r) => r.join(' ')).join(' | '));

/* The table and the chart above it must be two views of one set of numbers.
   The bars pool every letter the route can speak, so the rows have to walk the
   whole alphabet rather than the two offers the app currently raises — a card
   from a build sending a letter this dashboard does not know would otherwise
   be in the bar and in no row, and the two would silently stop adding up.
   10 annual + 1 founding member + 1 unreadable letter = 12 raised. */
check('an offer whose letter we cannot read still gets a row',
  offerRows.filter((r) => /Not stated/.test(r[1])).length === 1,
  offerRows.map((r) => r[1]).join(' | '));
check('the rows add up to every offer the chart bars pool',
  offerRows.reduce((a, r) => a + Number(r[2]), 0) === 12,
  String(offerRows.reduce((a, r) => a + Number(r[2]), 0)));

/* ------------------------------------------------------- product events */

check('the events card drew the live lines', $('pgEvents').querySelectorAll('path, rect').length > 0);

/* Insights 7 and Progress 5 are independent headcounts — the per-letter cap is
   exactly what lets somebody who opened both in a day count in both. */
check('each per-letter route is its own headcount',
  /OpenedInsights7/.test(text('pgEventNote').replace(/\s+/g, ''))
  && /OpenedProgress5/.test(text('pgEventNote').replace(/\s+/g, '')), text('pgEventNote'));

check('a stand test and an episode are told apart',
  /Standtest2/.test(text('pgEventNote').replace(/\s+/g, ''))
  && /POTSepisode3/.test(text('pgEventNote').replace(/\s+/g, '')), text('pgEventNote'));

check('the lines are never presented as addable',
  /each number is a headcount for that one thing and the lines must not be added together/
    .test(text('pgEventNote')), text('pgEventNote'));

/* The error counter is a population, not a daily event, and says nothing about
   what went wrong — there is no tag in the ping and the card must not imply
   one. That is the whole reason the Failures view exists beside it, and the
   copy has to point there rather than leaving the reader at a dead end. */
check('the failure counter reports installs, once per install ever',
  /Installsreportingafirstfailure3/.test(text('pgEventNote').replace(/\s+/g, '')), text('pgEventNote'));

check('the failure counter still promises no diagnosis of its own',
  /can never say what broke/.test(text('pgEventNote')), text('pgEventNote'));

check('...and sends the reader to the route that can',
  /What broke is the Failures tab/.test(text('pgEventNote')), text('pgEventNote'));

/* --------------------------------------------------------- the raw ping tab */

window.document.querySelector('.tab[data-view="pings"]').click();
await new Promise((r) => setTimeout(r, 300));

check('the raw tab counts paywall pings', /Paywall pings/.test(text('pgRawTiles')), text('pgRawTiles'));
check('the raw table has a tier column', /Tier/.test(text('pgRawTable')));
check('a paywall row prints its surface rather than a dash',
  /Progress range/.test(text('pgRawTable')), text('pgRawTable').slice(0, 300));

let failed = 0;
results.forEach((r) => {
  if (!r.ok) failed += 1;
  console.log((r.ok ? '  ok  ' : '  FAIL') + '  ' + r.name + (r.ok || !r.detail ? '' : '   <- ' + r.detail));
});
if (errors.length) console.log('\nPage errors:\n' + errors.slice(0, 5).join('\n'));
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
