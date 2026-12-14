/* analytics.js — every number the App usage view shows is computed here.
 *
 * Nothing in this file touches the DOM. It exists so the presentation code can
 * ask a question ("what is D7 retention for these cohorts?") and get an answer
 * that already knows what it is allowed to claim.
 *
 * ---------------------------------------------------------------------------
 * What the data is
 * ---------------------------------------------------------------------------
 * Installs ping a counter at most once per Eastern day, carrying two facts: the
 * day that install first ran, and which store the build came from. The server
 * aggregates on arrival and keeps counters, never events (see
 * sls/lambdas/ping/main.js). So what we hold is:
 *
 *     open[day].cohorts[cohort] = how many installs born on `cohort`
 *                                 opened the app on `day`
 *     sub[day].cohorts[cohort]  = ...and how many reported a purchase (older
 *                                 builds: first showed ANY subscription)
 *     rst[day] / lap[day]       = ...a subscription restored onto the install /
 *                                 one that lapsed. Never counted as sales
 *     act[day].cohorts[cohort]  = ...and how many saved their FIRST HRV reading
 *     hrv[day].cohorts[cohort]  = ...and how many saved ANY reading that day
 *
 * `ageDays` is therefore derived, not transmitted: day − cohort.
 *
 * ACTIVATION is the third counter and the one that says whether onboarding
 * works. An install with no first reading has no score, no trend and no reason
 * to come back, so "installed" and "activated" are different populations and
 * the gap between them is the funnel worth fixing. It fires once per install,
 * so — unlike opens — activation rows DO count people, and `act[day].methods`
 * says which sensor each one used (W Apple Watch, G Garmin, B Bluetooth strap,
 * F finger on the camera).
 *
 * THE HRV COUNTER IS THE OPEN COUNTER'S TWIN, and that is what makes it worth
 * more than a fourth number. Both are capped at one per install per Eastern day
 * by the same client rule, so on any one day they count the same kind of thing
 * over the same population: `hrv[day] / open[day]` is the SHARE OF THE PEOPLE
 * WHO WERE THERE who actually took a reading. It is the only ratio on this
 * page whose numerator and denominator are both install-days, which is why
 * `measureShare` exists and why nothing may be pooled into one of them that is
 * not pooled into the other. The reading rows carry a SENSOR letter as well
 * (`hrv[day].methods`), which does not touch that: the letter splits the key a
 * count lands under, never the count, so a day's readings still sum to one per
 * install. What it cannot say is which sensors somebody used all day — the cap
 * names whichever reading came first — see `hrvMethodsOn`. Opening the app is not using it: an install that
 * launches every morning and never measures draws a healthy retention curve
 * over an empty journal, and the open counter alone cannot see the difference.
 *
 * THE HRV COUNTER STARTED LATER THAN THE OTHERS, and the "immature is not zero"
 * rule applies to a counter as much as to a cohort. Days before `hrvFirst` have
 * no reading rows because no build was sending them, not because nobody
 * measured, so every function here answers `null` for those days rather than
 * 0%. `hrvKnown` is the gate; the UI must show the difference.
 *
 * THE HRV COUNTER'S SENSOR LETTER STARTED LATER AGAIN — the daily route shipped
 * anonymous as to sensor and gained the letter in a build after that, so there
 * are THREE staggered starts to respect, not two. `hrv[day].methods` is the
 * same shape as `act[day].methods`, and the pair is the only way this data can
 * be asked whether people who START on a sensor KEEP using it: there is no
 * identifier, so the two routes cannot be joined per person, and comparing
 * their two mixes by install age is what is left. `hrvMethodFirst` /
 * `hrvMethodKnown` are that third gate, and reading rows from before it pool
 * under `?` — which means "we were not asking", NOT "a sensor we could not
 * read", and must never be drawn as a band.
 *
 * `hrv[day].cohortMethods` keeps cohort and sensor UNCOLLAPSED, because
 * `methods` pools every cohort in a day and `cohorts` pools every sensor in a
 * cohort — so neither can answer "what were installs of age N measuring on".
 * The storage key already carries both facts; this is only declining to throw
 * one away. See `hrvMethodsAt`.
 *
 * A stored cohort is really cohort+platform (`082126I`), so the report can hand
 * back two rows for one cohort day. `index` pools them, and takes a platform
 * filter for the times the split is the question — see `index` and
 * `platformSplit`.
 *
 * Not every ping carries a store. Builds that shipped before the marker existed
 * send a bare `082126`, which reads back as platform U. Those are real installs
 * whose store is unknown, NOT installs on an unknown platform. A platform slice
 * is STRICT — iOS means the pings that said iOS — and what it left out is
 * reported as `unattributed` so the view can state it rather than hide it. See
 * `rowsToMap` for why this was once the other way round.
 *
 * ---------------------------------------------------------------------------
 * The three rules this module enforces so the UI cannot break them
 * ---------------------------------------------------------------------------
 * 1. NEVER SUM ACROSS DAYS TO COUNT PEOPLE. Without an identifier, the same
 *    install appears on every day it opened the app. Daily actives added over a
 *    week is not weekly actives, it is one person counted seven times. There is
 *    no WAU or MAU here and there cannot be. Where a "how many are still
 *    around" number is genuinely wanted, `peakOver` takes a maximum, which is a
 *    true floor, and it is labelled as one.
 *
 * 2. IMMATURE IS NOT ZERO. A cohort installed five days ago has not failed D7;
 *    D7 does not exist for it yet. Every retention function returns `null` for
 *    "not yet knowable" and reports how many cohorts were eligible, so a rate
 *    can never be quietly computed over a denominator that includes cohorts
 *    which never had the chance.
 *
 * 3. A RATE CARRIES ITS DENOMINATOR. Every retention/conversion result is an
 *    object with `kept`, `of`, `pct`, `cohorts` and `immature`, so the UI can
 *    show what a percentage was taken over and flag small ones.
 *
 * ---------------------------------------------------------------------------
 * The product boundary is first-class
 * ---------------------------------------------------------------------------
 * Day 14 is the last day of the trial; day 15 is the first day outside it.
 * D14→D15 is therefore THE transition worth measuring, and it gets its own
 * function rather than being open-coded wherever someone needs it.
 *
 * There used to be two boundaries here: a seven-day trial, and then a separate
 * "history wall" at day 15 where free users lost their older charts. The app
 * now runs a single fourteen-day trial, and the free tier's history clip falls
 * on the same day the trial ends — so the second boundary described the same
 * moment as the first and has been removed rather than drawn twice. Anything
 * still speaking of a "wall" is stale copy, not a second product rule.
 */
window.Analytics = (function () {
  'use strict';

  /* ------------------------------------------------------------ boundaries */

  var B = {
    trialLastDay: 14,     // still in trial
    firstPostTrial: 15    // first day outside it
  };

  /* Columns of the cohort heatmap: the milestones worth naming, including both
     sides of the product boundary. D7 stays as an ordinary week-one checkpoint
     — it is no longer a boundary, but it is still the day a first week ends. */
  var MILESTONES = [0, 1, 3, 7, 14, 15, 21, 30, 60, 90];

  /* Below this a percentage is noise dressed as a number. */
  var SMALL_COHORT = 10;

  /* ----------------------------------------------------------------- dates */

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function toISO(d) { return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); }
  function parse(s) { return new Date(String(s) + 'T00:00:00Z'); }
  function addDays(s, n) { var d = parse(s); d.setUTCDate(d.getUTCDate() + n); return toISO(d); }
  function ageDays(cohort, day) { return Math.round((parse(day) - parse(cohort)) / 86400000); }
  /** Monday-based week start, which is also the weekly cohort's key. */
  function weekStart(s) {
    var d = parse(s);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return toISO(d);
  }
  /** Monday-first weekday index, 0..6. */
  function weekday(s) { return (parse(s).getUTCDay() + 6) % 7; }
  function range(from, to) {
    var out = [];
    for (var d = from; d <= to; d = addDays(d, 1)) out.push(d);
    return out;
  }

  /* ----------------------------------------------------------------- index */

  var EMPTY = { total: 0, cohorts: {}, platforms: {}, fresh: {}, methods: {}, cohortMethods: {}, surfaces: {}, slots: {}, tiers: {}, builds: {}, unattributed: 0 };

  /* Capture methods a READING ping can name — activations and daily readings
     both carry one — and what to call them. Any other letter, or none, pools
     under `?`: a reading whose sensor we could not read is still a reading, and
     that bucket is also where every HRV row written before the letter shipped
     lands. It is disclosed, never dropped — which is why nothing sensor-shaped
     may be drawn off the reading route without `hrvMethodKnown` gating it: on
     that route `?` mostly means "we were not asking", and a wall of grey drawn
     across the history would be presenting that as data. */
  var METHOD_NAME = { W: 'Apple Watch', B: 'Chest strap', F: 'Phone camera', G: 'Garmin watch' };
  var METHOD_ORDER = ['W', 'G', 'B', 'F', '?'];

  /* Where the paywall came up. Same slot in the ping code as the sensor letter,
     same `?` rule: a wall we could not name is still a wall.

     `S` is deliberately last and deliberately separate. Every other entry is a
     LOCK somebody walked into; `S` is the Upgrade button in Settings, tapped by
     somebody who went looking. Reading them as one number answers neither
     question, so the UI keeps the sought row out of the wall ranking and says
     what it is. */
  var SURFACE_NAME = {
    R: 'Progress range',
    I: 'Insights tab',
    P: 'POTS capture',
    B: 'Pacing budget',
    O: 'Outlook AI report',
    M: 'Metric AI report',
    N: 'Insights AI report',
    T: 'Report tab AI report',
    D: 'Doctor PDF report',
    X: 'Experiment result',
    S: 'Settings — went looking'
  };
  var SURFACE_ORDER = ['R', 'I', 'P', 'B', 'O', 'M', 'N', 'T', 'D', 'X', 'S', '?'];
  /* The walls, i.e. everything except the one that isn't one. */
  var WALL_ORDER = ['R', 'I', 'P', 'B', 'O', 'M', 'N', 'T', 'D', 'X', '?'];

  /* What an install could do at the instant it pinged. `?` is every ping sent
     before the tier letter shipped and is never folded into free: "we did not
     ask" and "they had not paid" are different facts, and only one of them is
     about the user. */
  var TIER_NAME = { F: 'Free', T: 'Trial', P: 'Pro' };
  var TIER_ORDER = ['P', 'T', 'F', '?'];

  /* The remaining routes' alphabets. Same `?` rule throughout: a letter we
     could not read is disclosed, never dropped and never folded into a named
     one. */
  var NOTIFY_NAME = { M: 'Morning reminder', C: 'Crash warning', P: 'Pacing alerts' };
  var POTS_NAME = { T: 'Stand test', E: 'Episode' };
  var VIEW_NAME = { I: 'Insights', P: 'Progress', B: 'Pacing budget (locked)', R: 'Report tab' };
  /* `A` sells the founder-price year now (it once sold a half-price one), and
     `H` is the dated holiday card. The stored slugs are unchanged; only what a
     reader sees is. */
  var OFFER_NAME = { A: 'Annual offer (sale price)', F: 'Trial sale card', H: 'Holiday offer' };
  /* The OFL route's wider alphabet: the offer cards plus `P`, a purchase that
     fell through from the ordinary paywall (no `oac` to divide it by). */
  var OFFER_FAIL_NAME = { A: OFFER_NAME.A, F: OFFER_NAME.F, H: OFFER_NAME.H, P: 'Paywall' };
  var LOG_NAME = {
    S: 'Sleep', A: 'Activity', M: 'Med or supplement', Y: 'Symptom',
    W: 'Water', N: 'Salt', B: 'Bowel movement', P: 'Blood pressure', R: 'Resting heart rate',
    X: 'Experiment check'
  };
  var FEATURE_NAME = { M: 'Milestones opened', P: 'Protocol saved', B: 'Pacing budget opened', U: 'Pacing budget unpaused', C: 'Cycle tracking turned on', A: 'CPAP switch turned on',
    X: 'Experiment started', K: 'Experiment: kept testing', E: 'Experiment ended', H: 'Past experiments opened', T: 'Experiment added as trigger' };
  var FINDING_NAME = { E: 'Early signal', U: 'Unconfirmed pattern', C: 'Biggest change', R: 'Correlation',
    X: 'Experiment result (Insights)', J: 'Experiment result (Journal)', Q: 'Experiment result (past list)' };
  /* One letter per report per tab: D H C P K I from the Insights sheet,
     X F M Q L J the same six from the Report tab, A S E Y a doctor PDF made. */
  var REPORT_NAME = {
    D: 'Data for prompt', H: 'Full health report', C: 'Doctor summary',
    P: 'Appointment prep', K: 'Crash analysis', I: 'Impact statement',
    X: 'Data for prompt (Report tab)', F: 'Full health report (Report tab)', M: 'Doctor summary (Report tab)',
    Q: 'Appointment prep (Report tab)', L: 'Crash analysis (Report tab)', J: 'Impact statement (Report tab)',
    A: 'PDF: Autonomic Report', S: 'PDF: Stand Test Report', E: 'PDF: Meds & Activities', Y: 'PDF: Symptom Report'
  };
  var READING_KIND_NAME = { M: 'Morning baseline', B: 'Later baseline', T: 'Training' };
  var MORNING_PROMPT_NAME = { S: 'Shown', T: 'Took the reading', X: 'Closed' };
  var STRAP_CARD_NAME = { C: 'Shown (camera)', G: 'Shown (Garmin)', T: 'Amazon tapped' };
  /* The subscription product, on `sub` / `rst` / `lap` alike — the lambda's
     PLANS. A `sub` row with NO letter is not an unknown plan in the usual
     sense: it is a build older than the letter, whose `sub` meant "found a
     subscription" rather than "paid", and it is still counted as one. */
  var PLAN_NAME = { Y: 'Yearly', M: 'Monthly', P: 'Promo year', F: 'Sale year' };

  /**
   * Which alphabet each route speaks, and in what order to draw it.
   *
   * The dashboard's copy of the lambda's `ALPHABET`, and it has to stay in step
   * with it — a letter the endpoint accepts and this table does not know pools
   * under `?` and reads as "a letter we could not name", which is indistinguish-
   * able on screen from a build too old to send one.
   */
  var SLOT_NAME = {
    act: METHOD_NAME, cap: METHOD_NAME, hrv: METHOD_NAME,
    pay: SURFACE_NAME, not: NOTIFY_NAME, pot: POTS_NAME, see: VIEW_NAME,
    osh: OFFER_NAME, odm: OFFER_NAME, oac: OFFER_NAME,
    log: LOG_NAME, use: FEATURE_NAME, fnd: FINDING_NAME, rpt: REPORT_NAME,
    rdg: READING_KIND_NAME, mbp: MORNING_PROMPT_NAME, stp: STRAP_CARD_NAME,
    sub: PLAN_NAME, rst: PLAN_NAME, lap: PLAN_NAME
  };
  var SLOT_ORDER = {
    act: METHOD_ORDER, cap: METHOD_ORDER, hrv: METHOD_ORDER,
    pay: SURFACE_ORDER,
    not: ['M', 'C', 'P', '?'], pot: ['T', 'E', '?'], see: ['I', 'P', 'B', 'R', '?'],
    osh: ['A', 'F', 'H', '?'], odm: ['A', 'F', 'H', '?'], oac: ['A', 'F', 'H', '?'],
    log: ['S', 'A', 'M', 'Y', 'W', 'N', 'B', 'P', 'R', '?'],
    use: ['M', 'P', 'B', 'C', 'A', '?'], fnd: ['E', 'U', 'C', 'R', '?'], rpt: ['D', 'H', 'C', 'P', 'K', 'I', 'X', 'F', 'M', 'Q', 'L', 'J', 'A', 'S', 'E', 'Y', '?'],
    rdg: ['M', 'B', 'T', '?'], mbp: ['S', 'T', 'X', '?'], stp: ['C', 'G', 'T', '?'],
    sub: ['Y', 'M', 'P', 'F', '?'], rst: ['Y', 'M', 'P', 'F', '?'], lap: ['Y', 'M', 'P', 'F', '?']
  };

  /* Every route the report can carry, in the order the UI reads them. `open`,
     `sub` and `act` predate this list and keep their own bespoke accessors; the
     rest are read through the generic ones below. `rst` and `lap` are the
     two subscription events that are NOT purchases (a subscription arriving
     on a new install, one going away) and are never folded into `sub`. */
  var KINDS = ['open', 'sub', 'rst', 'lap', 'act', 'cap', 'hrv', 'pay', 'not', 'pot', 'see', 'err',
    'osh', 'odm', 'oac', 'log', 'use', 'fnd', 'rpt', 'rdg', 'mbp', 'stp', 'rvw', 'rvc', 'hdy', 'cxl'];

  /* The report's platform letters, and the names the filter bar speaks. */
  var PLATFORM_LETTER = { ios: 'I', android: 'A', unknown: 'U', I: 'I', A: 'A', U: 'U' };
  var PLATFORM_NAME = { I: 'ios', A: 'android', U: 'unknown' };

  /** Normalize a filter into a letter, or null for "every platform". */
  function platformFilter(p) {
    if (!p || p === 'all' || p === 'compare') return null;
    return PLATFORM_LETTER[p] || null;
  }

  /**
   * Rows to `{ day: { total, cohorts, platforms, unattributed } }`.
   *
   * Two cohort entries can now share a cohort DAY (one per platform), so the
   * counts are pooled rather than assigned — an `=` here would silently drop
   * whichever platform sorted first. `platforms` is the day's split, always
   * counted before the filter is applied, so a filtered view can still say what
   * it is a slice of. Rows written before the platform marker existed carry no
   * `platform` and pool under U.
   *
   * A platform filter keeps ONLY its own letter. Unattributed pings are counted
   * in `unattributed` and left out of the slice, so the three buckets — iOS,
   * Android, unattributed — sum to the unfiltered total exactly. Combined is
   * the everything view and always was, so nothing is hidden by that; what a
   * slice owes the reader is a statement of what it left out, which is what
   * `unattributed` is for and which the UI must show. See the long note inside
   * for why this pooled them for a while and why that stopped being right.
   */
  function rowsToMap(list, letter) {
    var by = {};
    (list || []).forEach(function (r) {
      if (!r || !r.day) return;
      var c = {}, plat = {}, fresh = {}, meth = {}, cohMeth = {}, surf = {}, slot = {}, tier = {}, kept = 0, unattributed = 0;
      (r.cohorts || []).forEach(function (x) {
        if (!x || !x.cohort) return;
        var p = PLATFORM_NAME[x.platform] ? x.platform : 'U';
        var n = Number(x.count) || 0;
        plat[p] = (plat[p] || 0) + n;
        /* The same split, narrowed to the pings whose cohort IS this day —
           i.e. first runs. `cohorts` alone cannot answer "which store did
           today's installs come from", because it pools every platform under
           the cohort date; this is the one extra fact that does, and it is
           kept UNFILTERED for the same reason `platforms` is (see storeSplit
           in app.js: a split is always the whole day's, whatever slice the
           number above it is). */
        if (x.cohort === r.day) fresh[p] = (fresh[p] || 0) + n;
        /* A PLATFORM SLICE IS STRICT: pick iOS and you get the pings that said
           iOS, and nothing else.

           This pooled unattributed pings into every slice for a while, so that
           a build predating the platform marker still appeared somewhere — the
           alternative at the time was a view that read "no pings" the moment
           the filter was touched. That was the right trade while unattributed
           was a small tail and the wrong one the moment it was the majority: at
           three-quarters unattributed, iOS read 23 and Android 29 against a
           combined 30, both slices were mostly the same pool, and the two
           numbers that were actually true (1 and 7) were invisible.

           Nothing is hidden by the change, because COMBINED is already the
           everything view — it is the unfiltered index, so it is iOS + Android
           + unattributed and it still counts every ping. The three now sum to
           it exactly, which is the property that makes the page checkable. What
           the slice owes the reader is a statement of what it LEFT OUT, which
           is what `unattributed` is carried for. */
        if (letter && p !== letter) {
          if (p === 'U') unattributed += n;
          return;
        }
        c[x.cohort] = (c[x.cohort] || 0) + n;
        /* Only the reading rows carry a method (act and hrv). It is counted
           INSIDE the platform filter (unlike `platforms`, which is what the
           filter is a slice of) because "which sensor do iOS users measure on"
           is a question about the slice, not about the whole. */
        var mk = METHOD_NAME[x.method] ? x.method : '?';
        meth[mk] = (meth[mk] || 0) + n;
        /* The same counts kept UNCOLLAPSED, cohort by cohort. `methods` pools
           every cohort in the day and `cohorts` pools every sensor in the
           cohort, so neither can answer "what were installs of age N measuring
           on" — the question the reading route's letter was added for. The
           storage key already carries both facts (MMDDYY+platform+method, see
           sls/lambdas/ping), so this is only declining to throw one away. */
        if (!cohMeth[x.cohort]) cohMeth[x.cohort] = {};
        cohMeth[x.cohort][mk] = (cohMeth[x.cohort][mk] || 0) + n;
        /* The paywall rows' equivalent: which locked surface raised the card.
           It rides in the same slot as the sensor and is read the same way. */
        var sk = SURFACE_NAME[x.surface] ? x.surface : '?';
        surf[sk] = (surf[sk] || 0) + n;
        /* EVERY kind carries the tier, which is what makes each of these
           counters answerable per population: opens by pro vs free is
           engagement by tier, readings by tier is whether Pro is what the
           measuring users buy, and paywalls by tier is a bug report when P
           appears at all. Counted inside the platform filter, like the sensor,
           because it is a question about the slice. */
        var tk = TIER_NAME[x.tier] ? x.tier : '?';
        tier[tk] = (tier[tk] || 0) + n;
        /* The letter under its generic name, for the routes that are neither
           captures nor paywalls. Kept alongside `methods`/`surfaces` rather
           than replacing them so nothing written against those has to move. */
        var gk = x.slot || '?';
        slot[gk] = (slot[gk] || 0) + n;
        kept += n;
      });
      /* The build split of the same day, carried alongside rather than derived
         from the cohort keys: version is NOT in the cohort key (it would
         multiply a map that grows forever — see cohortKey in the ping lambda),
         so this is a second, bounded map the endpoint sends beside it. It obeys
         the same platform filter and the same `?` disclosure. */
      var builds = {};
      (r.builds || []).forEach(function (b) {
        if (!b) return;
        var bp = PLATFORM_NAME[b.platform] ? b.platform : 'U';
        if (letter && bp !== letter) return;
        var key = b.version || '?';
        var slot = builds[key] || (builds[key] = { total: 0, tiers: {} });
        var bn = Number(b.count) || 0;
        slot.total += bn;
        var bt = TIER_NAME[b.tier] ? b.tier : '?';
        slot.tiers[bt] = (slot.tiers[bt] || 0) + bn;
      });
      by[r.day] = {
        total: letter ? kept : (Number(r.total) || 0),
        cohorts: c, platforms: plat, fresh: fresh, methods: meth,
        cohortMethods: cohMeth,
        surfaces: surf, slots: slot, tiers: tier, builds: builds, unattributed: unattributed,
      };
    });
    return by;
  }

  /**
   * How each day's sales were known, `{ day: { V: n, S: n } }`, inside the
   * platform filter. `V` VERIFIED is a buy tap the store then confirmed for the
   * same plan within the hour; `S` STORE-ONLY is the store marking a purchase
   * never processed with no tap behind it (a payment that cleared long after
   * its sheet closed). A sale from a build before the token carries neither,
   * so a day's `total` minus both is "not known", never "store-only".
   * The platform is the 7th character of the cohort key the row joins on.
   */
  function evidenceByDay(rows, letter) {
    var by = {};
    (rows || []).forEach(function (r) {
      if (!r || !r.day) return;
      (r.evidence || []).forEach(function (e) {
        if (!e || (e.evidence !== 'V' && e.evidence !== 'S')) return;
        var plat = String(e.key || '').charAt(6) || 'U';
        if (letter && plat !== letter) return;
        var d = by[r.day] || (by[r.day] = { V: 0, S: 0 });
        d[e.evidence] += Number(e.count) || 0;
      });
    });
    return by;
  }

  /** Totals per platform over a whole map, as `{ I: n, A: n, U: n }`. */
  function splitOf(map) {
    var out = {};
    Object.keys(map).forEach(function (d) {
      var p = map[d].platforms || {};
      Object.keys(p).forEach(function (k) { out[k] = (out[k] || 0) + p[k]; });
    });
    return out;
  }

  /**
   * Build the queryable index from a PINGS response.
   *
   * `first` matters more than it looks: it is the day the counter started
   * hearing anything, and any cohort older than it can never have a day 0. Such
   * installs are real and active, but they are not a measurable cohort, and
   * every function below skips them rather than dividing by a size of zero.
   */
  function index(report, platform) {
    var letter = platformFilter(platform);
    var open = rowsToMap(report && report.open, letter);
    var sub = rowsToMap(report && report.sub, letter);
    var act = rowsToMap(report && report.act, letter);
    var hrv = rowsToMap(report && report.hrv, letter);
    var pay = rowsToMap(report && report.pay, letter);
    /* Every other route, mapped the same way and held under its own name. Done
       in one pass because the UI reads them against each other — completions
       against starts, accepts against shows — and a view that fetched or built
       them one at a time would draw a funnel a stage at a time. */
    var byKind = {};
    KINDS.forEach(function (k) { byKind[k] = rowsToMap(report && report[k], letter); });
    /* All three kinds feed `days`, because `days` is what every sweep below
       iterates: an activation landing on a day the open rows happen not to
       cover would otherwise be invisible to `activation` and `activationAges`
       rather than merely unusual. It cannot move `first` in practice — an
       install that activated also opened the app that day — and `cohorts`
       below is unaffected either way, since a measurable cohort is defined by
       an OPEN on its own day 0. */
    var seen = {};
    Object.keys(open).forEach(function (d) { seen[d] = true; });
    Object.keys(sub).forEach(function (d) { seen[d] = true; });
    Object.keys(act).forEach(function (d) { seen[d] = true; });
    Object.keys(hrv).forEach(function (d) { seen[d] = true; });
    Object.keys(pay).forEach(function (d) { seen[d] = true; });
    KINDS.forEach(function (k) {
      Object.keys(byKind[k]).forEach(function (d) { seen[d] = true; });
    });
    var days = Object.keys(seen).sort();
    var first = days[0] || null;
    var last = days[days.length - 1] || null;

    /* The first day the READING counter itself was heard from, which is later
       than `first` — the route shipped in a build of its own. Everything before
       it is unknown rather than zero, and `hrvKnown` is how the rest of this
       module says so. Taken from the data because there is nowhere else to take
       it from: the endpoint stores counts, not a start date. The cost is one
       edge case worth naming — if the very first day the route existed nobody
       measured, that day reads as "before the counter" instead of as a true
       zero. One day, once, and it errs toward silence rather than toward a
       0% that would be a claim about people.

       DELIBERATELY NOT FILTERED by the platform slice: Android shipped the
       route in its own release, and reading `hrvFirst` off an iOS-only slice
       would date the counter from the wrong build. */
    var hrvAll = letter ? rowsToMap(report && report.hrv, null) : hrv;
    var hrvDays = Object.keys(hrvAll).sort();
    var hrvFirst = hrvDays[0] || null;

    /* The same rule for the two counters that shipped after it, and it is the
       same rule for a reason: every one of these routes started on the day a
       build carrying it reached a phone, and a day before that day is UNKNOWN,
       never 0%. Read unfiltered for the same reason `hrvFirst` is — a route
       ships per platform, and dating it off one slice dates it off the wrong
       build.

       `tierFirst` is not a route but a FIELD, which makes it the same problem
       one level down: rows written before it carry no tier letter, so a day
       whose pings are all `?` is not a day when everybody was free. It is the
       day before we asked. */
    var payAll = letter ? rowsToMap(report && report.pay, null) : pay;
    var payFirst = Object.keys(payAll).sort()[0] || null;

    /* And the activation counter's, which had gone without one because nothing
       divided by it: `activation` works over COHORTS, and a cohort born before
       the route existed is excluded by `first` already. `dayRecord` is the
       first thing to read activations as a DAY SERIES, and a day series needs
       the birthday — a day before the route shipped reads as 0 activations,
       which would depress the history a record is measured against and hand the
       badge to an ordinary day. Unfiltered, for the reason above. */
    var actAll = letter ? rowsToMap(report && report.act, null) : act;
    var actFirst = Object.keys(actAll).sort()[0] || null;

    /* Each counter's own birthday, on the same rule and read UNFILTERED for the
       same reason: a route ships in a build, a build ships per store, and dating
       a counter off one platform's slice dates it off the wrong release. Days
       before a counter's first row are unknown, never zero — `kindKnown` is the
       gate every rate below goes through. */
    var firstDay = {};
    KINDS.forEach(function (k) {
      var all = letter ? rowsToMap(report && report[k], null) : byKind[k];
      firstDay[k] = Object.keys(all).sort()[0] || null;
    });
    var tierFirst = null;
    var allOpen = letter ? rowsToMap(report && report.open, null) : open;
    Object.keys(allOpen).sort().some(function (d) {
      var t = allOpen[d].tiers || {};
      var named = TIER_ORDER.some(function (k) { return k !== '?' && t[k] > 0; });
      if (named) tierFirst = d;
      return named;
    });

    /* And the first day a reading row named its SENSOR, which is later again:
       the reading route shipped anonymous as to sensor and gained the letter in
       a build after that. Every row before it pools under '?', which is "we
       were not asking" and emphatically not "a sensor we could not read" —
       charting those as an unknown band would draw a wall of grey across the
       history and call it data. Dated off the rows for the same reason
       `hrvFirst` is, and unfiltered for the same reason too: the two stores
       ship separately, and an iOS-only slice would date the letter from the
       wrong build. */
    var hrvMethodFirst = null;
    hrvDays.forEach(function (d) {
      if (hrvMethodFirst) return;
      var m = hrvAll[d].methods || {};
      if (Object.keys(m).some(function (k) { return k !== '?' && m[k]; })) hrvMethodFirst = d;
    });

    /* Cohorts we can measure: born on or after the counter's first day, and
       actually seen on their own day 0. */
    var cohorts = [];
    days.forEach(function (d) {
      if (first && d >= first && (open[d] && open[d].cohorts[d] > 0)) cohorts.push(d);
    });

    /* Cohort keys appearing in the data that predate the counter — active, but
       unmeasurable. Kept so the UI can say how much of the picture they are. */
    var older = {};
    days.forEach(function (d) {
      Object.keys((open[d] || EMPTY).cohorts).forEach(function (c) {
        if (first && c < first) older[c] = true;
      });
    });

    var out = {
      open: open, sub: sub, act: act, hrv: hrv, pay: pay,
      byKind: byKind, firstDay: firstDay,
      days: days, first: first, last: last,
      hrvFirst: hrvFirst, hrvMethodFirst: hrvMethodFirst,
      payFirst: payFirst, actFirst: actFirst, tierFirst: tierFirst,
      cohorts: cohorts,
      preTracking: Object.keys(older).sort(),
      /* What this index is a slice of: the filter in force, and the platform
         totals BEFORE it was applied, so a view can show the split without a
         second pass over the report. */
      platform: letter ? PLATFORM_NAME[letter] : 'all',
      platformSplit: { open: splitOf(open), sub: splitOf(sub) },
      /* The subscribe rows as the counter sent them, kept because `rowsToMap`
         sums each day's cohorts ACROSS platforms — `sub[day].cohorts` is keyed
         by cohort date alone, and the day's `platforms` map is a separate
         total. That is the right shape for every aggregate on this view and
         the wrong one for a list of individual purchases, which has to carry
         both facts on the same line. Reading them raw also makes the list
         unfiltered by construction, which is the rule every platform-split
         thing here already follows. */
      rawSub: (report && report.sub) || [],
      subEvidence: evidenceByDay(report && report.sub, letter),
      versions: (report && report.versions) || null
    };
    /* The three original kinds are ALSO reachable generically, so a caller can
       loop over routes without special-casing the ones that happen to have
       bespoke accessors. Same objects, two names. */
    out.byKind.open = open; out.byKind.sub = sub;
    out.byKind.act = act; out.byKind.hrv = hrv; out.byKind.pay = pay;
    return out;
  }

  /* -------------------------------------------------------------- accessors */

  function openOn(ix, day) { return ix.open[day] || EMPTY; }
  function subOn(ix, day) { return ix.sub[day] || EMPTY; }
  function actOn(ix, day) { return (ix.act && ix.act[day]) || EMPTY; }
  function activeOn(ix, day) { return openOn(ix, day).total; }
  function countOn(ix, day, cohort) { return openOn(ix, day).cohorts[cohort] || 0; }
  function subCountOn(ix, day, cohort) { return subOn(ix, day).cohorts[cohort] || 0; }
  function purchasesOn(ix, day) { return subOn(ix, day).total; }
  /** `{ V, S }` sales on `day` by how they were known (see `evidenceByDay`). */
  function saleEvidenceOn(ix, day) {
    var e = ix && ix.subEvidence && ix.subEvidence[day];
    return { V: e ? e.V : 0, S: e ? e.S : 0 };
  }
  /** First readings saved on `day`, by installs of any cohort. */
  function activationsOn(ix, day) { return actOn(ix, day).total; }
  function actCountOn(ix, day, cohort) { return actOn(ix, day).cohorts[cohort] || 0; }
  /** One day's FIRST-reading capture-method split, `{ W, G, B, F, '?' }`. */
  function methodsOn(ix, day) { return actOn(ix, day).methods || {}; }
  /** Pool a per-day split over a set of days. Shared by both counters, since
   *  the shape is the same and only the row it is read off differs. */
  function poolMethods(read, ix, days) {
    var out = {};
    (days || []).forEach(function (d) {
      var m = read(ix, d);
      Object.keys(m).forEach(function (k) { out[k] = (out[k] || 0) + m[k]; });
    });
    return out;
  }
  /** The same split pooled over a set of days. */
  function methodsOver(ix, days) { return poolMethods(methodsOn, ix, days); }
  /** The platform split of activations, always unfiltered — the twin of
   *  `subPlatformsOn`, and read for the same reason. */
  function actPlatformsOn(ix, day) { return actOn(ix, day).platforms || {}; }

  /* ------------------------------------------------------------ measuring */

  function hrvOn(ix, day) { return (ix.hrv && ix.hrv[day]) || EMPTY; }
  /** Installs that saved a reading on `day`. One per install per day, so this
   *  counts PEOPLE on that day, exactly as `activeOn` does. */
  function readingsOn(ix, day) { return hrvOn(ix, day).total; }
  function hrvCountOn(ix, day, cohort) { return hrvOn(ix, day).cohorts[cohort] || 0; }
  /** The reading counter's platform split, always unfiltered. */
  function hrvPlatformsOn(ix, day) { return hrvOn(ix, day).platforms || {}; }
  /**
   * One day's split of WHICH SENSOR the readings were taken with.
   *
   * Read exactly as the counter is capped: one ping per install per Eastern
   * day, so a row names the sensor of that install's FIRST reading of the day,
   * not every sensor it used. A person who straps up in the morning and checks
   * on the camera at night is one strap here, and the UI says so.
   *
   * Rows written before the HRV route carried a letter pool under `?`, which is
   * why a day can be perfectly well known to the reading counter (`hrvKnown`)
   * and still have nothing to say about sensors. `hrvMethodKnown` is that
   * second gate, and it is deliberately separate: the counter's birthday and
   * the letter's birthday are different days.
   */
  function hrvMethodsOn(ix, day) { return hrvOn(ix, day).methods || {}; }
  /** The same split pooled over a set of days. */
  function hrvMethodsOver(ix, days) { return poolMethods(hrvMethodsOn, ix, days); }
  /** Did any reading on `day` name a sensor? Days before the letter shipped
   *  answer no, so the UI can stay silent rather than draw a bar of unknowns. */
  function hrvMethodKnown(ix, day) {
    var m = hrvMethodsOn(ix, day);
    return METHOD_ORDER.some(function (k) { return k !== '?' && m[k] > 0; });
  }

  /* ------------------------------------------------------------- paywall */

  function payOn(ix, day) { return (ix.pay && ix.pay[day]) || EMPTY; }

  /**
   * Installs that met the paywall on `day`.
   *
   * The third counter capped at one per install per Eastern day, and capped for
   * the same reason: uncapped it would count TAPS, and one frustrated user
   * tapping a locked range four times would read as four people meeting a wall.
   * Capped, it counts PEOPLE, which is what makes `paywallShare` a share of the
   * same population `measureShare` is a share of.
   */
  function paywallsOn(ix, day) { return payOn(ix, day).total; }
  function payCountOn(ix, day, cohort) { return payOn(ix, day).cohorts[cohort] || 0; }
  /** The paywall counter's platform split, always unfiltered. */
  function payPlatformsOn(ix, day) { return payOn(ix, day).platforms || {}; }

  /**
   * One day's split of WHICH SURFACE raised the paywall.
   *
   * Read exactly as the counter is capped: a row names the FIRST wall that
   * install met that day, not every wall it met. So this answers "what is the
   * app's front door to Pro" and emphatically not "how often is each feature
   * locked" — a surface that is always met second is invisible here, and the UI
   * must not be written as though it were a ranking of lock frequency.
   */
  function surfacesOn(ix, day) { return payOn(ix, day).surfaces || {}; }
  function surfacesOver(ix, days) { return poolMethods(surfacesOn, ix, days); }
  /** Did any paywall on `day` name a surface? */
  function paySurfaceKnown(ix, day) {
    var m = surfacesOn(ix, day);
    return SURFACE_ORDER.some(function (k) { return k !== '?' && m[k] > 0; });
  }
  /** Was the paywall counter running on `day`? The `hrvKnown` rule, again. */
  function payKnown(ix, day) { return !!(ix.payFirst && day >= ix.payFirst); }

  /**
   * The share of the installs active on `day` that met the paywall.
   *
   * The twin of `measureShare` and read the same way: both counters are capped
   * per install per Eastern day on the same boundary, so this is a share of the
   * people who were there. It is the number that says how hard the app is
   * pushing — a figure that climbs without conversion climbing is a wall people
   * are bouncing off, not a funnel.
   */
  function paywallShare(ix, day) {
    if (!payKnown(ix, day)) return null;
    var active = activeOn(ix, day);
    if (!active) return null;
    return (paywallsOn(ix, day) / active) * 100;
  }

  /* ------------------------------------------------- the generic counters

     Everything below reads ANY route by name, because past the first five they
     are all the same object: a day's rows, a letter, and a `?` bucket. Adding a
     route to the app should not mean adding a block here.

     Two things a caller must keep straight, both of which the UI states on
     screen rather than hiding:

     (1) Some routes are capped once per install per Eastern day for the WHOLE
     route (`open`, `cap`, `hrv`, `pay`, `rvw`), so their daily TOTAL is a headcount and
     their letter describes only the first event of the day. Others are capped
     per LETTER (`not`, `pot`, `see`, the three offer routes, and `log`, `use`,
     `fnd`, `rpt`, `rdg`, `mbp`), so each LETTER'S count is a headcount and the route's total
     is not. `PER_LETTER` records which, and `isHeadcount` is the question worth
     asking before dividing.

     (2) `err` carries no letter and is once per install EVER, so it is a running
     population and not a daily count at all — see `errorInstalls`. */
  var PER_LETTER = { not: 1, pot: 1, see: 1, osh: 1, odm: 1, oac: 1, log: 1, use: 1, fnd: 1, rpt: 1, rdg: 1, mbp: 1, stp: 1 };

  /** Is this route's DAILY TOTAL a count of people? */
  function isHeadcount(kind) { return !PER_LETTER[kind] && kind !== 'err'; }

  function kindOn(ix, kind, day) {
    var map = ix.byKind && ix.byKind[kind];
    return (map && map[day]) || EMPTY;
  }
  /** One day's total for a route. A headcount only where `isHeadcount` says so. */
  function eventsOn(ix, kind, day) { return kindOn(ix, kind, day).total; }
  /** One day's split by the route's own letter. */
  function slotsOn(ix, kind, day) { return kindOn(ix, kind, day).slots || {}; }
  function slotsOver(ix, kind, days) {
    return poolMethods(function (i, d) { return slotsOn(i, kind, d); }, ix, days);
  }
  /** One letter's count on one day — always a headcount, whichever cap the
   *  route uses, which is why the per-letter routes are worth reading this way
   *  and never by their total. */
  function slotOn(ix, kind, day, letter) { return slotsOn(ix, kind, day)[letter] || 0; }
  /**
   * Any route's platform split on `day`, ALWAYS unfiltered.
   *
   * The generic twin of `platformsOn` / `subPlatformsOn` / `actPlatformsOn`,
   * and unfiltered for the same reason all three are: a split is the whole
   * day's, whatever slice the number above it is. On a filtered view the parts
   * therefore will not add to the value they sit under, which is what
   * `storeSplitNote` in app.js exists to disclose.
   */
  function kindPlatformsOn(ix, kind, day) { return kindOn(ix, kind, day).platforms || {}; }
  /** The same split pooled over a set of days. */
  function kindPlatformsOver(ix, kind, days) {
    return poolMethods(function (i, d) { return kindPlatformsOn(i, kind, d); }, ix, days);
  }
  function slotOver(ix, kind, days, letter) {
    return (days || []).reduce(function (a, d) {
      return a + (kindKnown(ix, kind, d) ? slotOn(ix, kind, d, letter) : 0);
    }, 0);
  }

  /**
   * Was this counter running on `day`?
   *
   * The `hrvKnown` rule, generalised: every route started on the day a build
   * carrying it reached a phone, and a day before that is UNKNOWN. Reporting it
   * as zero would be a claim about people made out of a deploy date.
   */
  function kindKnown(ix, kind, day) {
    var f = ix.firstDay && ix.firstDay[kind];
    return !!(f && day >= f);
  }

  /**
   * A route's share of the installs active on `day`.
   *
   * Only meaningful for the whole-route-capped counters, so it refuses the
   * others rather than returning a number that looks like a percentage of
   * people and is not. `measureShare` and `paywallShare` are this function with
   * their own names kept for the call sites that read better that way.
   */
  function shareOfActive(ix, kind, day) {
    if (!isHeadcount(kind)) return null;
    if (!kindKnown(ix, kind, day)) return null;
    var active = activeOn(ix, day);
    if (!active) return null;
    return (eventsOn(ix, kind, day) / active) * 100;
  }

  /**
   * One letter's share of the installs active on `day` — the right ratio for a
   * per-letter route, since each letter IS a headcount there.
   */
  function slotShare(ix, kind, day, letter) {
    if (!kindKnown(ix, kind, day)) return null;
    var active = activeOn(ix, day);
    if (!active) return null;
    return (slotOn(ix, kind, day, letter) / active) * 100;
  }

  /**
   * The capture funnel: starts, completions, and the rate between them, pooled
   * over `days` and optionally narrowed to one sensor.
   *
   * The number this whole pair exists for. Five minutes is a long time to sit
   * still, and a start with no completion is the specific shape of "the app
   * asked for something the person could not give it". Per sensor it implies an
   * action; pooled it is only ever a figure to worry about.
   *
   * Both counters are capped per install per day, so this is a rate over
   * install-DAYS: of the days somebody began a reading, the share on which they
   * finished one. It can read above 100% on a day when a reading begun before
   * midnight Eastern finished after it — reported as it comes, since that drift
   * is the only thing that says the two counters disagree.
   */
  function captureFunnel(ix, days, letter) {
    var known = (days || []).filter(function (d) {
      return kindKnown(ix, 'cap', d) && kindKnown(ix, 'hrv', d);
    });
    var started = 0, done = 0;
    known.forEach(function (d) {
      started += letter ? slotOn(ix, 'cap', d, letter) : eventsOn(ix, 'cap', d);
      done += letter ? slotOn(ix, 'hrv', d, letter) : eventsOn(ix, 'hrv', d);
    });
    return {
      available: known.length > 0 && started > 0,
      started: started,
      completed: done,
      abandoned: Math.max(0, started - done),
      pct: started ? (done / started) * 100 : null,
      days: known.length,
      blind: (days || []).length - known.length
    };
  }

  /**
   * An offer's funnel: shown, dismissed, accepted, over `days`.
   *
   * `accepted` is a tap on the card's own buy button and NOT a purchase — the
   * store sheet is a separate act with its own failure modes, and `sub` is where
   * money is counted. Keeping them apart is what makes the gap between them
   * visible rather than silently folded into the offer's conversion rate, so
   * nothing here may be renamed to suggest otherwise.
   *
   * `answered` is what the two responses sum to, and it is deliberately NOT
   * assumed to be `shown`: an offer that is neither accepted nor dismissed was
   * ignored, which is a third outcome and the most common one.
   *
   * With no letter it pools the route, on the same terms and with the same
   * caveat `offerDay` carries: a per-letter route's total is not a headcount of
   * PEOPLE, and nothing may divide by it as though it were. It is legitimate
   * here because these are counts of CARDS, and "how many offers did the app
   * raise" is a question about cards.
   */
  function offerFunnel(ix, days, letter) {
    var over = function (kind) {
      if (letter) return slotOver(ix, kind, days, letter);
      return (days || []).reduce(function (a, d) {
        return a + (kindKnown(ix, kind, d) ? eventsOn(ix, kind, d) : 0);
      }, 0);
    };
    var shown = over('osh');
    var dismissed = over('odm');
    var accepted = over('oac');
    return {
      available: shown > 0,
      shown: shown,
      dismissed: dismissed,
      accepted: accepted,
      ignored: Math.max(0, shown - dismissed - accepted),
      /* `offerDay.settled`, over a window. The crossings that make a single
         day's arithmetic fail — a card raised in the evening and answered after
         midnight — cancel out inside a range and survive only at its two edges,
         so this is almost always true and is worth checking exactly because of
         that: where it is false, `ignored` is a clamp and the three outcomes do
         not add up to `shown`. Anything printing them as a partition has to
         say so. */
      settled: dismissed + accepted <= shown,
      acceptPct: shown ? (accepted / shown) * 100 : null,
      dismissPct: shown ? (dismissed / shown) * 100 : null
    };
  }

  /**
   * ONE DAY's offer outcomes, for one offer or (with no letter) for both.
   *
   * `offerFunnel` over a single day would give the same four numbers, and the
   * reason this exists separately is the caveat it carries: `ignored` is a
   * SUBTRACTION, and over one day the three counters it subtracts from each
   * other are not guaranteed to be about the same cards.
   *
   * An offer is raised on one day and answered whenever the person next picks
   * up the phone. The annual card's window is 24 hours and the founding-member
   * card's is a calendar day, so a card raised in the evening can perfectly
   * well be accepted after midnight — and that accept lands on the NEXT day's
   * row, against a `shown` it was never part of. Over a range those crossings
   * cancel out except at the two edges, which is why `offerFunnel` is the
   * figure to trust and this one is a shape.
   *
   * So `settled` says whether the day's own arithmetic held. When responses
   * outnumber the day's shows, `ignored` clamps at 0 and `settled` is false —
   * the row is still drawn, because a day on which more offers were answered
   * than raised is a real and readable thing, but nothing may print its
   * `ignored` as a finding.
   *
   * With no letter this reads the route TOTAL, which everywhere else on a
   * per-letter route is the number not to divide by. It is legitimate here
   * because nothing here divides by it: these are counts of CARDS, and the
   * question "how many offers were raised today and what became of them" is
   * about cards. It is emphatically not a headcount of people — see
   * `isHeadcount` — and no share may be computed off it.
   */
  function offerDay(ix, day, letter) {
    var read = function (kind) {
      if (!kindKnown(ix, kind, day)) return 0;
      return letter ? slotOn(ix, kind, day, letter) : eventsOn(ix, kind, day);
    };
    var shown = read('osh');
    var dismissed = read('odm');
    var accepted = read('oac');
    var answered = dismissed + accepted;
    return {
      day: day,
      known: kindKnown(ix, 'osh', day),
      shown: shown,
      dismissed: dismissed,
      accepted: accepted,
      ignored: Math.max(0, shown - answered),
      settled: answered <= shown,
      acceptPct: shown ? (accepted / shown) * 100 : null,
      /* Anything at all to draw a row for. A day with no shows but a response
         on it is exactly the midnight crossing above, and dropping it would
         hide the evidence for the caveat. */
      any: shown > 0 || answered > 0
    };
  }

  /** `offerDay` across a range, newest last, keeping only the days with
   *  something on them. */
  function offerDays(ix, days, letter) {
    return (days || []).map(function (d) { return offerDay(ix, d, letter); })
      .filter(function (r) { return r.any; });
  }

  /**
   * Installs that have reported at least one failure, cumulatively.
   *
   * The `err` route fires once per install EVER, so a day's count is new
   * installs joining that population and the running sum is the population
   * itself. It says how many phones are having a bad time and NOTHING about
   * what went wrong — there is no tag and no message in the ping, by design.
   * Diagnosis is the support dump, from the user's own device and with their
   * consent; this is only the number that says how many are worth asking for.
   */
  function errorInstalls(ix, days) {
    var total = 0, known = 0;
    (days || []).forEach(function (d) {
      if (!kindKnown(ix, 'err', d)) return;
      known += 1;
      total += eventsOn(ix, 'err', d);
    });
    return { available: known > 0, installs: total, days: known };
  }

  /* ---------------------------------------------------------------- tiers */

  /**
   * One day's split of WHAT THE PINGING INSTALLS COULD DO — `{ P, T, F, '?' }`
   * — for any counter, since every route carries the letter.
   *
   * `kind` is the counter to read it off: 'open' is the population (how today's
   * actives divide), 'hrv' is who measures, 'pay' is who meets walls. Reading a
   * tier split off the wrong counter is the easiest mistake to make here and
   * the hardest to see afterwards, which is why the caller has to name one.
   */
  function tiersOn(ix, day, kind) {
    var map = ix[kind || 'open'];
    return ((map && map[day]) || EMPTY).tiers || {};
  }
  function tiersOver(ix, days, kind) {
    return poolMethods(function (i, d) { return tiersOn(i, d, kind); }, ix, days);
  }
  /** Did any ping on `day` name a tier? Pings predating the field say `?`, and
   *  `?` is not free — see TIER_NAME. */
  function tierKnown(ix, day, kind) {
    var t = tiersOn(ix, day, kind);
    return TIER_ORDER.some(function (k) { return k !== '?' && t[k] > 0; });
  }

  /**
   * The share of one day's pings that came from a PAYING install.
   *
   * Measured against the pings that named a tier, not against the day's total:
   * a build too old to say is not a free user, and dividing by everything would
   * report a rising number every time an old build was retired. Null when
   * nothing named one, which is every day before the field shipped.
   */
  function proShare(ix, day, kind) {
    if (!tierKnown(ix, day, kind)) return null;
    var t = tiersOn(ix, day, kind);
    var named = TIER_ORDER.reduce(function (a, k) { return k === '?' ? a : a + (t[k] || 0); }, 0);
    if (!named) return null;
    return ((t.P || 0) / named) * 100;
  }

  /* --------------------------------------------------------------- builds */

  /**
   * One day's split by BUILD — `{ '1.26.0': { total, tiers }, '?': {...} }`.
   *
   * Version is the one field that is not in the cohort key, so this comes off
   * its own map and cannot be crossed with cohort age. That is the deliberate
   * trade documented in the ping lambda: the questions this answers are "has
   * the fix reached anybody" and "are the paying users on the new build", and
   * neither of them needs to know how old the install is.
   *
   * `?` is every ping from a build too old to name itself. It is a real bucket
   * and the UI must show it: adoption computed without it is the share of the
   * builds that can talk, which is not the share of anything real.
   */
  function buildsOn(ix, day, kind) {
    var map = ix[kind || 'open'];
    return ((map && map[day]) || EMPTY).builds || {};
  }
  /** The same, pooled over days, keeping the per-version tier split. */
  function buildsOver(ix, days, kind) {
    var out = {};
    (days || []).forEach(function (d) {
      var b = buildsOn(ix, d, kind);
      Object.keys(b).forEach(function (v) {
        var slot = out[v] || (out[v] = { total: 0, tiers: {} });
        slot.total += b[v].total || 0;
        Object.keys(b[v].tiers || {}).forEach(function (t) {
          slot.tiers[t] = (slot.tiers[t] || 0) + b[v].tiers[t];
        });
      });
    });
    return out;
  }
  /** Did any ping on `day` name a build? */
  function buildKnown(ix, day, kind) {
    var b = buildsOn(ix, day, kind);
    return Object.keys(b).some(function (v) { return v !== '?' && b[v].total > 0; });
  }
  /** Versions seen over `days`, newest first by ordinal compare of the parts. */
  function versionsOver(ix, days, kind) {
    var b = buildsOver(ix, days, kind);
    return Object.keys(b).sort(function (x, y) {
      if (x === '?') return 1;
      if (y === '?') return -1;
      var a = x.split('.').map(Number), c = y.split('.').map(Number);
      for (var i = 0; i < 3; i += 1) {
        if ((c[i] || 0) !== (a[i] || 0)) return (c[i] || 0) - (a[i] || 0);
      }
      return 0;
    });
  }

  /**
   * One day's reading split by SENSOR, `{ W: n, B: n, F: n, '?': n }`.
   *
   * `methodsOn`'s twin, and the reason both exist. Activation answers "how did
   * people take their FIRST reading"; this answers "what are they using now",
   * across installs of every age. There is no identifier on this endpoint, so
   * the two can never be joined per person — comparing the two MIXES is the
   * whole of what is available, and it is enough to see a sensor that starts
   * people and then stops appearing.
   *
   * Counts install-DAYS, not readings and not people: the client caps this
   * route at one per install per Eastern day, so a day on which someone
   * measured twice on different sensors is one count, under the first one.
   */
  function hrvMethodsOn(ix, day) { return hrvOn(ix, day).methods || {}; }

  /** The same split pooled over a set of days. Days before the letter shipped
   *  contribute nothing rather than a pile of '?' — see `hrvMethodKnown`. */
  function hrvMethodsOver(ix, days) {
    var out = {};
    (days || []).forEach(function (d) {
      if (!hrvMethodKnown(ix, d)) return;
      var m = hrvMethodsOn(ix, d);
      Object.keys(m).forEach(function (k) { out[k] = (out[k] || 0) + m[k]; });
    });
    return out;
  }

  /**
   * Was the reading counter naming its sensor on `day`?
   *
   * `hrvKnown` one level down. A reading row from before the letter shipped is
   * a real reading whose sensor was never asked for, and pooling those under
   * '?' would read as "we could not identify it" — a claim about the data
   * rather than about the instrument. Everything sensor-shaped returns null or
   * skips before this day, exactly as the rate cards do before `hrvFirst`.
   */
  function hrvMethodKnown(ix, day) { return !!(ix.hrvMethodFirst && day >= ix.hrvMethodFirst); }

  /**
   * The sensor mix of readings taken at install age `n`, over every cohort old
   * enough to have reached it.
   *
   * The question the two routes exist to answer together: if the camera starts
   * a third of people and appears on a tenth of week-old reading days, camera
   * starters are either leaving or moving to hardware. WHICH of those it is
   * cannot be told apart here — that would need an identifier — and any reading
   * of this chart has to say so.
   */
  function hrvMethodsAt(ix, cohorts, n) {
    var out = {}, eligible = 0, blind = 0, total = 0;
    (cohorts || []).forEach(function (c) {
      if (!isMature(ix, c, n)) return;
      var day = addDays(c, n);
      // Not a zero: this cohort's day N happened before the letter shipped, so
      // its sensor mix is unknown and stays out of both sides. The same rule
      // `measuringAt` runs one level up.
      if (!hrvMethodKnown(ix, day)) { blind += 1; return; }
      var m = (hrvOn(ix, day).cohortMethods || {})[c];
      if (!m) return;
      Object.keys(m).forEach(function (k) { out[k] = (out[k] || 0) + m[k]; total += m[k]; });
      eligible += 1;
    });
    return {
      day: n, methods: out, total: total,
      cohorts: eligible, blind: blind, available: total > 0
    };
  }

  /**
   * The age curve of that mix, 0..maxN, with the empty tail trimmed.
   *
   * Unlike `measuringCurve` an empty age does NOT stop the sweep. That one is
   * a RATE over whole cohorts, so the first age nobody can answer for is the
   * end of what is knowable; this is a mix of the reading-days that happen to
   * exist, and a young counter leaves ages with nothing scattered right through
   * the middle — a cohort can measure at age 1, be too young for 2 through 6,
   * and its older sibling turn up again at 7. Stopping at the first gap would
   * cut the sweep off exactly where the interesting comparison starts, so the
   * whole bounded range is swept and only the trailing empties are dropped.
   */
  function hrvMethodCurve(ix, cohorts, maxN) {
    var out = [];
    for (var n = 0; n <= (maxN === undefined ? 30 : maxN); n++) out.push(hrvMethodsAt(ix, cohorts, n));
    while (out.length && !out[out.length - 1].available) out.pop();
    return out;
  }

  /**
   * Was the reading counter running on `day`?
   *
   * A day before it shipped has no rows, and reporting that as "0% of actives
   * measured" is the counter-level version of calling an immature cohort
   * churned. Every rate below returns null instead, and the UI says so.
   */
  function hrvKnown(ix, day) { return !!(ix.hrvFirst && day >= ix.hrvFirst); }

  /** Was the activation counter running on `day`? The `hrvKnown` rule again,
   *  and it exists for `dayRecord` — see `actFirst`. */
  function actKnown(ix, day) { return !!(ix.actFirst && day >= ix.actFirst); }

  /**
   * The share of the installs active on `day` that took a reading.
   *
   * The one genuine share-of-people ratio on this page. Both counters are
   * capped at one per install per Eastern day by the same client rule and
   * bucketed on the same boundary, so the numerator's population is a SUBSET of
   * the denominator's rather than a different measurement of it.
   *
   * It can still exceed 100%, and that is information rather than a bug: a
   * reading saved just after midnight Eastern by a phone whose open ping landed
   * before it, or an install that measured on a launch whose open ping was lost
   * offline, both put a reading in a day without its open. Reported as it comes
   * out — clamping it would hide the only signal that says the two counters
   * have drifted.
   */
  function measureShare(ix, day) {
    if (!hrvKnown(ix, day)) return null;
    var active = activeOn(ix, day);
    if (!active) return null;
    return (readingsOn(ix, day) / active) * 100;
  }

  /**
   * `measureShare` split by whether the install was on its FIRST RUN that day
   * or coming back.
   *
   * TWO RATES, NOT A PARTITION. Everything else on this page that splits a
   * count divides it into parts that add back up to it; these two do not, and a
   * caller that prints them like a store split is stating something false. Each
   * is its own share of its own population — of the day's first runs, how many
   * measured; of the day's returners, how many measured — and the two
   * denominators are the halves of `activeOn` that `newOn` and `returningOn`
   * already name.
   *
   * It is the one cut of the measuring rate that says whether the onboarding
   * works, because the pooled figure cannot: a day heavy with installs and a
   * day heavy with regulars produce the same number for opposite reasons, and
   * the ratio between these two IS the gap the wizard's first reading is meant
   * to close.
   *
   * The reading rows carry the same cohort key the open rows do, so the
   * numerator splits on exactly the fact the denominator splits on — no second
   * source, no attribution. A day's readings by first-run installs are the ones
   * whose cohort is the day itself; the rest came back for them.
   *
   * Either side can be null and it means "nobody of that kind was here", never
   * 0%: a day with no installs at all has no first-run rate to report, the same
   * "unknown is not zero" rule `hrvKnown` applies one level up. And either side
   * can exceed 100% for the reason `measureShare` can, so neither is clamped.
   */
  function measureShareSplit(ix, day) {
    if (!hrvKnown(ix, day)) return null;
    var freshOf = newOn(ix, day);
    var freshDid = hrvCountOn(ix, day, day);
    var backOf = returningOn(ix, day);
    /* The returning half is the remainder, deliberately: it is every reading
       that day minus the ones its own first-run installs took, so a reading
       from a cohort the open rows never saw still lands somewhere rather than
       being dropped for failing to match a known cohort. */
    var backDid = Math.max(0, readingsOn(ix, day) - freshDid);
    return {
      fresh: { did: freshDid, of: freshOf, pct: freshOf ? (freshDid / freshOf) * 100 : null },
      returning: { did: backDid, of: backOf, pct: backOf ? (backDid / backOf) * 100 : null },
      available: freshOf > 0 || backOf > 0
    };
  }

  /**
   * The same share pooled over a set of days.
   *
   * Pooled as install-DAYS, not as people: the denominator is every (install,
   * day) pair on which the app was opened and the numerator is the pairs that
   * also carried a reading. That is a legitimate rate over a window even though
   * neither total is a headcount — it is "on what fraction of the days somebody
   * showed up did they measure", which is the habit question. It is NOT weekly
   * actives and must never be printed as one.
   *
   * Days before the counter shipped are excluded from both sides and counted in
   * `blind`, so a window that straddles the release reports on the part of
   * itself it can see and says how much of it that was.
   */
  function measureRate(ix, days) {
    var readings = 0, active = 0, counted = 0, blind = 0;
    (days || []).forEach(function (d) {
      if (!hrvKnown(ix, d)) { blind += 1; return; }
      readings += readingsOn(ix, d);
      active += activeOn(ix, d);
      counted += 1;
    });
    return {
      readings: readings, active: active,
      pct: active ? (readings / active) * 100 : null,
      days: counted, blind: blind, available: counted > 0 && active > 0
    };
  }

  /**
   * Measuring at day N over a set of cohorts: the share of a cohort that saved
   * a reading on its own day N.
   *
   * `retentionAt`'s twin, and read against it — retention is the share that
   * opened the app, this is the share that used it. The gap between the two
   * curves is the app being opened without being used, which is the number a
   * habit product lives or dies on and which nothing else here can see.
   *
   * Two exclusions, both "we cannot know" rather than "nobody did": a cohort
   * too young for day N (`immature`, the same rule retention runs), and a
   * cohort whose day N fell before the reading counter shipped (`blind`).
   * Neither is counted as a zero.
   */
  function measuringAt(ix, cohorts, n) {
    var did = 0, of = 0, eligible = 0, immature = 0, blind = 0;
    (cohorts || []).forEach(function (c) {
      if (!isMature(ix, c, n)) { immature += 1; return; }
      var day = addDays(c, n);
      if (!hrvKnown(ix, day)) { blind += 1; return; }
      var size = cohortSize(ix, c);
      if (!size) return;
      did += hrvCountOn(ix, day, c);
      of += size;
      eligible += 1;
    });
    return {
      day: n, kept: did, of: of,
      pct: of ? (did / of) * 100 : null,
      cohorts: eligible, immature: immature, blind: blind,
      small: of > 0 && of < SMALL_COHORT,
      available: eligible > 0
    };
  }

  /** Measuring at every day 0..maxN, stopping where nothing is knowable. */
  function measuringCurve(ix, cohorts, maxN) {
    var out = [];
    for (var n = 0; n <= (maxN === undefined ? 90 : maxN); n++) {
      var r = measuringAt(ix, cohorts, n);
      if (!r.available) break;
      out.push(r);
    }
    return out;
  }

  /* ------------------------------------------------------------- records

     "Is this the best number we have ever had?" — one question, answered in one
     place, for any day series a caller can express as a function. Adding a
     record to a tile is a row at the call site, never a comparison written out
     there. */

  /**
   * How much history a record needs before the word "ever" is honest.
   *
   * A fortnight, and the number is not arbitrary: traffic here swings by a
   * third between a Sunday and a Wednesday (see `dayDeltas` in app.js), so two
   * weeks is the shortest window holding two of every weekday. Below it a
   * counter's own first days would all be records — the third day a route ever
   * ran is the best day it ever had, trivially and uselessly.
   */
  var RECORD_MIN_DAYS = 14;

  /**
   * Is `day` the highest this series has ever been?
   *
   * `read(ix, d)` is the series and `opts.comparable(ix, d)` is the one gate:
   * whether a day can be put beside the others at all. It carries two jobs on
   * purpose, because they are the same question — a day before the counter
   * shipped is not comparable, and neither is a day whose denominator is too
   * small to divide by. Both would otherwise be read as a low number, and a
   * history full of false lows hands the badge to an ordinary day.
   *
   * The rules, each of which exists because its absence makes the badge lie:
   *
   * — ALL TIME IS ALL TIME, not this range. The sweep is over `ix.days`, the
   *   whole index, and the date range on screen does not enter into it. Scoped
   *   to the range, a seven-day view would call most of its days records.
   *
   * — THE PLATFORM FILTER DOES SCOPE IT, because `ix` is already that slice.
   *   The badge has to be about the same population as the number wearing it,
   *   so on an iOS view it means the best iOS day, which is a real claim.
   *
   * — EVERY OTHER DAY, not just the earlier ones. The tiles show the newest day
   *   and for that day the two are identical, but "no other day was higher" is
   *   true whichever day is being shown, where "was a record when it happened"
   *   is a weaker claim wearing the same word.
   *
   * — STRICTLY GREATER, so a tie is not a record. A plateau would otherwise tag
   *   every day of itself and the badge would stop meaning anything; the first
   *   day to reach the height keeps it.
   *
   * — NOT ON NOTHING. A series that has never moved sits at zero on every day,
   *   and zero is not a record however long it has been the maximum.
   *
   * — ENOUGH HISTORY, or no claim: `RECORD_MIN_DAYS` comparable days besides
   *   this one. `days` is returned so a caller can say why it is silent.
   *
   * A partial day can hold a record and that is deliberate, not an oversight.
   * The newest day is still running, so its number can only grow — a day that
   * is already above every complete day is genuinely above them, and the tag
   * can never have to be taken back.
   */
  function dayRecord(ix, day, read, opts) {
    opts = opts || {};
    var ok = opts.comparable || function () { return true; };
    var minDays = opts.minDays === undefined ? RECORD_MIN_DAYS : opts.minDays;
    var num = function (v) {
      return (v === null || v === undefined || !isFinite(v)) ? null : v;
    };
    if (!day || !ok(ix, day)) return null;
    var value = num(read(ix, day));
    if (value === null) return null;

    var best = null, bestDay = null, against = 0;
    (ix.days || []).forEach(function (d) {
      if (d === day || !ok(ix, d)) return;
      var v = num(read(ix, d));
      if (v === null) return;
      against += 1;
      if (best === null || v > best) { best = v; bestDay = d; }
    });

    return {
      value: value,
      best: best, bestDay: bestDay,
      days: against,
      enough: against >= minDays,
      isRecord: against >= minDays && value > 0 && best !== null && value > best
    };
  }

  /** One day's platform split, `{ I: n, A: n, U: n }`, ALWAYS unfiltered. */
  function platformsOn(ix, day) { return (ix.open[day] || EMPTY).platforms || {}; }

  /** The same split for SUBSCRIBE pings: a purchase carries the buyer's store
   *  in the very same cohort key an open ping does, so "which store paid" needs
   *  no second source. Also ALWAYS unfiltered, for the same reason. */
  function subPlatformsOn(ix, day) { return (ix.sub[day] || EMPTY).platforms || {}; }

  /** One day's FIRST-RUN platform split, `{ I: n, A: n, U: n }`. Unfiltered,
   *  exactly like `platformsOn` — this is the split of `newOn`. */
  function newPlatformsOn(ix, day) { return (ix.open[day] || EMPTY).fresh || {}; }

  /** Pooled platform split over a set of days, `{ I: n, A: n, U: n }`. */
  function platformsOver(ix, days, fn) {
    var out = {};
    (days || []).forEach(function (d) {
      var p = fn(ix, d);
      Object.keys(p).forEach(function (k) { out[k] = (out[k] || 0) + p[k]; });
    });
    return out;
  }
  function purchasePlatformsOver(ix, days) { return platformsOver(ix, days, subPlatformsOn); }
  function newPlatformsOver(ix, days) { return platformsOver(ix, days, newPlatformsOn); }

  /** How much of a filtered day's count carries no store. 0 when unfiltered. */
  function unattributedOn(ix, day) { return (ix.open[day] || EMPTY).unattributed || 0; }

  /** A cohort's size: how many installs opened the app on their own first day. */
  function cohortSize(ix, cohort) { return countOn(ix, cohort, cohort); }

  /** Installs whose cohort is not today — i.e. someone coming back. */
  function returningOn(ix, day) {
    return Math.max(0, activeOn(ix, day) - countOn(ix, day, day));
  }
  function newOn(ix, day) { return countOn(ix, day, day); }
  /** First runs pooled over a set of days: the range's installs. */
  function newOver(ix, days) {
    return (days || []).reduce(function (a, d) { return a + newOn(ix, d); }, 0);
  }

  /** How old a cohort is as of the newest day we have. */
  function maturity(ix, cohort) { return ix.last ? ageDays(cohort, ix.last) : 0; }
  /** Has this cohort lived long enough for day N to exist? */
  function isMature(ix, cohort, n) { return maturity(ix, cohort) >= n; }

  /* ------------------------------------------------------------- retention */

  /**
   * Retention at day N over a set of cohorts.
   *
   * Cohorts too young for day N are EXCLUDED from the denominator, not counted
   * as churned — that is the difference between "we don't know yet" and "they
   * left", and conflating them is the most common way a retention chart lies.
   * The result says how many cohorts were eligible and how many were skipped,
   * so the UI can show "over 6 cohorts (3 too young)" instead of a bare number.
   */
  function retentionAt(ix, cohorts, n) {
    var kept = 0, of = 0, eligible = 0, immature = 0;
    (cohorts || []).forEach(function (c) {
      if (!isMature(ix, c, n)) { immature += 1; return; }
      var size = cohortSize(ix, c);
      if (!size) return;
      kept += countOn(ix, addDays(c, n), c);
      of += size;
      eligible += 1;
    });
    return {
      day: n,
      kept: kept,
      of: of,
      pct: of ? (kept / of) * 100 : null,
      cohorts: eligible,
      immature: immature,
      small: of > 0 && of < SMALL_COHORT,
      available: eligible > 0
    };
  }

  /** Retention at every day 0..maxN, stopping where no cohort is old enough. */
  function curve(ix, cohorts, maxN) {
    var out = [];
    for (var n = 0; n <= (maxN === undefined ? 90 : maxN); n++) {
      var r = retentionAt(ix, cohorts, n);
      if (!r.available) break;
      out.push(r);
    }
    return out;
  }

  /* --------------------------------------------- presence: attendance vs survival
   *
   * `retentionAt` asks a NARROWER question than the one it gets read as. It
   * counts the installs from a cohort that opened the app on EXACTLY day N.
   * Somebody who opens on D2 and D5 but not D3 is counted as gone at D3 and
   * back again at D5 — so the curve is attendance, not survival, and reading it
   * as survival is the most natural mistake this page invites.
   *
   * Three symptoms, all of which look like data problems and are not:
   * a curve that goes back UP (later days collect the people who skipped an
   * earlier one), single-cohort rows that flicker 0, 2, 0, 0, 2, and a number
   * that moves when the app gets more habit-forming WITHOUT retaining one extra
   * person — open five days a week instead of two and day-N attendance more
   * than doubles over the same survivors.
   *
   * The fix is a WINDOW instead of a day. Over days N..N+6 a cohort's busiest
   * single day is a FLOOR on how many of it were still alive that week: every
   * one of those installs existed, and any who only opened on a different day
   * are missed, never invented. That is `peakOver`'s rule (rule 1 in this
   * file's header) applied per cohort and per age rather than per date.
   *
   * The two numbers together decompose the thing neither can answer alone:
   *
   *   alive      = busiest day in the window      -> how many are still here
   *   dayShare   = every install-day in it        -> how much the app is used
   *   intensity  = dayShare / alive               -> how often an alive install opens
   *
   * A release that RETAINS more people moves `alive`. One that makes the same
   * people open more often moves `intensity`. Both are good and they are not
   * the same outcome, and `retentionAt` alone reports either as the other.
   *
   * MATURITY IS MEASURED AT THE END OF THE WINDOW, not its start. A cohort old
   * enough for day N but not for day N+6 would contribute a truncated window,
   * whose maximum is biased downward by exactly the days it has not lived yet —
   * the same "immature is not zero" rule, one level up. Such a cohort is
   * excluded and counted in `immature`.
   */
  var PRESENCE_WINDOW = 7;

  function presenceAt(ix, cohorts, n, win) {
    var w = win || PRESENCE_WINDOW;
    var alive = 0, dayCount = 0, dayOne = 0, of = 0, eligible = 0, immature = 0;
    (cohorts || []).forEach(function (c) {
      // The whole window has to have happened, or the max is short by the days
      // this cohort has not lived through yet.
      if (!isMature(ix, c, n + w - 1)) { immature += 1; return; }
      var size = cohortSize(ix, c);
      if (!size) return;
      var peak = 0;
      for (var k = 0; k < w; k++) {
        var got = countOn(ix, addDays(c, n + k), c);
        dayCount += got;
        if (!k) dayOne = dayOne + got;
        if (got > peak) peak = got;
      }
      alive += peak;
      of += size;
      eligible += 1;
    });
    return {
      day: n, win: w,
      alive: alive, of: of, dayCount: dayCount, dayOne: dayOne,
      // A floor on the share of the cohort still around in this window.
      alivePct: of ? (alive / of) * 100 : null,
      /* `retentionAt(n)` over the SAME cohorts — day N alone, counted inside
         this sweep rather than fetched, because the two functions do not agree
         on which cohorts are eligible: this one needs the whole window to have
         happened and that one only needs day N, so comparing them directly
         compares different denominators and can invert the answer. Since the
         window's maximum includes day N, `alivePct >= dayOnePct` is guaranteed
         by construction rather than by hope. */
      dayOnePct: of ? (dayOne / of) * 100 : null,
      // Share of the cohort's install-DAYS in the window that carried an open.
      // Never a headcount — it is the quantity `retentionAt` reports, smoothed.
      dayPct: of ? (dayCount / (of * w)) * 100 : null,
      // Days an alive install opened, out of the window's days. Read as
      // "roughly N days a week"; null when nobody was alive to divide by.
      intensity: alive ? dayCount / (alive * w) : null,
      cohorts: eligible, immature: immature,
      small: of > 0 && of < SMALL_COHORT,
      available: eligible > 0
    };
  }

  /** Presence at every age 0..maxN, stopping where no cohort has lived through
   *  a whole window. Ends EARLIER than `curve` by (win - 1) days, which is the
   *  price of the window and is stated rather than padded. */
  function presenceCurve(ix, cohorts, maxN, win) {
    var out = [];
    for (var n = 0; n <= (maxN === undefined ? 90 : maxN); n++) {
      var r = presenceAt(ix, cohorts, n, win);
      if (!r.available) break;
      out.push(r);
    }
    return out;
  }

  /** The heatmap's columns for one cohort: a cell per milestone. */
  function milestoneRow(ix, cohort, cols) {
    var size = cohortSize(ix, cohort);
    return (cols || MILESTONES).map(function (n) {
      if (!isMature(ix, cohort, n)) return { day: n, available: false, pct: null, kept: null, of: size };
      var kept = countOn(ix, addDays(cohort, n), cohort);
      return {
        day: n, available: true, kept: kept, of: size,
        pct: size ? (kept / size) * 100 : null
      };
    });
  }

  /* ----------------------------------------------------- weekly cohorts */

  /**
   * Group daily cohorts into weeks. A week's size is the sum of its days'
   * sizes — legitimate, because each install is born exactly once, on exactly
   * one day. (Summing *activity* across days would not be.)
   */
  function weeklyCohorts(ix, cohorts) {
    var by = {};
    (cohorts || []).forEach(function (c) {
      var k = weekStart(c);
      (by[k] = by[k] || { key: k, days: [], size: 0 }).days.push(c);
      by[k].size += cohortSize(ix, c);
    });
    return Object.keys(by).sort().map(function (k) { return by[k]; });
  }

  /**
   * Retention at day N for a weekly cohort: every member day that is mature,
   * pooled. A week is only fully mature when its NEWEST day is, so a partly
   * mature week reports on the days that qualify and says so.
   */
  function weekRetentionAt(ix, week, n) {
    return retentionAt(ix, week.days, n);
  }

  /**
   * ONE age, EVERY weekly cohort, in birth order — the only shape here that
   * answers "is retention improving over time".
   *
   * The curves elsewhere cannot. A pooled curve averages every mature cohort,
   * so history drowns the present: a genuine 12% -> 20% at D3 across 250 recent
   * installs reads as 15% against 400 older ones, and reads WORSE the more
   * installs accumulate. A recent-vs-earlier split answers it only until the
   * improvement is old enough to sit on both sides of the split, at which point
   * the two lines converge and the card silently stops saying anything.
   *
   * A cohort's point never moves and never pools with another's, so a trend
   * stays a trend for as long as the app exists. Read against the release rules
   * the UI draws on it, this is the chart that says whether a release did
   * anything — the question every other view can only be argued from.
   *
   * A week is `partial` when only some of its days have lived the whole window:
   * a real answer over fewer installs, which is different from no answer, and
   * the UI is expected to mark it rather than drop it.
   */
  function presenceByWeek(ix, cohorts, n, win) {
    return weeklyCohorts(ix, cohorts).map(function (w) {
      var p = presenceAt(ix, w.days, n, win);
      return {
        key: w.key, size: w.size, days: w.days,
        day: n, win: p.win,
        alive: p.alive, of: p.of, dayOne: p.dayOne, dayCount: p.dayCount,
        alivePct: p.alivePct, dayOnePct: p.dayOnePct, intensity: p.intensity,
        cohorts: p.cohorts, immature: p.immature, small: p.small,
        partial: p.available && p.immature > 0,
        available: p.available
      };
    });
  }

  /**
   * Split cohorts at a FIXED day rather than at the median.
   *
   * The median moves. A card split on it answers "is it better than it was"
   * only until the change being asked about has aged past the midpoint, after
   * which the same installs sit on both sides and the contrast washes out — the
   * card keeps rendering, shows two identical lines, and looks like a finding of
   * "no difference" rather than a question that expired.
   *
   * A release date does not move, so the comparison it draws stays the same
   * comparison in November as it was the week it shipped. A cohort born ON the
   * day counts as RECENT: it met the release from its first launch, which is
   * the population the question is about.
   */
  function splitCohortsAt(cohorts, isoDay) {
    var earlier = [], recent = [];
    (cohorts || []).forEach(function (c) {
      if (isoDay && c >= isoDay) recent.push(c); else earlier.push(c);
    });
    return { at: isoDay || null, earlier: earlier, recent: recent };
  }

  function weekMilestones(ix, week, cols) {
    return (cols || MILESTONES).map(function (n) {
      var r = retentionAt(ix, week.days, n);
      return {
        day: n,
        available: r.available,
        pct: r.pct,
        kept: r.kept,
        of: r.of,
        partial: r.available && r.immature > 0,
        small: r.small
      };
    });
  }

  /* ------------------------------------------------------- trial survival */

  /**
   * The monetization lifecycle as a funnel of milestones, plus the one
   * transition that straddles the product boundary.
   *
   * `trialEnd` is a percentage-POINT change in retention across D14→D15,
   * computed only over cohorts mature enough for the later day, so both sides
   * of the comparison rest on the same installs.
   */
  function survival(ix, cohorts) {
    var steps = [0, 1, 7, 14, 15, 30].map(function (n) { return retentionAt(ix, cohorts, n); });
    function at(n) {
      for (var i = 0; i < steps.length; i++) if (steps[i].day === n) return steps[i];
      return null;
    }
    /* Both sides restricted to cohorts old enough for the LATER day, so the
       change isn't an artefact of a different denominator. */
    function transition(a, b) {
      var eligible = (cohorts || []).filter(function (c) { return isMature(ix, c, b); });
      var before = retentionAt(ix, eligible, a);
      var after = retentionAt(ix, eligible, b);
      if (!before.available || !after.available) return null;
      return {
        from: a, to: b, before: before, after: after,
        points: after.pct - before.pct,
        relative: before.pct ? ((after.pct - before.pct) / before.pct) * 100 : null,
        cohorts: after.cohorts
      };
    }
    return {
      steps: steps,
      trialEnd: transition(B.trialLastDay, B.firstPostTrial),
      at: at
    };
  }

  /**
   * Active installs on a day, bucketed by which side of the product boundaries
   * they are on.
   *
   * This is the honest lifecycle number, and it is deliberately usage-based.
   * Two alternatives are worse:
   *
   * - Store downloads would overcount: the trial days start on FIRST LAUNCH
   *   (the app stamps `trialStartedAt` then), so a download that never opened
   *   the app never started a trial at all.
   * - Cohort sizes (see `lifecycleNow`) only exist for cohorts we watched being
   *   born, which silently drops every install older than the counter — the
   *   most established users there are.
   *
   * Age is known for every ping, measurable cohort or not, so bucketing what
   * actually checked in covers everyone and claims nothing it cannot see.
   */
  function lifecycleActive(ix, day) {
    var d = day || ix.last;
    var abc = activeByCohort(ix, d);
    var out = { inTrial: 0, postTrial: 0, total: abc.total, day: d };
    abc.rows.forEach(function (r) {
      if (r.age <= B.trialLastDay) out.inTrial += r.count;
      else out.postTrial += r.count;
    });
    return out;
  }

  /**
   * How many installs STARTED a trial in each window — a stock count, not a
   * usage one, and only over cohorts we watched being born. Useful as context
   * beside `lifecycleActive`, never as a substitute: it cannot see installs
   * older than the counter.
   */
  function lifecycleNow(ix, cohorts) {
    var inTrial = 0, postTrial = 0;
    (cohorts || []).forEach(function (c) {
      var age = maturity(ix, c);
      var size = cohortSize(ix, c);
      if (age <= B.trialLastDay) inTrial += size;
      else postTrial += size;
    });
    return { inTrial: inTrial, postTrial: postTrial };
  }

  /* --------------------------------------------------------- monetization */

  /** Purchases bucketed by how old the install was when it bought. */
  var PURCHASE_BUCKETS = [
    { key: 'd0_7', label: 'D0–7', note: 'first week of the trial', from: 0, to: 7 },
    { key: 'd8_14', label: 'D8–14', note: 'second week, trial still running', from: 8, to: 14 },
    { key: 'd15', label: 'D15', note: 'the day the trial ends', from: 15, to: 15 },
    { key: 'd16_21', label: 'D16–21', from: 16, to: 21 },
    { key: 'd22_30', label: 'D22–30', from: 22, to: 30 },
    { key: 'd30p', label: 'D30+', from: 31, to: Infinity }
  ];

  /**
   * Every subscribe ping, one row each, newest first.
   *
   *   { day, cohort, platform, plan, count, age }
   *
   * The histogram above answers "when do people decide" and needs a population
   * to mean anything. This answers "what happened", and at the volumes a new
   * app actually has, it is the more honest of the two: three purchases in a
   * bucket chart is three bars of height one, from which nothing can be read
   * back — not which store, not who installed when, and crucially not whether
   * two of the bars are the same install counted twice.
   *
   * That last one is the reason this exists. The client cannot be de-duplicated
   * server-side (there is no identifier, by design), so a ping whose response
   * was lost is re-sent on the next foreground and counted again. It leaves a
   * signature — the SAME cohort key on two adjacent days — and that signature
   * is invisible in every aggregate on this view and obvious in a list.
   *
   * ALWAYS UNFILTERED, like every other platform-split figure here: the store
   * is one of the columns, so slicing by store first would answer the question
   * with its own premise.
   *
   * `age` is exact wherever it exists — a ping carries its own cohort date, so
   * install-to-purchase needs no denominator and works for cohorts older than
   * the counter itself. A negative age cannot happen honestly (nobody buys
   * before installing) and is reported as null rather than clamped, since it
   * means a device's clock disagreed with the server's.
   */
  function purchaseRows(ix, from, to) {
    var out = [];
    ((ix && ix.rawSub) || []).forEach(function (row) {
      if (!row || !row.day) return;
      if (from && row.day < from) return;
      if (to && row.day > to) return;
      var ev = {};
      (row.evidence || []).forEach(function (e) {
        if (!e || !e.key || (e.evidence !== 'V' && e.evidence !== 'S')) return;
        var slot = ev[e.key] || (ev[e.key] = { V: 0, S: 0 });
        slot[e.evidence] += Number(e.count) || 0;
      });
      (row.cohorts || []).forEach(function (c) {
        var n = Number(c && c.count) || 0;
        if (!(n > 0)) return;
        var age = c.cohort ? ageDays(c.cohort, row.day) : null;
        var known = (c.key && ev[c.key]) || { V: 0, S: 0 };
        out.push({
          /* How many of `count` were verified / store-only. Whatever is left
             came from a build that predates the evidence token. */
          verified: known.V,
          storeOnly: known.S,
          day: row.day,
          cohort: c.cohort || null,
          key: c.key || null,
          platform: PLATFORM_NAME[c.platform] ? c.platform : 'U',
          /* The plan, when the build sent one; null is an older build. */
          plan: PLAN_NAME[c.plan || c.slot] ? (c.plan || c.slot) : null,
          count: n,
          age: (age === null || age < 0) ? null : age
        });
      });
    });
    /* Newest arrival first, and within a day the oldest install first — a
       list read top-down is then "what happened most recently". */
    return out.sort(function (a, b) {
      if (a.day !== b.day) return a.day < b.day ? 1 : -1;
      return String(a.cohort) < String(b.cohort) ? -1 : 1;
    });
  }

  /**
   * The rows that share a cohort key with another row on an ADJACENT day —
   * the fingerprint of one install whose ping was counted, lost on the way
   * back, and re-sent on its next foreground.
   *
   * Deliberately narrow. Two purchases from the same cohort DATE are perfectly
   * ordinary once a cohort has more than one install in it, so this does not
   * flag a shared cohort on its own; it flags a shared cohort ONE DAY apart,
   * which is what the retry produces and what two independent buyers almost
   * never do. It is a suspicion, named as one in the UI, never a correction —
   * nothing here deletes or adjusts a count.
   */
  function suspectRetries(rows) {
    var flagged = {};
    (rows || []).forEach(function (a) {
      (rows || []).forEach(function (b) {
        if (a === b || !a.key || a.key !== b.key) return;
        if (Math.abs(ageDays(a.day, b.day)) === 1) { flagged[a.day + '|' + a.key] = true; }
      });
    });
    return flagged;
  }

  function purchaseAges(ix, from, to) {
    var buckets = PURCHASE_BUCKETS.map(function (b) {
      return { key: b.key, label: b.label, note: b.note, from: b.from, to: b.to, count: 0 };
    });
    var unknown = 0, total = 0;
    ix.days.forEach(function (day) {
      if (from && day < from) return;
      if (to && day > to) return;
      var cohorts = subOn(ix, day).cohorts;
      Object.keys(cohorts).forEach(function (c) {
        var n = cohorts[c];
        total += n;
        var age = ageDays(c, day);
        if (age < 0) { unknown += n; return; }
        for (var i = 0; i < buckets.length; i++) {
          if (age >= buckets[i].from && age <= buckets[i].to) { buckets[i].count += n; return; }
        }
      });
    });
    return { buckets: buckets, total: total, unknown: unknown };
  }

  /**
   * Install-to-paid conversion, restricted to cohorts old enough to have had
   * `withinDays` to decide. Anything younger is excluded — counting a cohort
   * installed yesterday as "not converted" would drag the rate down with
   * installs that simply haven't had the chance.
   */
  function conversion(ix, cohorts, withinDays) {
    var bought = 0, of = 0, eligible = 0, immature = 0;
    (cohorts || []).forEach(function (c) {
      if (withinDays !== undefined && !isMature(ix, c, withinDays)) { immature += 1; return; }
      var size = cohortSize(ix, c);
      if (!size) return;
      var limit = withinDays === undefined ? Infinity : withinDays;
      ix.days.forEach(function (day) {
        if (day < c) return;
        if (ageDays(c, day) > limit) return;
        bought += subCountOn(ix, day, c);
      });
      of += size;
      eligible += 1;
    });
    return {
      kept: bought, of: of, pct: of ? (bought / of) * 100 : null,
      cohorts: eligible, immature: immature, small: of > 0 && of < SMALL_COHORT,
      available: eligible > 0, withinDays: withinDays
    };
  }

  /**
   * Activation: the share of a cohort that ever saved a first HRV reading,
   * restricted to cohorts old enough to have had `withinDays` to get there.
   *
   * Same shape and the same immaturity rule as `conversion`, because it is the
   * same kind of claim — a one-per-install event measured against the cohort
   * that could have produced it. Kept as its own function rather than a
   * parameterised one so that the two rates can diverge without a flag: paying
   * and activating are not the same decision and will not stay the same shape.
   */
  function activation(ix, cohorts, withinDays) {
    var did = 0, of = 0, eligible = 0, immature = 0;
    (cohorts || []).forEach(function (c) {
      if (withinDays !== undefined && !isMature(ix, c, withinDays)) { immature += 1; return; }
      var size = cohortSize(ix, c);
      if (!size) return;
      var limit = withinDays === undefined ? Infinity : withinDays;
      ix.days.forEach(function (day) {
        if (day < c) return;
        if (ageDays(c, day) > limit) return;
        did += actCountOn(ix, day, c);
      });
      of += size;
      eligible += 1;
    });
    return {
      kept: did, of: of, pct: of ? (did / of) * 100 : null,
      cohorts: eligible, immature: immature, small: of > 0 && of < SMALL_COHORT,
      available: eligible > 0, withinDays: withinDays
    };
  }

  /**
   * How old an install was when it activated, in the same buckets purchases
   * use — so "when do people take their first reading" and "when do they pay"
   * are read off the same axis. Day 0 is the install day, which is where a
   * working onboarding should put nearly all of them.
   */
  function activationAges(ix) {
    var buckets = PURCHASE_BUCKETS.map(function (b) { return { label: b.label, from: b.from, to: b.to, count: 0 }; });
    var total = 0, unknown = 0;
    ix.days.forEach(function (day) {
      var cohorts = actOn(ix, day).cohorts;
      Object.keys(cohorts).forEach(function (c) {
        var n = cohorts[c];
        total += n;
        var age = ageDays(c, day);
        if (age < 0) { unknown += n; return; }
        for (var i = 0; i < buckets.length; i++) {
          if (age >= buckets[i].from && age <= buckets[i].to) { buckets[i].count += n; return; }
        }
      });
    });
    return { buckets: buckets, total: total, unknown: unknown };
  }

  /* ---------------------------------------------------- active by cohort */

  /**
   * "Of the people using the app today, when did they install?"
   *
   * Every active install appears here, INCLUDING ones older than the counter.
   * Two things are being kept apart, and conflating them loses real
   * information: an install's AGE is carried by the ping and is therefore
   * always known, while its cohort's SIZE is only known if we were counting on
   * the day it was born. So a July install pinging today is charted at its true
   * age with `measurable: false` — it just can never carry a retention
   * percentage, because there is no denominator for it and never will be.
   *
   * Rows run youngest first, which is also age order.
   */
  function activeByCohort(ix, day) {
    var cohorts = openOn(ix, day).cohorts;
    var rows = [], older = 0;
    Object.keys(cohorts).forEach(function (c) {
      var measurable = !(ix.first && c < ix.first);
      if (!measurable) older += cohorts[c];
      rows.push({
        cohort: c, count: cohorts[c], age: ageDays(c, day),
        week: weekStart(c), measurable: measurable
      });
    });
    rows.sort(function (a, b) { return a.age - b.age; });
    return { rows: rows, preTracking: older, total: activeOn(ix, day) };
  }

  /**
   * One cohort's day, read against that cohort's OWN normal.
   *
   * The bar above says how many of an install age opened the app today. It
   * cannot say whether that is a lot for them, and on counts this small the
   * answer is the whole question: three of a five-install cohort is a strong
   * day, three of a forty-install one is a quiet week. So each bar carries the
   * same day / week / average comparison the tiles do, except that every term
   * is about the SAME cohort rather than about the app.
   *
   * Two rules keep the averages honest, and both are the "months before you
   * started logging are not zeroes" rule in another costume:
   *
   *   a cohort does not exist before its own install day, so days before it
   *   are skipped rather than averaged in as zeroes — otherwise every cohort's
   *   normal would be dragged toward nothing by the history it was not alive
   *   for, and the newest cohorts, which have the least of it, would look
   *   strongest;
   *
   *   and only days the counter actually holds are counted. A day it has a row
   *   for and this cohort is absent from IS a zero — nobody from it opened the
   *   app — and counts as one.
   *
   * `days` is the view's current range. All-time sweeps `ix.days`, both
   * clamped at `day`, so a range ending in the past is never compared against
   * its own future. A term with nothing to average returns null and the UI
   * drops it, rather than printing a change from a number nobody has.
   */
  function cohortNorm(ix, cohort, day, days) {
    var has = {};
    (ix.days || []).forEach(function (d) { has[d] = true; });
    var alive = function (d) { return !!has[d] && d >= cohort && d <= day; };
    var mean = function (list) {
      var sum = 0, n = 0;
      (list || []).forEach(function (d) {
        if (!alive(d)) return;
        sum += countOn(ix, d, cohort); n++;
      });
      return n ? { avg: sum / n, days: n } : null;
    };
    var prevDay = addDays(day, -1);

    /* Its best day, and which day of its life that was. The peak is the only
       figure here that needs no comparison to be read: a cohort sitting well
       under its own best day is one that is leaving, whatever the app's
       average for that age happens to be. */
    var peak = null;
    (ix.days || []).forEach(function (d) {
      if (!alive(d)) return;
      var n = countOn(ix, d, cohort);
      if (!peak || n > peak.count) peak = { count: n, day: d, age: ageDays(cohort, d) };
    });

    /* How many installed, and how much of that is left. Null for a cohort born
       before the counter: its size was never observed and never will be, which
       is the one thing about those installs we genuinely cannot say. */
    var size = cohortSize(ix, cohort) || null;
    var now = countOn(ix, day, cohort);

    return {
      cohort: cohort, day: day, age: ageDays(cohort, day),
      now: now,
      prev: alive(prevDay) ? countOn(ix, prevDay, cohort) : null,
      range: mean(days),
      all: mean(ix.days),
      size: size,
      retained: size ? (now / size) * 100 : null,
      peak: peak
    };
  }

  /**
   * The OTHER axis of the same bar: what a day-N bar usually looks like.
   *
   * A cohort's own history says whether it is fading. It cannot say whether
   * day 2 is a strong day 2 — for that the comparison is across cohorts, at
   * the same AGE, which is the one comparison the chart's shape invites and
   * none of its numbers made. Two readings of it, and they answer different
   * questions:
   *
   *   `yesterday` is literally the bar that stood in this slot on the previous
   *   day — a DIFFERENT cohort, one day younger at the time. It is the "did
   *   this move" reading, and it is null rather than zero when no cohort was
   *   born to fill that slot, because an empty slot is not a quiet one;
   *
   *   `median` / `retention` are the app's own history at that age. The median
   *   COUNT is what the reader is looking at (bar heights), and the retention
   *   RATE is what makes cohorts of different sizes comparable at all — four
   *   of twelve and four of forty are the same bar and nothing like the same
   *   day. Both exclude the cohort being asked about, or it would be part of
   *   the normal it is being measured against.
   *
   * Every cohort counted has to have REACHED day N on or before `day`, so a
   * view of a past day never borrows from its own future.
   */
  function ageNorm(ix, age, day, exclude) {
    var prevDay = addDays(day, -1);
    var prevCohort = addDays(prevDay, -age);
    var yesterday = cohortSize(ix, prevCohort) ? countOn(ix, prevDay, prevCohort) : null;

    var counts = [], others = [];
    (ix.cohorts || []).forEach(function (c) {
      if (c === exclude) return;
      var at = addDays(c, age);
      if (at > day) return;
      if (!cohortSize(ix, c)) return;
      counts.push(countOn(ix, at, c));
      others.push(c);
    });
    counts.sort(function (a, b) { return a - b; });

    return {
      age: age, day: day,
      yesterday: yesterday,
      median: counts.length ? (counts.length % 2
        ? counts[(counts.length - 1) / 2]
        : (counts[counts.length / 2 - 1] + counts[counts.length / 2]) / 2) : null,
      cohorts: counts.length,
      retention: others.length ? retentionAt(ix, others, age) : null
    };
  }

  /**
   * Installs older than the counter, with everything we DO know about them:
   * which day they installed, how old that makes them, when they last checked
   * in and how many were active on the newest day. No percentages, because
   * their cohort size was never observed.
   */
  function preTrackingCohorts(ix) {
    var seen = {};
    ix.days.forEach(function (day) {
      var cohorts = openOn(ix, day).cohorts;
      Object.keys(cohorts).forEach(function (c) {
        if (!ix.first || c >= ix.first) return;
        var row = seen[c] || (seen[c] = { cohort: c, lastSeen: null, activeLatest: 0, peak: 0, days: 0 });
        if (cohorts[c] > 0) {
          row.lastSeen = day;
          row.days += 1;
          if (cohorts[c] > row.peak) row.peak = cohorts[c];
        }
      });
    });
    return Object.keys(seen).sort().reverse().map(function (c) {
      var row = seen[c];
      row.age = ix.last ? ageDays(c, ix.last) : 0;
      row.activeLatest = countOn(ix, ix.last, c);
      return row;
    });
  }

  /** A floor on how many distinct installs were active in a window: the
   *  busiest single day per cohort. Never a sum. */
  function peakOver(ix, cohorts, from, to) {
    var floor = 0;
    (cohorts || []).forEach(function (c) {
      var peak = 0;
      ix.days.forEach(function (day) {
        if (day < from || day > to) return;
        var n = countOn(ix, day, c);
        if (n > peak) peak = n;
      });
      floor += peak;
    });
    return floor;
  }

  /* ------------------------------------------------------------- weekday */

  /** Aggregate a per-day series by weekday (Mon..Sun). */
  function byWeekday(days, valueOf) {
    var out = [];
    for (var i = 0; i < 7; i++) out.push({ weekday: i, total: 0, days: 0, avg: 0 });
    (days || []).forEach(function (day) {
      var v = valueOf(day);
      if (v === null || v === undefined || isNaN(v)) return;
      var slot = out[weekday(day)];
      slot.total += v;
      slot.days += 1;
    });
    out.forEach(function (s) { s.avg = s.days ? s.total / s.days : null; });
    return out;
  }

  /** Retention milestone by the weekday an install was born on — the "are
   *  midweek installs better, or just more numerous?" question. */
  function retentionByInstallWeekday(ix, cohorts, n) {
    var out = [];
    for (var i = 0; i < 7; i++) out.push({ weekday: i, cohorts: [] });
    (cohorts || []).forEach(function (c) { out[weekday(c)].cohorts.push(c); });
    return out.map(function (slot) {
      var r = retentionAt(ix, slot.cohorts, n);
      r.weekday = slot.weekday;
      r.installs = slot.cohorts.reduce(function (a, c) { return a + cohortSize(ix, c); }, 0);
      return r;
    });
  }

  /* --------------------------------------------------------- store funnel */

  /** Impressions -> page views -> downloads, with each step's rate. */
  function funnel(rows) {
    var imp = 0, pv = 0, dl = 0;
    (rows || []).forEach(function (r) {
      imp += Number(r.impressions) || 0;
      pv += Number(r.pageViews) || 0;
      dl += Number(r.downloads) || 0;
    });
    return {
      impressions: imp, pageViews: pv, downloads: dl,
      impToPage: imp ? (pv / imp) * 100 : null,
      pageToDownload: pv ? (dl / pv) * 100 : null,
      impToDownload: imp ? (dl / imp) * 100 : null
    };
  }

  /* -------------------------------------------------------------- events */

  var EVENT_CATEGORIES = {
    RELEASE: {
      label: 'Release', color: '#3987e5',
      types: ['New version', 'Feature launch', 'Onboarding change', 'Paywall change', 'Bug fix']
    },
    MARKETING: {
      label: 'Marketing', color: '#d95926',
      types: ['Ad spot started', 'Ad spot stopped', 'Budget change', 'Apple Search Ads',
        'Reddit post', 'Newsletter', 'Influencer mention', 'Other marketing']
    },
    STORE: {
      label: 'App Store', color: '#c98500',
      types: ['Screenshots changed', 'Subtitle changed', 'Keywords changed', 'Description changed',
        'Pricing changed', 'Android launch']
    },
    EXTERNAL: {
      label: 'External', color: '#9085e9',
      types: ['Press coverage', 'Platform / Apple Health event', 'Competitor event', 'Other']
    }
  };

  function eventColor(ev) {
    var cat = EVENT_CATEGORIES[ev && ev.category];
    return cat ? cat.color : '#898781';
  }

  function eventsBetween(events, from, to) {
    return (events || []).filter(function (e) {
      return e && e.date && e.date >= from && e.date <= to;
    }).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  }

  /**
   * Before/after comparison around an event.
   *
   * Observational only, and the caller is expected to say so: nothing here
   * establishes that the event caused anything. The event's own day is excluded
   * from both windows — it is usually half a day of each.
   *
   * Retention is compared over cohorts BORN in each window that are mature
   * enough for the milestone; if the "after" window is too recent for D7, the
   * comparison reports unavailable rather than a misleading zero.
   *
   * `salesByDay` is the purchase ledger already sliced to the platform `ix` is
   * sliced to — `{ 'YYYY-MM-DD': { sales, revenue } }`, which is what
   * `Sales.dailyTotals()` returns. It is what money and purchase counts are read
   * from; the store's transaction is the thing to judge a release or an ad spot
   * by, and the subscribe ping (kept as its own row) fires a launch or two later,
   * so reading only the ping puts a shift in the LAG on the event's account.
   * Omit it and those rows are simply absent rather than zero.
   */
  function beforeAfter(ix, entries, event, days, salesByDay) {
    var n = days || 14;
    var before = { from: addDays(event.date, -n), to: addDays(event.date, -1) };
    var after = { from: addDays(event.date, 1), to: addDays(event.date, n) };

    function storeIn(win) {
      return funnel((entries || []).filter(function (e) {
        return e.date >= win.from && e.date <= win.to;
      }));
    }
    function daysIn(win) {
      return range(win.from, win.to).filter(function (d) { return !ix.first || d >= ix.first; });
    }
    function avgActive(win) {
      var ds = daysIn(win);
      if (!ds.length) return null;
      var sum = 0;
      ds.forEach(function (d) { sum += activeOn(ix, d); });
      return sum / ds.length;
    }
    function avgReturning(win) {
      var ds = daysIn(win);
      if (!ds.length) return null;
      var sum = 0;
      ds.forEach(function (d) { sum += returningOn(ix, d); });
      return sum / ds.length;
    }
    function cohortsIn(win) {
      return ix.cohorts.filter(function (c) { return c >= win.from && c <= win.to; });
    }
    function purchasesIn(win) {
      var sum = 0;
      daysIn(win).forEach(function (d) { sum += purchasesOn(ix, d); });
      return sum;
    }
    /* The ledger runs on its own calendar, not the ping index's: a purchase can
       predate the first ping this dashboard ever saw, so these windows are NOT
       clipped to `ix.first` the way the ping rows above are. */
    function ledgerIn(win, field) {
      if (!salesByDay) return null;
      var sum = 0;
      range(win.from, win.to).forEach(function (d) {
        var rec = salesByDay[d];
        if (rec) sum += Number(rec[field]) || 0;
      });
      return sum;
    }

    var bStore = storeIn(before), aStore = storeIn(after);
    var bDays = Math.max(1, range(before.from, before.to).length);
    var aDays = Math.max(1, range(after.from, after.to).length);

    var metrics = [
      rate('Downloads / day', bStore.downloads / bDays, aStore.downloads / aDays, 'count'),
      rate('Impressions / day', bStore.impressions / bDays, aStore.impressions / aDays, 'count'),
      rate('Impression → page', bStore.impToPage, aStore.impToPage, 'pct'),
      rate('Page → download', bStore.pageToDownload, aStore.pageToDownload, 'pct'),
      rate('Active / day', avgActive(before), avgActive(after), 'count'),
      rate('Returning / day', avgReturning(before), avgReturning(after), 'count')
    ];

    /* Purchases and money come from the ledger; the ping is kept beside them
       under its own name rather than being called "purchases" as well. Both
       windows are the same number of days, so totals are comparable without
       being averaged. */
    if (salesByDay) {
      metrics.push(rate('Purchases', ledgerIn(before, 'sales'), ledgerIn(after, 'sales'), 'count'));
      metrics.push(rate('Revenue', ledgerIn(before, 'revenue'), ledgerIn(after, 'revenue'), 'money'));
    }
    metrics.push(rate('Subscribe pings', purchasesIn(before), purchasesIn(after), 'count'));

    [1, 7, 14].forEach(function (d) {
      var b = retentionAt(ix, cohortsIn(before), d);
      var a = retentionAt(ix, cohortsIn(after), d);
      metrics.push(rate('D' + d + ' retention', b.available ? b.pct : null, a.available ? a.pct : null, 'pct', {
        beforeDetail: b, afterDetail: a
      }));
    });

    function rate(label, b, a, kind, extra) {
      var out = { label: label, before: b, after: a, kind: kind };
      if (b === null || a === null || b === undefined || a === undefined) {
        out.available = false;
      } else {
        out.available = true;
        out.delta = a - b;                                  // points for pct, units for count
        out.relative = b ? ((a - b) / b) * 100 : null;
      }
      if (extra) { out.beforeDetail = extra.beforeDetail; out.afterDetail = extra.afterDetail; }
      return out;
    }

    return { event: event, days: n, before: before, after: after, metrics: metrics };
  }

  /* --------------------------------------------------------------- faults
   *
   * The one part of the report that is not a counter.
   *
   * `errorInstalls` above reads `/ping/err`, which fires ONCE PER INSTALL EVER
   * and carries no tag: it is a population ("how many phones have had something
   * go wrong") and it is structurally unable to say what. An install that
   * hiccuped in March spent its ping and stayed silent through every bug
   * shipped since, so a release that broke Health imports for every Android
   * phone would not move that number by one.
   *
   * `/fault` is the answer to the next question. The server stores one row per
   * (day, call site, failure), holding a count and the platform / version /
   * tier splits — see sls/lambdas/ping/main.js. Everything below is grouping
   * over those rows, and it makes exactly two claims:
   *
   *   A COUNT IS INSTALL-DAYS, NOT OCCURRENCES. The client reports one per
   *   signature per install per Eastern day, so a phone stuck in a retry loop
   *   contributes 1. `installDays` is named for what it is, because "count" in
   *   a crash list is universally read as "how many crashes" and that is the
   *   one thing it is not. How many PHONES is unknowable — there is no
   *   identifier anywhere in this system — so a signature seen on 9 install-days
   *   might be 9 phones once each or one phone for 9 days, and the UI says so.
   *
   *   A VERSION SPLIT IS THE FIX. "Which build" is the first question a crash
   *   asks and the only one this data can answer sharply, because the row
   *   carries it directly rather than deriving it.
   */

  /** One fault row, normalised. Absent parts are named rather than guessed. */
  function faultRow(r) {
    return {
      key: String(r.key || ''),
      day: String(r.day || ''),
      tag: String(r.tag || 'unknown'),
      msg: String(r.msg || ''),
      fatal: !!r.fatal,
      /* Two numbers, never one. Occurrences is how many TIMES it happened;
         installs is install-days, which is how many phone-days SAW it and the
         closest thing to a phone count this system can honestly produce. */
      occurrences: Number(r.occurrences) || 0,
      installs: Number(r.installs) || 0,
      firstAt: r.firstAt || null,
      lastAt: r.lastAt || null,
      /* platforms / versions / tiers are install-days and each sums to
         `installs`; occPlatforms is occurrences and sums to `occurrences`. */
      platforms: r.platforms || {},
      versions: r.versions || {},
      tiers: r.tiers || {},
      occPlatforms: r.occPlatforms || {}
    };
  }

  /** Sum a `{ key: count }` split, honouring a platform filter where one
   *  applies. Used to decide whether a row survives the filter at all. */
  function splitTotal(map, only) {
    return Object.keys(map || {}).reduce(function (a, k) {
      return (only && k !== only) ? a : a + (Number(map[k]) || 0);
    }, 0);
  }

  function mergeSplit(into, from, only) {
    Object.keys(from || {}).forEach(function (k) {
      if (only && k !== only) return;
      into[k] = (into[k] || 0) + (Number(from[k]) || 0);
    });
  }

  /**
   * The fault rows that are FAILURES.
   *
   * The app's capture funnel rides the fault route, because it is the only one
   * that counts every occurrence by store: a reading that began (`hrv.attempt`),
   * one the app filed (`hrv.filed`) and one the user kept from a refusal
   * (`hrv.salvaged`). None of the three is something going wrong, so every
   * reader below starts from this list. The phone dashboard draws them (its
   * `captureOutcomes`); here they are only kept out of the failure counts.
   * `garmin.reading` is the same idea for the watch: one count per reading
   * that arrived from a Garmin, named by model, beside `garmin.noSignal`.
   * `ble.ppi` is an optical Polar band's beat stream starting, beside `ble.ppiFail`.
   * `ppg.signal` is one row per camera stream, by phone model (pulse share, red
   * level, exposure): a description of every stream, good or bad.
   */
  var CAPTURE_EVENT_TAGS = { 'hrv.attempt': 1, 'hrv.filed': 1, 'hrv.salvaged': 1, 'garmin.reading': 1, 'ble.ppi': 1, 'ppg.signal': 1 };
  function failuresOf(report) {
    return ((report && report.faults) || []).filter(function (raw) {
      return !(raw && CAPTURE_EVENT_TAGS[raw.tag]);
    });
  }

  /**
   * Purchases that did not become a subscription, per DOOR, by OUTCOME.
   *
   * Read off `report.offerFailures` (one row per day, door, outcome and
   * error signature; `attempts` is buy taps and the platform split sums to it).
   * The five outcomes the client reports are kept apart, because they are
   * different stories: `cancelled` is a person closing the store sheet, not a
   * failure; `failed` is the store saying no, with a code; `pending` is a
   * payment that may still clear; `unstarted` never reached the store; and
   * `timeout` got no answer in two minutes. An outcome from a newer client is
   * `unknown`, never folded into one of the five.
   *
   * The platform filter narrows `attempts` through the split. Install-days are
   * not split by platform, so they are only summed unfiltered (null otherwise).
   */
  var OFFER_FAIL_OUTCOMES = ['cancelled', 'failed', 'pending', 'unstarted', 'timeout', 'unknown'];
  var OFFER_FAIL_ORDER = ['P', 'A', 'F', 'H'];
  function offerFailureCode(r) {
    if (r.code) return r.code;
    if (r.response !== null && r.response !== undefined) return 'Play response ' + r.response + (r.sub ? ' (' + r.sub + ')' : '');
    if (r.sub) return r.sub;
    return 'no code';
  }
  function offerFailureBreakdown(report, platform, from, to) {
    var only = platformFilter(platform);
    var by = {};
    ((report && report.offerFailures) || []).forEach(function (r) {
      if (!r || !r.day) return;
      if (from && r.day < from) return;
      if (to && r.day > to) return;
      var n = only ? splitTotal(r.platforms, only) : (Number(r.attempts) || 0);
      if (!n) return;
      var L = r.offer || '?';
      var g = by[L];
      if (!g) {
        g = by[L] = { slot: L, name: OFFER_FAIL_NAME[L] || 'Unknown door (' + L + ')',
          attempts: 0, installs: only ? null : 0, outcomes: {}, codes: [] , _codes: {} };
      }
      g.attempts += n;
      if (!only) g.installs += Number(r.installs) || 0;
      var o = OFFER_FAIL_OUTCOMES.indexOf(r.outcome) >= 0 ? r.outcome : 'unknown';
      g.outcomes[o] = (g.outcomes[o] || 0) + n;
      if (o === 'failed') {
        var c = offerFailureCode(r);
        g._codes[c] = (g._codes[c] || 0) + n;
      }
    });
    return Object.keys(by).map(function (k) {
      var g = by[k];
      g.codes = Object.keys(g._codes).map(function (c) { return { code: c, attempts: g._codes[c] }; })
        .sort(function (a, b) { return b.attempts - a.attempts || (a.code < b.code ? -1 : 1); });
      delete g._codes;
      return g;
    }).sort(function (a, b) {
      var ia = OFFER_FAIL_ORDER.indexOf(a.slot), ib = OFFER_FAIL_ORDER.indexOf(b.slot);
      if (ia < 0) ia = 99;
      if (ib < 0) ib = 99;
      return ia - ib || (a.slot < b.slot ? -1 : 1);
    });
  }

  /**
   * HOW FAR the fault rows in this report reach, so a day the read never
   * returned is drawn as UNKNOWN and never as "nothing failed".
   *
   * The server's fault read used to run oldest-first and stop at 4,000 rows, so
   * a 400-day report silently ended around Nov 20 and the Failures tab drew
   * 0 crashes for every day after it. A report from a server that knows says so
   * itself (`faultCoverage`: newest-first, with `truncated` meaning OLDER days
   * are missing, or `failed`); one that does not is judged by its rows: when
   * they stop short of the range end, or there are exactly the old cap of them,
   * every day after the newest row is unknown.
   *
   * Returns { reason, firstKnown, lastKnown, source }. `reason` is null when
   * the read is complete; otherwise 'failed', 'truncated' (server), 'cap' or
   * 'stale' (client heuristic). An empty fault list with no server flag claims
   * nothing: it is a stage that has never received a fault as often as not.
   */
  var FAULT_READ_CAP = 4000;
  function faultCoverage(report, to) {
    var srv = report && report.faultCoverage;
    if (srv && typeof srv === 'object') {
      if (srv.failed) return { reason: 'failed', firstKnown: null, lastKnown: null, source: 'server' };
      if (srv.truncated && srv.oldestDay) {
        return { reason: 'truncated', firstKnown: srv.oldestDay, lastKnown: null, source: 'server', rows: srv.rows };
      }
      return { reason: null, firstKnown: null, lastKnown: null, source: 'server' };
    }
    var list = (report && report.faults) || [];
    if (!list.length) return { reason: null, firstKnown: null, lastKnown: null, source: 'none' };
    var newest = null;
    list.forEach(function (raw) {
      var d = raw && (raw.day || String(raw.key || '').slice(0, 10));
      if (d && (!newest || d > newest)) newest = d;
    });
    if (list.length >= FAULT_READ_CAP) {
      return { reason: 'cap', firstKnown: null, lastKnown: newest, source: 'client', rows: list.length };
    }
    if (to && newest && newest < to) {
      return { reason: 'stale', firstKnown: null, lastKnown: newest, source: 'client', rows: list.length };
    }
    return { reason: null, firstKnown: null, lastKnown: null, source: 'client' };
  }

  /** Was the fault read for `day` actually returned? */
  function faultDayKnown(cov, day) {
    if (!cov || !cov.reason) return true;
    if (cov.reason === 'failed') return false;
    if (cov.firstKnown && day < cov.firstKnown) return false;
    if (cov.lastKnown && day > cov.lastKnown) return false;
    return true;
  }

  /**
   * Every fault in the range, grouped by SIGNATURE — the same failure at the
   * same call site, however many days it spanned.
   *
   * Grouped rather than listed per day because a bug is a thing, not a series
   * of daily things: a list that shows "health.check timeout" nine times with a
   * different date on each is nine rows saying one fact, and the fact ("this
   * has been happening for nine days") is exactly what gets lost. `days` is the
   * span, `lastDay` is whether it is still live, and `daily` keeps the shape
   * for a sparkline.
   *
   * The platform filter narrows a row's SPLITS rather than dropping the row, so
   * "iOS" means "these failures, as iOS saw them" — and a failure that only
   * Android ever hit falls out entirely, which is the right answer and the one
   * a filtered crash list has to give. Both numbers narrow together, which is
   * what `occPlatforms` exists for: an iOS slice showing iOS install-days
   * beside everybody's occurrence count would be a made-up ratio.
   */
  function faultGroups(report, platform, from, to) {
    var only = platformFilter(platform);
    var by = {};
    failuresOf(report).forEach(function (raw) {
      var r = faultRow(raw);
      if (!r.day || !r.msg) return;
      if (from && r.day < from) return;
      if (to && r.day > to) return;
      var installs = only ? splitTotal(r.platforms, only) : r.installs;
      var occurrences = only ? splitTotal(r.occPlatforms, only) : r.occurrences;
      if (!installs && !occurrences) return;
      var sig = r.tag + '#' + r.msg + (r.fatal ? '!' : '');
      var g = by[sig];
      if (!g) {
        g = by[sig] = {
          sig: sig, tag: r.tag, msg: r.msg, fatal: r.fatal,
          installDays: 0, occurrences: 0, days: 0,
          firstDay: r.day, lastDay: r.day,
          firstAt: r.firstAt, lastAt: r.lastAt,
          platforms: {}, versions: {}, tiers: {}, daily: {}
        };
      }
      g.installDays += installs;
      g.occurrences += occurrences;
      g.days += 1;
      if (r.day < g.firstDay) g.firstDay = r.day;
      if (r.day > g.lastDay) g.lastDay = r.day;
      if (r.firstAt && (!g.firstAt || r.firstAt < g.firstAt)) g.firstAt = r.firstAt;
      if (r.lastAt && (!g.lastAt || r.lastAt > g.lastAt)) g.lastAt = r.lastAt;
      g.daily[r.day] = (g.daily[r.day] || 0) + installs;
      mergeSplit(g.platforms, r.platforms, only);
      mergeSplit(g.versions, r.versions);
      mergeSplit(g.tiers, r.tiers);
    });

    /* Ranked by how many installs it reached, then by how often. BREADTH
       first, deliberately: what decides a hotfix is how many people a failure
       happened to, and ranking by occurrences would put one phone stuck in a
       retry loop above a bug that hit everybody once. A fatal breaks a
       remaining tie — it took the app down. */
    return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) {
      if (a.installDays !== b.installDays) return b.installDays - a.installDays;
      if (a.occurrences !== b.occurrences) return b.occurrences - a.occurrences;
      if (a.lastDay !== b.lastDay) return a.lastDay < b.lastDay ? 1 : -1;
      if (a.fatal !== b.fatal) return a.fatal ? -1 : 1;
      return a.sig < b.sig ? -1 : 1;
    });
  }

  /** One day's failing installs, for a chart against opens. Install-days, so it
   *  is comparable with the open counter beside it — occurrences are not, since
   *  one phone can contribute hundreds. */
  function faultsOn(report, platform, day) {
    var only = platformFilter(platform);
    return failuresOf(report).reduce(function (a, raw) {
      var r = faultRow(raw);
      if (r.day !== day) return a;
      return a + (only ? splitTotal(r.platforms, only) : r.installs);
    }, 0);
  }

  /**
   * One day, read three ways: everything that failed, and the CRASHES on their
   * own, each with the store split underneath.
   *
   * This exists for the two cards in App usage, which have to put a number
   * beside yesterday, beside the same weekday a week back and beside the
   * range's own average — three baselines over one pass rather than three
   * sweeps of the fault table per day drawn.
   *
   * A crash is a row the app never caught: it reached the global handler and
   * took the app down in front of somebody. It is a different severity from a
   * swallowed error and is never pooled with one, which is why it is counted
   * here rather than inferred from a total.
   *
   * `installs` is install-days and `occurrences` is how many times — the two
   * numbers this data always reports together, because one phone in a retry
   * loop is one install-day and can be hundreds of occurrences. The platform
   * splits follow the same division: `platforms` is install-days (it sums to
   * `installs`) and `occPlatforms` is occurrences. A filter narrows both
   * together, never one against the other's denominator.
   */
  function faultDay(report, platform, day) {
    var only = platformFilter(platform);
    var out = {
      installs: 0, occurrences: 0, signatures: 0,
      crashInstalls: 0, crashOccurrences: 0, crashSignatures: 0,
      platforms: {}, crashPlatforms: {}
    };
    failuresOf(report).forEach(function (raw) {
      var r = faultRow(raw);
      if (r.day !== day) return;
      var installs = only ? splitTotal(r.platforms, only) : r.installs;
      var occ = only ? splitTotal(r.occPlatforms, only) : r.occurrences;
      if (!installs && !occ) return;
      out.installs += installs;
      out.occurrences += occ;
      out.signatures += 1;
      mergeSplit(out.platforms, r.platforms, only);
      if (r.fatal) {
        out.crashInstalls += installs;
        out.crashOccurrences += occ;
        out.crashSignatures += 1;
        mergeSplit(out.crashPlatforms, r.platforms, only);
      }
    });
    return out;
  }

  /** The same over a span of days, pooled. Install-days ADD across days by
   *  construction — a signature is reported at most once per install per day,
   *  so two days of one phone is two install-days and that is what the number
   *  claims to be. It is never a phone count and this is why. */
  function faultDaysOver(report, platform, days) {
    var out = {
      installs: 0, occurrences: 0, signatures: 0,
      crashInstalls: 0, crashOccurrences: 0, crashSignatures: 0,
      platforms: {}, crashPlatforms: {}
    };
    (days || []).forEach(function (d) {
      var one = faultDay(report, platform, d);
      out.installs += one.installs;
      out.occurrences += one.occurrences;
      out.signatures += one.signatures;
      out.crashInstalls += one.crashInstalls;
      out.crashOccurrences += one.crashOccurrences;
      out.crashSignatures += one.crashSignatures;
      mergeSplit(out.platforms, one.platforms);
      mergeSplit(out.crashPlatforms, one.crashPlatforms);
    });
    return out;
  }

  /** One day's crashing installs, the fatal half of `faultsOn`. */
  function crashesOn(report, platform, day) {
    return faultDay(report, platform, day).crashInstalls;
  }

  /**
   * The headline: how many distinct failures, how many install-days, how many
   * times in total, how many are fatal, and how many are NEW — first seen on
   * the range's last day.
   *
   * `fresh` is the number worth alerting on. A list of forty known failures is
   * a backlog; one that appeared this morning on the build that shipped
   * yesterday is a release going wrong, and the two look identical in a total.
   */
  /**
   * Did this failure happen in a process iOS launched in the BACKGROUND?
   *
   * The app files a native crash from a scene-less launch (HealthKit
   * background delivery, a BGTask: the path behind pacing alerts and the
   * background widget refresh) under its own tags, `native.bgCrash` /
   * `native.bgHang`; one from a process launched that way and opened LATER
   * keeps `native.crash` and ends its message "[bg launch, opened]"
   * (mobile/src/lib/diagnostics/nativeCrash.ts). Returns 'background',
   * 'opened' or null. Mirrored by `faultLaunch` in the phone dashboard's
   * lib/usage.ts; move both.
   */
  var BG_FAULT_TAGS = { 'native.bgCrash': 1, 'native.bgHang': 1 };
  function faultLaunch(g) {
    if (!g) return null;
    if (BG_FAULT_TAGS[g.tag]) return 'background';
    if (/\[bg launch, opened\]/.test(g.msg || '')) return 'opened';
    return null;
  }

  function faultSummary(groups, lastDay) {
    var out = { signatures: 0, installDays: 0, occurrences: 0, fatal: 0, fresh: 0, live: 0, bgFatal: 0 };
    (groups || []).forEach(function (g) {
      out.signatures += 1;
      out.installDays += g.installDays;
      out.occurrences += g.occurrences;
      if (g.fatal) out.fatal += 1;
      if (g.fatal && faultLaunch(g) === 'background') out.bgFatal += 1;
      if (lastDay && g.firstDay === lastDay) out.fresh += 1;
      if (lastDay && g.lastDay === lastDay) out.live += 1;
    });
    return out;
  }

  /**
   * How concentrated a failure is on one phone.
   *
   * Occurrences over install-days. It is the difference between "everybody hit
   * this once" (≈1) and "one device is in a retry loop" (hundreds), which are
   * completely different bugs that a single count cannot tell apart — and the
   * reason both numbers are always reported together.
   */
  function faultIntensity(g) {
    if (!g || !g.installDays) return null;
    return g.occurrences / g.installDays;
  }

  /**
   * Is this failure concentrated on ONE build?
   *
   * The question a crash list exists to answer. A failure spread evenly across
   * every version is the app's normal background — a flaky network, an OS quirk
   * — and one that is 95% on the newest build is a regression that shipped. The
   * share is of the reports that NAMED a version: builds too old to say so are
   * a real and separate population (`unknown`), and folding them in either
   * direction would invent the answer.
   *
   * Measured in INSTALL-DAYS, like the split it reads: weighting by occurrences
   * would let one looping phone report whichever build it happens to run as the
   * whole of a failure, which is the exact wrong answer to "should I revert".
   */
  function faultTopVersion(g) {
    var vs = (g && g.versions) || {};
    var known = 0, unknown = 0, top = null, topN = 0;
    Object.keys(vs).forEach(function (v) {
      var n = Number(vs[v]) || 0;
      if (v === '?' || v === 'unknown') { unknown += n; return; }
      known += n;
      if (n > topN) { topN = n; top = v; }
    });
    return {
      version: top,
      count: topN,
      share: known ? (topN / known) * 100 : null,
      known: known,
      unknown: unknown
    };
  }

  /* --------------------------------------------------------------- export */

  return {
    BOUNDARIES: B,
    MILESTONES: MILESTONES,
    SMALL_COHORT: SMALL_COHORT,
    EVENT_CATEGORIES: EVENT_CATEGORIES,
    PURCHASE_BUCKETS: PURCHASE_BUCKETS,

    // dates
    addDays: addDays, ageDays: ageDays, weekStart: weekStart, weekday: weekday, range: range,

    // index + accessors
    index: index, platformName: function (letter) { return PLATFORM_NAME[letter] || 'unknown'; },
    activeOn: activeOn, newOn: newOn, newOver: newOver, returningOn: returningOn,
    platformsOn: platformsOn, newPlatformsOn: newPlatformsOn, newPlatformsOver: newPlatformsOver,
    subPlatformsOn: subPlatformsOn, purchasePlatformsOver: purchasePlatformsOver,
    unattributedOn: unattributedOn,
    countOn: countOn, purchasesOn: purchasesOn, saleEvidenceOn: saleEvidenceOn, cohortSize: cohortSize,
    activationsOn: activationsOn, actCountOn: actCountOn, actPlatformsOn: actPlatformsOn,
    readingsOn: readingsOn, hrvCountOn: hrvCountOn, hrvPlatformsOn: hrvPlatformsOn,
    hrvMethodsOn: hrvMethodsOn, hrvMethodsOver: hrvMethodsOver, hrvMethodKnown: hrvMethodKnown,
    hrvKnown: hrvKnown, actKnown: actKnown,
    measureShare: measureShare, measureShareSplit: measureShareSplit,
    measureRate: measureRate,

    // records — "the best number we have ever had", for any day series
    dayRecord: dayRecord, RECORD_MIN_DAYS: RECORD_MIN_DAYS,
    measuringAt: measuringAt, measuringCurve: measuringCurve,
    methodsOn: methodsOn, methodsOver: methodsOver,
    hrvMethodsOn: hrvMethodsOn, hrvMethodsOver: hrvMethodsOver,
    hrvMethodKnown: hrvMethodKnown,
    hrvMethodsAt: hrvMethodsAt, hrvMethodCurve: hrvMethodCurve,
    methodName: function (letter) { return METHOD_NAME[letter] || 'Unknown sensor'; },
    METHOD_ORDER: METHOD_ORDER,

    // the generic counters — any route by name
    eventsOn: eventsOn, slotsOn: slotsOn, slotsOver: slotsOver,
    slotOn: slotOn, slotOver: slotOver,
    kindPlatformsOn: kindPlatformsOn, kindPlatformsOver: kindPlatformsOver,
    kindKnown: kindKnown, isHeadcount: isHeadcount,
    shareOfActive: shareOfActive, slotShare: slotShare,
    captureFunnel: captureFunnel, offerFunnel: offerFunnel,
    offerDay: offerDay, offerDays: offerDays, errorInstalls: errorInstalls,

    // faults — not a counter; see the block above `export`
    offerFailureBreakdown: offerFailureBreakdown, OFFER_FAIL_OUTCOMES: OFFER_FAIL_OUTCOMES, OFFER_FAIL_NAME: OFFER_FAIL_NAME,
    faultGroups: faultGroups, faultsOn: faultsOn, faultCoverage: faultCoverage, faultDayKnown: faultDayKnown, FAULT_READ_CAP: FAULT_READ_CAP, faultSummary: faultSummary, faultLaunch: faultLaunch,
    faultDay: faultDay, faultDaysOver: faultDaysOver, crashesOn: crashesOn,
    faultTopVersion: faultTopVersion, faultIntensity: faultIntensity,

    slotName: function (kind, letter) {
      return (SLOT_NAME[kind] && SLOT_NAME[kind][letter]) || 'Not stated';
    },
    slotOrder: function (kind) { return SLOT_ORDER[kind] || ['?']; },
    KINDS: KINDS, PER_LETTER: PER_LETTER,

    // paywall
    paywallsOn: paywallsOn, payCountOn: payCountOn, payPlatformsOn: payPlatformsOn,
    surfacesOn: surfacesOn, surfacesOver: surfacesOver, paySurfaceKnown: paySurfaceKnown,
    payKnown: payKnown, paywallShare: paywallShare,
    surfaceName: function (letter) { return SURFACE_NAME[letter] || 'Unknown surface'; },
    planName: function (letter) { return PLAN_NAME[letter] || 'Plan unknown'; },
    SURFACE_ORDER: SURFACE_ORDER, WALL_ORDER: WALL_ORDER,

    // tier + build, carried by every counter
    tiersOn: tiersOn, tiersOver: tiersOver, tierKnown: tierKnown, proShare: proShare,
    tierName: function (letter) { return TIER_NAME[letter] || 'Unknown'; },
    TIER_ORDER: TIER_ORDER,
    buildsOn: buildsOn, buildsOver: buildsOver, buildKnown: buildKnown,
    versionsOver: versionsOver,
    maturity: maturity, isMature: isMature,

    // retention
    retentionAt: retentionAt, curve: curve, milestoneRow: milestoneRow,
    presenceAt: presenceAt, presenceCurve: presenceCurve, PRESENCE_WINDOW: PRESENCE_WINDOW,
    weeklyCohorts: weeklyCohorts, weekRetentionAt: weekRetentionAt, weekMilestones: weekMilestones,
    presenceByWeek: presenceByWeek, splitCohortsAt: splitCohortsAt,

    // lifecycle + money
    survival: survival, lifecycleNow: lifecycleNow, lifecycleActive: lifecycleActive,
    purchaseAges: purchaseAges, purchaseRows: purchaseRows, suspectRetries: suspectRetries,
    conversion: conversion, activation: activation, activationAges: activationAges,

    // shape of activity
    activeByCohort: activeByCohort, cohortNorm: cohortNorm, ageNorm: ageNorm,
    preTrackingCohorts: preTrackingCohorts, peakOver: peakOver,
    byWeekday: byWeekday, retentionByInstallWeekday: retentionByInstallWeekday,

    // store + events
    funnel: funnel, eventColor: eventColor, eventsBetween: eventsBetween, beforeAfter: beforeAfter
  };
})();
