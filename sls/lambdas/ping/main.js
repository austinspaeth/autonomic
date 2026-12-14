/**
 * Cohort ping — the only endpoint the mobile app itself talks to.
 *
 * Twenty-two routes. Twenty-one public writers, no auth, no response payload, and no
 * body on any of them but the one POST:
 *
 *   GET /ping/open/D082126I   the app was opened today by an install from that cohort
 *   GET /ping/sub/D082126IY   an install from that cohort just PAID (Y yearly, M monthly,
 *                             P promo year, F founder year); no letter = an older build,
 *                             whose sub meant "found a subscription" (see below)
 *   GET /ping/rst/D082126IY   an install found a subscription that ALREADY existed
 *                             (reinstall, second phone, Restore purchases)
 *   GET /ping/lap/D082126IY   a subscription this install held has LAPSED
 *   GET /ping/act/D082126IB   an install from that cohort took its FIRST HRV reading
 *   GET /ping/cap/D082126IG   an install STARTED a reading today
 *   GET /ping/hrv/D082126IG   an install COMPLETED one today
 *   GET /ping/sav/D082126IG   an install SAVED one to its journal today (filed by the
 *                             app, kept from a refusal, or arrived from the wrist)
 *   GET /ping/pay/D082126IR   an install met the PAYWALL today
 *   GET /ping/not/D082126IM   an install turned a NOTIFICATION on today
 *   GET /ping/pot/D082126IT   an install finished a POTS capture today
 *   GET /ping/see/D082126II   an install opened a gated VIEW today
 *   GET /ping/err/D082126I    something on this install has FAILED (once, ever)
 *   GET /ping/osh/D082126IA   an OFFER was shown today
 *   GET /ping/odm/D082126IA   ...and dismissed
 *   GET /ping/oac/D082126IA   ...or accepted
 *  POST /ping/ofl/D082126IA   ...accepted, and it did NOT become a subscription
 *                             (JSON body: which way it fell through, and why)
 *   GET /ping/log/D082126IS   an install LOGGED something by hand today (S sleep,
 *                             A activity, M med, Y symptom, W water, B bowel,
 *                             P blood pressure, R resting HR)
 *   GET /ping/use/D082126IM   an install used a FEATURE (M Milestones, P protocol saved)
 *   GET /ping/fnd/D082126IR   an install opened a FINDING's deep dive (E early,
 *                             U unconfirmed, C biggest change, R correlation)
 *   GET /ping/rpt/D082126IH   an install built an AI REPORT (D data, H health, C doctor, P appointment, K crash, I impact; X/F/M/Q/L/J the same from the Report tab; A/S/E/Y a doctor PDF made)
 *   GET /ping/rvw/D082126I    the app REQUESTED the store review prompt today. Never
 *                             "shown": neither store says whether the sheet appeared,
 *                             and iOS swallows asks past three a year. No letter.
 *
 * and one route that shares the plumbing and NOT the promises: POST /ping/gvw,
 * the giveaway sign-up, which carries an email address. See ./giveaway.js.
 * POST /ping/cde is the other: an access code the user typed, answered with
 * its length in days. See ./codes.js.
 *
 * The last four are all capped per install per day PER LETTER, like `see`.
 *
 * plus ONE route that is not a ping at all:
 *
 *   GET /fault/D082126I-TP-V1.26.0?t=health.check&m=timeout+after+<n>ms&n=17&d=1
 *
 * and one reader, guarded by a shared key:
 *
 *   GET /ping/report?key=...&since=2026-08-01   the counts back out as JSON
 *
 * PHASES OF ONE THING GET THEIR OWN ROUTE; flavours of one thing share a route
 * and are told apart by the slot letter. Started/completed, and
 * shown/dismissed/accepted, are read AGAINST each other — a completion rate, an
 * offer's conversion — and a route is the one distinction no consumer can
 * accidentally pool away. A sensor, a wall, a view or an offer is a flavour, and
 * lives in the letter.
 *
 * The path segment is the install's COHORT date in D{MMDDYY} form — the day
 * that install first ran the app — followed by one letter for the platform the
 * build runs on: I for iOS, A for Android, U for unknown (which is also what a
 * missing letter means, since builds that shipped before the marker existed
 * send none). That pair is the only thing the app sends. The server stamps the
 * day it arrived, so the stored shape is "one row per day, holding a count per
 * cohort+platform" — which read as a grid is a retention matrix: of the
 * installs born on cohort C, how many opened the app on day D.
 *
 * The two READING routes carry ONE more letter, the sensor that took the
 * reading: W Apple Watch, B Bluetooth strap, F finger on the camera, G Garmin
 * watch. It rides in the same code rather than in a query parameter so there is
 * exactly one thing to decode and one string to store, and it turns the same
 * matrix into "of the installs born on cohort C, how many ever got a first
 * reading, and with what". Activation fires once per install, so its rows count
 * installs, not sessions. An unknown letter is dropped rather than refused, so
 * a new sensor can ship on the client before this endpoint learns its name —
 * it lands as "no sensor" until this file is deployed, never as a lost count.
 *
 * The HRV route is the open route's twin. Opening the app is not using it: an
 * install that launches every morning and never measures produces a healthy
 * retention curve and an empty journal, and the open counter cannot tell that
 * apart from a reading a day. Because both are capped at one per install per
 * Eastern day by the same client rule, HRV over OPEN on one day is a genuine
 * SHARE OF PEOPLE — the only ratio on this endpoint that is, which is why the
 * two are bucketed identically and why nothing may be added to one of them
 * that CHANGES WHAT A COUNT MEANS in one and not the other.
 *
 * The sensor letter is not such a thing, which is why the HRV route carries one
 * and the open route does not. It splits the KEY a count lands under, never the
 * count: a day's HRV rows still sum to one per install per Eastern day, so the
 * share of people is untouched and a consumer that ignores the letter reads
 * exactly the number it read before. What the letter cannot claim is a person's
 * whole day — the cap means it names whichever reading came FIRST — and the
 * dashboard says so rather than pretending otherwise.
 *
 * Days here are US EASTERN days, not UTC ones: these are the business's own
 * numbers and are read against its own calendar, so a ping at 8pm in New York
 * belongs to that evening rather than to tomorrow. The client dedupes against
 * the same Eastern boundary (mobile/src/lib/ping.ts holds an identical
 * `easternDay`), which is what keeps one install to one count per row.
 *
 * What this deliberately is NOT: there is no device id, no install id, no
 * session id, no IP retained, no request body, no user agent stored. Nothing
 * here can be tied back to a person or a phone, and nothing here can be
 * de-duplicated server-side either — which is why the CLIENT pings at most
 * once per Eastern day (mobile/src/store/ping.ts). One ping == one active install
 * that day. A cohort date is shared by every install from that day, so it
 * identifies a day, not a user.
 *
 * The trade this makes: counts are trusted rather than verified. Anyone can
 * curl a write URL and inflate a number. That is accepted — the alternative is
 * an identifier, which is the thing we are refusing to collect.
 *
 * ------------------------------------------------------------ subscribers
 *
 * `sub` used to fire when an install first FOUND itself entitled, which is not
 * the same event as somebody paying: a reinstall, a second phone, a Restore
 * purchases tap and a license tester's free purchase all found an entitlement,
 * and every one of them was counted and celebrated as a sale. So the one fact
 * is now three routes, because they are three different events a consumer must
 * never pool: `sub` is a purchase this install just made (the app decides that
 * from the store's own evidence — an unacknowledged Play purchase, a first
 * StoreKit transaction, or a buy tap in this session), `rst` is an existing
 * subscription arriving on this install, and `lap` is one going away, confirmed
 * on two separate Eastern days so a store that briefly answers empty is not a
 * cancellation.
 *
 * All three carry the PLAN letter, from the product id, so a ping can be
 * matched to an order in the store's own ledger. The letter is also what tells
 * the two generations of `sub` apart: a build that sends the new meaning always
 * sends a plan, and no older build ever did, so a letterless `sub` row is the
 * old, ambiguous one and is read the way it always was.
 *
 * None of this is revenue. The imported sales ledger is; these are what the
 * app REPORTED, unverified, and a curl can inflate them like any other count.
 *
 * ------------------------------------------------------------------ faults
 *
 * `/fault` is the one route here that is NOT a counter, and it lives under its
 * own path prefix so nothing reads the two the same way. Every ping above is a
 * fixed alphabet and a number that means "how many people"; a fault carries
 * TEXT — a tag naming the call site and a short redacted message — because the
 * counter it sits beside cannot say what broke and never will.
 *
 * `/ping/err` fires once per install EVER. That makes it a clean population
 * ("how many phones have had something go wrong") and permanently blind to the
 * next question: an install that hiccuped in March has spent its ping and is
 * silent through every bug shipped since, so a release that broke Health
 * imports for every Android phone would not move it by one. Both now run. The
 * counter says how many; this says WHAT, and HOW OFTEN.
 *
 * Stored by SIGNATURE rather than by event: PK `FAULT`, SK
 * `<day>#<tag>#<hash>`. One row per distinct failure per day, however many
 * phones hit it and however many times, so the table grows with the number of
 * BUGS and not with the number of crashes.
 *
 * THREE COUNTERS PER ROW, and the first two are read together or not at all:
 *
 *   `occurrences`  how many times it happened, summed from each report's `n`.
 *                  EVERY OCCURRENCE IS COUNTED — the client buffers them and a
 *                  report carries the count it accumulated, so counting and
 *                  sending are decoupled and a suppressed request never costs a
 *                  count. A per-second retry loop therefore arrives as three
 *                  requests a minute carrying all sixty of its occurrences.
 *   `installs`     install-days, moved only by a report whose client says it
 *                  owns the day for this signature (`d=1`). It is as close to
 *                  "how many phones" as a system with no identifier can get.
 *   `reports`      how many requests arrived. Diagnostic: it describes the
 *                  client's batching and nothing about the app.
 *
 * Occurrences alone cannot tell one phone in a loop from a bug everybody has;
 * install-days alone cannot tell a single glitch from a hundred-a-minute storm.
 * Neither is reported without the other, here or in the dashboard.
 *
 * THE MESSAGE IS REDACTED TWICE, on the client before it is sent and again
 * here before it is stored. Not belt and braces: the client's redaction is a
 * promise about builds we shipped, and this one is the promise about what can
 * ever be WRITTEN — a modified client, an old build, or somebody curling the
 * URL cannot put a path, an email or an id into this table. `redactFault`
 * below is the client's `redactMessage` (mobile/src/lib/errorReport.ts) again,
 * the same duplication `easternDay` already carries and for the same reason:
 * the two runtimes must agree and neither may depend on the other.
 *
 * Fault rows carry a TTL and expire after FAULT_TTL_DAYS. They are diagnostic,
 * not a historical series — nobody asks what was crashing fourteen months ago —
 * and an expiry is also what bounds the damage a prober can do, since this is
 * the one route where a request creates a ROW rather than incrementing one.
 */
const zlib = require('zlib');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, UpdateCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
const { readGiveaway, writeGiveaway } = require('./giveaway');
const { readHeardFrom, writeHeardFrom } = require('./heardFrom');
const { readReviewNote, writeReviewNote } = require('./reviewNote');
const { readCancel, writeCancel } = require('./cancel');
const { readRedeem, redeemCode } = require('./codes');

/* Instant pushes to the owner's phone for new installs, sales and crashes. */
const expoPush = require('../push/expo');

const TABLE = process.env.DYNAMO_TABLE_NAME;

/** Shared secret for the read route. Unset ⇒ the route refuses everyone, which
 *  is the right way to fail: these are the business's numbers. */
const REPORT_KEY = String(process.env.PING_REPORT_KEY || '');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

/** Cohorts older than this are rejected as junk — the app did not exist. */
const EPOCH = '2025-01-01';

/** A cohort can't be in the future; allow a day of clock skew / timezone. */
const SKEW_MS = 36 * 60 * 60 * 1000;

const KINDS = {
  open: 'OPEN', sub: 'SUB', rst: 'RST', lap: 'LAP', act: 'ACT',
  cap: 'CAP', hrv: 'HRV', sav: 'SAV',
  pay: 'PAY', not: 'NOT', pot: 'POT', see: 'SEE', err: 'ERR',
  osh: 'OSH', odm: 'ODM', oac: 'OAC', ofl: 'OFL',
  log: 'LOG', use: 'USE', fnd: 'FND', rpt: 'RPT',
  rdg: 'RDG', mbp: 'MBP', stp: 'STP', rvw: 'RVW', rvc: 'RVC',
  hdy: 'HDY', cxl: 'CXL',
};

/** The routes whose slot letter is a capture SENSOR. */
const READING_KINDS = { ACT: 1, CAP: 1, HRV: 1, SAV: 1 };

/** The routes whose slot letter is a subscription PLAN. */
const PLAN_KINDS = { SUB: 1, RST: 1, LAP: 1 };

/* ------------------------------------------------------------------ dates */

/** Platforms a ping may declare. Anything else, or nothing, reads as U. */
const PLATFORMS = { I: 'ios', A: 'android', U: 'unknown' };

/** Capture methods a READING ping may declare — the ACT and HRV routes. */
const METHODS = { W: 'watch', B: 'bluetooth', F: 'finger', G: 'garmin' };

/**
 * Locked surfaces a PAYWALL ping may declare. They ride in the same slot the
 * sensor letter uses, because a route only ever sends one alphabet: the reading
 * routes say which sensor, the paywall route says which wall, and neither can
 * be handed the other's letters (see the slot check in the handler).
 *
 * `S` is not a wall — it is the Upgrade button in Settings, tapped by somebody
 * who went LOOKING for the paywall. It is counted separately for exactly that
 * reason: a conversion rate that mixes people who walked into a lock with
 * people who went shopping is describing neither.
 */
const SURFACES = {
  R: 'progress-range',
  I: 'insights',
  P: 'pots',
  B: 'pacing',
  O: 'outlook-ai',
  M: 'metric-ai',
  N: 'insights-ai',
  // The same AI reports reached from the Report tab: one product, two doors.
  T: 'reports-ai',
  // The doctor PDFs (the Autonomic Report, the Stand Test Report), Pro.
  D: 'reports-pdf',
  // An experiment's result, opened by a free install (the Journal's "Result
  // ready" or a past experiment). Capture stays free; this is the result.
  X: 'experiment-result',
  S: 'settings',
};

/**
 * What an install could do at the instant it pinged. Every route carries it.
 * A missing letter is `?` — every ping sent before this shipped — and `?` is
 * never folded into free: "we did not ask" and "they had not paid" are
 * different facts, and only one of them is about the user.
 */
const TIERS = { F: 'free', T: 'trial', P: 'pro' };

/**
 * How a `sub` was known to be a sale, from the `-E` token newer builds send on
 * `sub`: `V` VERIFIED, a buy tap that the store then confirmed for the same
 * plan within the hour — the one sequence nothing but a purchase produces —
 * and `S` STORE-ONLY, the store marking a purchase as never processed with no
 * tap behind it (a payment that cleared long after its sheet closed, an app
 * killed mid-checkout). Counted in a map of its own on the SUB row, never in
 * the cohort key, so every existing reader of `cohorts` is untouched and a sub
 * with no token (every older build) is simply absent from it.
 */
const EVIDENCE = { V: 'verified', S: 'store' };

/**
 * The DOOR a sale came through, from the `-W` token newer builds send on `sub`:
 * the wall that raised the paywall it was bought from (the PAY route's own
 * letters), or one of the two offer cards (the OSH route's). The two alphabets
 * do not collide, so one letter says which kind of door and which one.
 *
 * `pay` says which locked thing people tap and `sub` says somebody paid, and
 * until this nothing joined them: a wall met constantly and never bought from
 * was indistinguishable from the one that sells the app. Counted in a map of
 * its own on the SUB row, never in the cohort key, exactly as `evidence` is and
 * for the same reason — every existing reader of `cohorts` is untouched, and a
 * sale with no token (an older build, or a payment with no buy tap behind it)
 * is simply absent from the map, which reads as "not known" and never as a
 * door of its own.
 */
const DOORS = { ...SURFACES, A: 'annual-offer', F: 'founder-offer', H: 'holiday-offer' };

/** Which notification was turned ON — the NOT route. Only enables are sent. */
const NOTIFY = { M: 'morning-reminder', C: 'crash-warning', P: 'pacing-alerts' };

/** Which POTS capture finished — the POT route. */
const POTS = { T: 'stand-test', E: 'episode' };

/** Which gated view was opened — the SEE route. `B` is the pacing budget
 *  tapped while locked, which opens a pitch card rather than a masked view; it
 *  shares the PAY route's letter so `see`/`pay`/`oac` read as one funnel for
 *  that surface, and its unlocked half is USE `B`. */
const VIEWS = { I: 'insights', P: 'progress', B: 'pacing', R: 'report-tab' };

/** Which offer — the OSH / ODM / OAC routes, one alphabet across all three so
 *  the three counts are directly comparable per offer. `H` is the dated Black
 *  Friday card, the one offer whose trigger is a calendar window rather than
 *  something about the user. */
const OFFERS = { A: 'annual-half-off', F: 'founding-member', H: 'holiday' };

/**
 * The OFL route speaks a WIDER alphabet than the three offer routes above it,
 * and the extra letter is deliberate.
 *
 * `osh`/`odm`/`oac` are about the two cards the app raises on its own
 * initiative, so their alphabet is exactly those two. A purchase can also fall
 * through from the ORDINARY PAYWALL, which is not an offer card: nothing shows
 * it, nothing dismisses it, and it has no `oac` to be read against. It was
 * reported by nothing at all until this letter existed, which is why a store
 * that could not sell to a whole population of Android phones moved no counter
 * for months.
 *
 * So `P` is a failure that is not an offer's failure, and the consequence for
 * a consumer is that **`ofl / oac` is only meaningful per letter, for A, F and
 * H**.
 * `P`'s denominator is `pay` (a paywall was raised), which is a different
 * route with a different cap, so the two cannot simply be divided.
 */
const OFFER_FAILS = { ...OFFERS, P: 'paywall' };

/** What was logged by hand — the LOG route. New, user-entered entries only;
 *  edits, captures and health-store imports send nothing. */
const LOGS = {
  S: 'sleep', A: 'activity', M: 'med-or-supplement', Y: 'symptom',
  W: 'water', N: 'salt', B: 'bowel-movement', P: 'blood-pressure', R: 'resting-heart-rate',
  // An experiment checked off for a day (never the undo).
  X: 'experiment-check',
};

/** Which feature was used — the USE route. The first two are not gated, which
 *  is why they are not on SEE; `B` is the pacing budget actually opened, and is
 *  on both routes split by what the tap got (see VIEWS). `U` is the budget
 *  revealed on a day the app had paused it, read against `B`. */
const FEATURES = {
  M: 'milestones-opened', P: 'protocol-saved', B: 'pacing-budget-opened', U: 'pacing-budget-unpaused', C: 'cycle-tracking-enabled', A: 'cpap-enabled',
  // Experiments: started, a fresh run after a result, ended, the past list opened.
  X: 'experiment-started', K: 'experiment-kept-testing', E: 'experiment-ended', H: 'past-experiments-opened',
  // A negative result added to the user's triggers from its deep dive.
  T: 'experiment-made-trigger',
};

/**
 * Which subscription product — the SUB / RST / LAP routes, one alphabet across
 * all three so new, restored and lapsed read against each other per plan. It is
 * the product id reduced to a letter: it names a price list, never an order.
 */
const PLANS = { Y: 'yearly', M: 'monthly', P: 'promo-yearly', F: 'founder-yearly' };

/** Which Insights finding was opened into its deep dive — the FND route. */
const FINDINGS = {
  E: 'early-signal', U: 'unconfirmed-pattern', C: 'biggest-change', R: 'correlation',
  // An experiment's result opened, by WHERE: the Insights card, the Journal's
  // "Result ready", or the past experiments list.
  X: 'experiment-insights', J: 'experiment-journal', Q: 'experiment-past',
};

/** Which AI report was built — the RPT route. Each report has one letter for
 *  the Insights sheet and one for the Report tab (lib/ping.ts `reportCode`). */
const REPORTS = {
  D: 'data-for-prompt', H: 'full-health-report', C: 'doctor-summary',
  P: 'appointment-prep', K: 'crash-analysis', I: 'impact-statement',
  X: 'report-tab-data-for-prompt', F: 'report-tab-full-health-report', M: 'report-tab-doctor-summary',
  Q: 'report-tab-appointment-prep', L: 'report-tab-crash-analysis', J: 'report-tab-impact-statement',
  // The doctor PDFs, counted when the file is made (lib/ping.ts `pdfCode`).
  A: 'pdf-autonomic-report', S: 'pdf-stand-test-report', E: 'pdf-meds-activities-report', Y: 'pdf-symptom-report',
};

/**
 * Which KIND of HRV reading completed — the RDG route. Its own route because
 * the reading routes spend their slot on the SENSOR and are capped for the
 * whole route; here each letter is its own headcount, so a day with a morning
 * baseline and a training session counts for both.
 */
const READING_TYPES = { M: 'morning-baseline', B: 'later-baseline', T: 'training' };

/**
 * What the morning baseline prompt card got — the MBP route. One card's
 * outcomes share one route, unlike the offer funnel's three: each letter is
 * capped on its own and is therefore a headcount, and the card is read as
 * S (shown) against T (took the reading), N (not today) and X (closed).
 */
const MORNING_PROMPT = { S: 'shown', T: 'take-reading', X: 'closed' };

/**
 * The strap suggestion card, raised after repeated failed readings with a weak
 * sensor — the STP route. `C` shown after camera failures, `G` after Garmin
 * failures, `T` its Amazon link tapped. Each letter capped on its own, so each
 * is a headcount and `T / (C + G)` is the card's click-through.
 */
const STRAP_CARD = { C: 'shown-camera', G: 'shown-garmin', T: 'amazon-tapped' };

/**
 * The review request card. One card's outcomes on one route, the MORNING_PROMPT
 * shape: `S` raised, then whichever answered it. Each letter is capped on its
 * own on the client, so each is a headcount and `R / S`, `N / S`, `X / S` are
 * the split of what people did with it.
 *
 * Kept apart from RVW, which counts the OS review prompt being requested: the
 * two asks are mutually exclusive on any one install, so RVW + RVC's `S` is
 * everyone who was asked at all, and the split between them is which ask.
 */
const REVIEW_CARD = { S: 'shown', R: 'review-tapped', N: 'note-tapped', X: 'dismissed' };

/**
 * "How did you hear about Autonomic?" — the HDY route. One card's outcomes,
 * the REVIEW_CARD shape: `S` raised, then ONE of the seven answers or `X`
 * closed without one. `A` is the app store, and the platform letter says
 * which (App Store on iOS, Google Play on Android). The card is raised at most once per install ever, so
 * each letter is a headcount, the answers over `S` are the response rate, and
 * the cohort key says which install day and platform each answer came from.
 */
/**
 * The cancellation survey — the CXL route. `S` the card was raised, then ONE
 * reason (E expensive / N not using it / T technical issues / A readings not
 * accurate / M missing a feature / O using another app / B feeling better /
 * R other / W rather not say) or `X` closed without one, and then what they did
 * on the follow-up card (P switched to the promo year tapped / D daily reminder
 * turned on / H emailed for help / C opened the store to cancel). Per letter,
 * so each is a headcount of installs that day. Typed words and device reports
 * ride POST /ping/cxt (./cancel.js), never this route.
 */
const CANCEL_SURVEY = {
  S: 'shown', E: 'expensive', N: 'not-using', T: 'technical', A: 'accuracy', M: 'missing-feature',
  O: 'other-app', B: 'feeling-better', R: 'other', W: 'rather-not-say', X: 'dismissed',
  P: 'promo-tapped', D: 'reminder-on', H: 'email-tapped', C: 'store-opened',
};

const HEARD_FROM = {
  S: 'shown', F: 'facebook', A: 'app-store', G: 'google-search', T: 'tiktok', I: 'instagram', E: 'reddit', D: 'doctor', R: 'friend', O: 'other', X: 'dismissed',
};

/**
 * The alphabet each route speaks, or null for the routes that carry no letter.
 *
 * Validated per route rather than globally, because the same slot means
 * different things on different routes and NOTHING on several of them. A route
 * that takes no letter must DROP one: otherwise a prober can append a character
 * to an open ping and fragment one cohort's opens across keys no consumer knows
 * to re-add, which is a silent, permanent undercount rather than a visible bad
 * row.
 */
const ALPHABET = {
  ACT: METHODS, CAP: METHODS, HRV: METHODS, SAV: METHODS,
  PAY: SURFACES, NOT: NOTIFY, POT: POTS, SEE: VIEWS,
  OSH: OFFERS, ODM: OFFERS, OAC: OFFERS, OFL: OFFER_FAILS,
  LOG: LOGS, USE: FEATURES, FND: FINDINGS, RPT: REPORTS,
  RDG: READING_TYPES, MBP: MORNING_PROMPT, STP: STRAP_CARD, RVC: REVIEW_CARD,
  HDY: HEARD_FROM, CXL: CANCEL_SURVEY,
  SUB: PLANS, RST: PLANS, LAP: PLANS,
};

/**
 * Decode one ping code into `{ iso, platform, slot, tier, version }`, or null
 * if it isn't a real date.
 *
 * The shape is a fixed-width HEAD plus optional tagged tokens:
 *
 *   D082126IG-TP-V1.26.0
 *   |  |   ||  |    |
 *   |  |   ||  |    the build
 *   |  |   ||  the tier at the instant of the ping: F free / T trial / P paid
 *   |  |   |the slot: a sensor on a reading route, a surface on the paywall one
 *   |  |   the platform: I / A / U
 *   |  the cohort, MMDDYY
 *   the marker
 *
 * Two-digit years are 20xx — this endpoint outlives neither the app nor 2099.
 * Everything after `D{MMDDYY}` is optional, and that is not politeness: builds
 * predating each field are still installed and still pinging, and every one of
 * them must land as a real count with the field absent rather than be refused.
 * An unrecognised letter is likewise dropped rather than refused, so a new
 * sensor, surface or tier can ship on the client before this endpoint learns
 * its name — it lands as "unknown", never as a lost count.
 *
 * The tokens are TAGGED rather than positional because the head cannot be
 * extended: `[A-Z]?[A-Z]?` cannot tell a missing sensor from a tier letter in
 * the sensor's place, so `D082126IP` would be ambiguous forever. A tag says
 * what a token is whatever else is present.
 */
const decodeCohort = (raw) => {
  const parts = String(raw || '').split('-');
  const m = /^D(\d{2})(\d{2})(\d{2})([A-Z])?([A-Z])?$/.exec(parts[0] || '');
  if (!m) return null;
  const [, mm, dd, yy, p, slot] = m;
  const iso = `20${yy}-${mm}-${dd}`;
  const t = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  // Round-trip guards against 02-31 and friends, which Date.parse accepts.
  if (new Date(t).toISOString().slice(0, 10) !== iso) return null;

  let tier = null;
  let version = null;
  let evidence = null;
  let door = null;
  parts.slice(1).forEach((tok) => {
    if (/^T[A-Z]$/.test(tok)) tier = TIERS[tok[1]] ? tok[1] : null;
    // A version is a map key, so it is accepted only in the one shape a human
    // can read back. Anything else is dropped, never stored as written. Up to
    // four parts: the fourth is the OTA iteration on top of the store build
    // (`2.3.0.2` is the second OTA on 2.3.0, `2.3.0.0` the store build's own).
    if (/^V\d+(\.\d+){0,3}$/.test(tok)) version = tok.slice(1);
    // How a sale was known — see EVIDENCE. Anything else is dropped.
    if (/^E[A-Z]$/.test(tok)) evidence = EVIDENCE[tok[1]] ? tok[1] : null;
    // The door a sale came through — see DOORS. Anything else is dropped.
    if (/^W[A-Z]$/.test(tok)) door = DOORS[tok[1]] ? tok[1] : null;
  });

  return { iso, platform: PLATFORMS[p] ? p : 'U', slot: slot || null, tier, version, evidence, door };
};

/**
 * The key a cohort is counted under inside a day row: MMDDYY + platform + the
 * slot letter, then `-` and the tier, e.g. `082126IG-P`.
 *
 * Platform, slot and tier live in the KEY rather than in counters of their own
 * so that every question the matrix already answers — retention, conversion,
 * day N — can also be asked per platform, per sensor and per tier, which is
 * what makes "did the people who converted measure more first" answerable at
 * all. Reads split it back apart.
 *
 * The tier hangs off a `-` rather than being a fourth fixed character because
 * keys written before it existed are 6, 7 and 8 characters long and must keep
 * decoding exactly as they always did; a delimiter says "everything before this
 * is the old key" without a length check.
 *
 * THE VERSION IS DELIBERATELY NOT HERE. This map gains one entry per distinct
 * combination that pinged that day, and cohorts accumulate forever: multiplying
 * it by the number of live builds as well walks a busy day's row toward
 * DynamoDB's 400KB item ceiling, at which point the day stops counting
 * altogether. Version is counted in `builds` below, against platform and tier
 * but not against cohort — a bounded map, and the loss is only the three-way
 * question ("pro share of the day-30 cohort on 1.26"), which nothing asks.
 */
const cohortKey = (iso, platform, slot, tier) => (
  `${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(2, 4)}${platform || 'U'}${slot || ''}`
  + (tier ? `-${tier}` : '')
);

/**
 * The key a BUILD is counted under in the same day row: platform, tier and
 * version, e.g. `I-P-1.26.0`. Bounded by (2 platforms x 3 tiers x however many
 * builds are still installed), i.e. tens of entries, not thousands.
 *
 * Missing parts are `?` rather than omitted, so this map stays a complete
 * partition of the day: every ping lands in exactly one build key and the map
 * sums to the day's total. That is what lets the dashboard say "68% of today's
 * opens came from builds too old to name themselves" instead of quietly
 * reporting 32% adoption as if the rest were on something else.
 */
const buildKey = (platform, tier, version) => (
  `${platform || 'U'}-${tier || '?'}-${version || '?'}`
);

/** Day-of-month of the `n`th Sunday of a month (1-based n, 0-based month). */
const nthSunday = (year, month, n) => {
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return 1 + ((7 - firstDow) % 7) + (n - 1) * 7;
};

/**
 * Is this instant inside US Eastern daylight time? Second Sunday of March at
 * 02:00 standard (07:00 UTC) through the first Sunday of November at 02:00
 * daylight (06:00 UTC). Spelled out rather than asked of `Intl` so that this
 * and the client's copy can't drift apart across runtimes.
 */
const isEasternDst = (ms) => {
  const year = new Date(ms).getUTCFullYear();
  return ms >= Date.UTC(year, 2, nthSunday(year, 2, 2), 7)
      && ms < Date.UTC(year, 10, nthSunday(year, 10, 1), 6);
};

/** The US Eastern calendar day of a timestamp, as YYYY-MM-DD. */
const easternDay = (nowMs) => new Date(nowMs - (isEasternDst(nowMs) ? 4 : 5) * 3600000)
  .toISOString().slice(0, 10);

const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/* ---------------------------------------------------------------- storage */

/**
 * One item per day per kind, holding every cohort's count for that day:
 *
 *   PK  PING#OPEN
 *   SK  2026-08-21
 *   {
 *     day: '2026-08-21',
 *     total: 137,
 *     cohorts: { '082126I-F': 12, '080126A-P': 4 },   // cohort x platform x slot x tier
 *     builds:  { 'I-F-1.26.0': 31, 'A-P-1.25.1': 9 }, // platform x tier x version
 *   }
 *
 * TWO maps, and the split is the whole design: `cohorts` answers everything
 * that needs an install's AGE (retention, activation, conversion by day N) and
 * `builds` answers everything about what is INSTALLED right now. Version is in
 * the second and not the first because putting it in the first multiplies a map
 * that already grows forever by the number of live builds — see `cohortKey`.
 *
 * A map rather than a list because a list has no addressable slot to increment:
 * appending would need a read-modify-write, and two phones pinging in the same
 * millisecond would lose a count. A map key is addressable, so the whole bump
 * is one atomic UpdateItem and concurrent pings never collide. Reads hand it
 * back as an array (see `report`), which is the shape a chart wants.
 *
 * The increment is `SET x = if_not_exists(x, 0) + 1` rather than the more
 * obvious `ADD x 1`: ADD only works on top-level attributes, and the per-cohort
 * counter is nested. Both are atomic; only one is legal here.
 *
 * Size: `cohorts` gains one small entry per distinct cohort+platform+slot+tier
 * seen that day, so a row grows with the app's age, and `builds` is bounded by
 * the number of builds still installed. Both stay far from DynamoDB's 400KB
 * item ceiling — which is a live constraint here and not a theoretical one,
 * since an item that hits it stops counting the day rather than failing loudly.
 */
/** The key a sale's evidence is counted under: the cohort key it was counted
 *  under, `~`, the letter — `092426AY-P~V` — so a reader can join the two. */
const evidenceKey = (cKey, evidence) => `${cKey}~${evidence}`;

/**
 * The key an OPEN is counted under in the day row's `hours` map: the US Eastern
 * hour it arrived in, the store letter, and `N` when it is a first run (an
 * install born that day) — `14I`, `09AN`. An open lands in exactly one key, so
 * the map sums to the day's total and its `N` keys to the day's installs.
 *
 * It exists for one question the day total cannot answer: "where had yesterday
 * got to by this time". An open is capped once per install per Eastern day, so
 * the hour is when that install FIRST showed up, and a running sum over the
 * hours is the day's headcount as it stood at any moment. Bounded at
 * 24 x 3 stores x 2, and only on this route: no other counter is read
 * mid-day against a whole one.
 */
const hourKey = (nowMs, platform, fresh) => (
  `${String(new Date(nowMs - (isEasternDst(nowMs) ? 4 : 5) * 3600000).getUTCHours()).padStart(2, '0')}`
  + `${platform || 'U'}${fresh ? 'N' : ''}`
);

/* WHEN a sale arrived: SUB rows keep a `times` map, cohort key -> the ISO
   instant of the latest ping counted under it. A day row only ever said how
   many, so "what time did that come in" had no answer anywhere. One instant
   per key, not a list: two sales under one key in a day is rare, and the
   later one is then the one it names. Bounded by the cohort map beside it. */
const bump = async (kind, day, cohortIso, platform, slot, tier, version, evidence, nowMs, door) => {
  const cKey = cohortKey(cohortIso, platform, slot, tier);
  const bKey = buildKey(platform, tier, version);
  const withEvidence = kind === 'SUB' && !!EVIDENCE[evidence];
  const withHours = kind === 'OPEN' && Number.isFinite(nowMs);
  const withTimes = kind === 'SUB' && Number.isFinite(nowMs);
  const withDoor = kind === 'SUB' && !!DOORS[door];
  const add = new UpdateCommand({
    TableName: TABLE,
    Key: { PK: `PING#${kind}`, SK: day },
    UpdateExpression: [
      'SET #cohorts.#c = if_not_exists(#cohorts.#c, :zero) + :one',
      '#builds.#b = if_not_exists(#builds.#b, :zero) + :one',
      ...(withEvidence ? ['#evidence.#e = if_not_exists(#evidence.#e, :zero) + :one'] : []),
      ...(withHours ? ['#hours.#h = if_not_exists(#hours.#h, :zero) + :one'] : []),
      ...(withTimes ? ['#times.#c = :now'] : []),
      ...(withDoor ? ['#doors.#w = if_not_exists(#doors.#w, :zero) + :one'] : []),
      '#total = if_not_exists(#total, :zero) + :one',
      '#day = :day',
      'entityType = :t',
    ].join(', '),
    ExpressionAttributeNames: {
      '#cohorts': 'cohorts', '#c': cKey, '#builds': 'builds', '#b': bKey,
      '#total': 'total', '#day': 'day',
      ...(withEvidence ? { '#evidence': 'evidence', '#e': evidenceKey(cKey, evidence) } : {}),
      ...(withHours ? { '#hours': 'hours', '#h': hourKey(nowMs, platform, cohortIso === day) } : {}),
      ...(withTimes ? { '#times': 'times' } : {}),
      ...(withDoor ? { '#doors': 'doors', '#w': evidenceKey(cKey, door) } : {}),
    },
    ExpressionAttributeValues: {
      ':zero': 0, ':one': 1, ':day': day, ':t': 'PING_DAY',
      ...(withTimes ? { ':now': new Date(nowMs).toISOString() } : {}),
    },
  });

  try {
    await ddb.send(add);
  } catch (err) {
    // Writing into a nested path fails while the parent map doesn't exist yet,
    // i.e. on the first ping of the day — and, for rows that predate it, on
    // every ping until `builds` (or, on the day `hours` shipped, `hours`) is
    // created. Create both maps, then redo the
    // bump. `if_not_exists` keeps that safe against another Lambda racing us
    // here — whoever loses the race leaves the winner's counts alone.
    if (err?.name !== 'ValidationException') throw err;
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { PK: `PING#${kind}`, SK: day },
      UpdateExpression: 'SET #cohorts = if_not_exists(#cohorts, :empty), #builds = if_not_exists(#builds, :empty)'
        + (withEvidence ? ', #evidence = if_not_exists(#evidence, :empty)' : '')
        + (withHours ? ', #hours = if_not_exists(#hours, :empty)' : '')
        + (withTimes ? ', #times = if_not_exists(#times, :empty)' : '')
        + (withDoor ? ', #doors = if_not_exists(#doors, :empty)' : ''),
      ExpressionAttributeNames: {
        '#cohorts': 'cohorts', '#builds': 'builds', ...(withEvidence ? { '#evidence': 'evidence' } : {}),
        ...(withHours ? { '#hours': 'hours' } : {}),
        ...(withTimes ? { '#times': 'times' } : {}),
        ...(withDoor ? { '#doors': 'doors' } : {}),
      },
      ExpressionAttributeValues: { ':empty': {} },
    }));
    await ddb.send(add);
  }
};

/**
 * Every day row of one kind from `since` onwards. SK is the ISO day, so the
 * range condition is the query and nothing is filtered client-side.
 *
 * Keys are decoded here rather than in the dashboard so that every consumer
 * agrees about what a key means, and decoded LENIENTLY: this table holds rows
 * written by every version of this file that ever ran, from 6-character keys
 * with no platform through to today's. Each field is read only if its part is
 * present, and absent parts stay null rather than being guessed — `null` and
 * `'F'` are different claims, and the dashboard is built to show the
 * difference.
 */
/* COMPACT rows (`report(since, { compact: true })`): the stored maps as they
   are, `{ day, total, c: { cohortKey: n }, b?: { buildKey: n }, e?: { "key~V": n },
   h?: { hourKey: n }, t?: { cohortKey: iso }, w?: { "key~I": n } }`.
   Every field the expanded row spells out is decoded from the keys, so the
   expanded form repeats each one per entry; for the phone dashboard, which
   decodes the keys itself, that was most of a multi-megabyte report. The
   expanded form stays the default, so the web dashboard reads it unchanged. */
const compactRow = (item) => {
  const num = (m) => Object.keys(m || {}).reduce((a, k) => {
    a[k] = Number(m[k]) || 0;
    return a;
  }, {});
  const row = { day: item.SK, total: Number(item.total) || 0, c: num(item.cohorts) };
  if (item.builds && Object.keys(item.builds).length) row.b = num(item.builds);
  if (item.evidence && Object.keys(item.evidence).length) row.e = num(item.evidence);
  if (item.hours && Object.keys(item.hours).length) row.h = num(item.hours);
  if (item.times && Object.keys(item.times).length) row.t = { ...item.times };
  if (item.doors && Object.keys(item.doors).length) row.w = num(item.doors);
  return row;
};

const readDays = async (kind, since, compact = false) => {
  const reading = !!READING_KINDS[kind];
  const rows = [];
  let ExclusiveStartKey;
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk AND SK >= :since',
      ExpressionAttributeValues: { ':pk': `PING#${kind}`, ':since': since },
      ExclusiveStartKey,
    }));
    (res.Items || []).forEach((item) => {
      if (compact) {
        rows.push(compactRow(item));
        return;
      }
      const cohorts = item.cohorts || {};
      const builds = item.builds || {};
      const evidence = item.evidence || {};
      rows.push({
        day: item.SK,
        total: Number(item.total) || 0,
        // Every spelling a consumer might want: the stored key as-is, the
        // MMDDYY date without its platform letter, the ISO date (so a consumer
        // can do date arithmetic — day N of a cohort — without re-implementing
        // the decode), and each letter on its own. Rows written before a
        // marker existed simply lack it.
        cohorts: Object.keys(cohorts)
          .map((key) => {
            const [head, tierPart] = String(key).split('-');
            const cohortDate = head.slice(0, 6);
            const platform = head.length > 6 ? head.slice(6, 7) : 'U';
            // The 8th character is the slot: a sensor on the reading routes, a
            // surface on the paywall route. It is reported under BOTH the
            // generic name and the name its route gives it, so a consumer can
            // tell "this kind of ping has no sensor" apart from "a sensor we
            // could not read" without knowing which kind it is holding.
            const slot = head.length > 7 ? head.slice(7, 8) : null;
            const tier = TIERS[tierPart] ? tierPart : null;
            return {
              key,
              cohortDate,
              cohort: `20${cohortDate.slice(4, 6)}-${cohortDate.slice(0, 2)}-${cohortDate.slice(2, 4)}`,
              platform,
              slot,
              method: reading ? slot : null,
              surface: kind === 'PAY' ? slot : null,
              plan: PLAN_KINDS[kind] ? slot : null,
              tier,
              count: Number(cohorts[key]) || 0,
            };
          })
          .sort((a, b) => a.cohort.localeCompare(b.cohort)
            || a.platform.localeCompare(b.platform)
            || String(a.slot).localeCompare(String(b.slot))
            || String(a.tier).localeCompare(String(b.tier))),
        // The build split of the same day. `?` is a real value here, not a
        // gap: it is every ping from a build that predates the field, and
        // folding it into a named build would invent adoption that did not
        // happen. Rows written before this map existed report an empty array,
        // which is the same statement made by omission.
        builds: Object.keys(builds)
          .map((key) => {
            const [platform, tierPart, version] = String(key).split('-');
            return {
              key,
              platform: PLATFORMS[platform] ? platform : 'U',
              tier: TIERS[tierPart] ? tierPart : null,
              version: version && version !== '?' ? version : null,
              count: Number(builds[key]) || 0,
            };
          })
          .sort((a, b) => a.platform.localeCompare(b.platform)
            || String(a.tier).localeCompare(String(b.tier))
            || String(a.version).localeCompare(String(b.version))),
        // How each sale was known (SUB rows only; see EVIDENCE). `key` is the
        // cohort key the same ping was counted under, to join on. Absent on
        // every other route and on days before builds sent it.
        ...(kind === 'SUB' ? {
          evidence: Object.keys(evidence)
            .map((k) => {
              const [key, letter] = String(k).split('~');
              return EVIDENCE[letter] ? { key, evidence: letter, count: Number(evidence[k]) || 0 } : null;
            })
            .filter(Boolean)
            .sort((a, b) => a.key.localeCompare(b.key) || a.evidence.localeCompare(b.evidence)),
        } : {}),
        // When each open arrived (OPEN rows only; see `hourKey`). Handed back
        // as stored. Absent on days before it was counted, which is unknown
        // and not an empty day.
        ...(item.hours && Object.keys(item.hours).length ? {
          hours: Object.keys(item.hours).reduce((acc, k) => {
            acc[k] = Number(item.hours[k]) || 0;
            return acc;
          }, {}),
        } : {}),
        // The door each sale came through (SUB rows only; see DOORS), joinable
        // on the cohort key like `evidence`. Absent before builds sent it.
        ...(kind === 'SUB' && item.doors && Object.keys(item.doors).length ? {
          doors: Object.keys(item.doors)
            .map((k) => {
              const [key, letter] = String(k).split('~');
              return DOORS[letter] ? { key, door: letter, count: Number(item.doors[k]) || 0 } : null;
            })
            .filter(Boolean)
            .sort((a, b) => a.key.localeCompare(b.key) || a.door.localeCompare(b.door)),
        } : {}),
        // When the latest sale under each cohort key arrived (SUB rows only).
        // Absent before it was kept, which is unknown and not midnight.
        ...(item.times && Object.keys(item.times).length ? { times: { ...item.times } } : {}),
      });
    });
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  rows.sort((a, b) => a.day.localeCompare(b.day));
  return rows;
};

/* ----------------------------------------------------------------- faults */

/** How long a fault row lives. Diagnostic, not a series: nobody asks what was
 *  crashing fourteen months ago, and an expiry bounds the one route here that
 *  creates rows rather than incrementing them. */
const FAULT_TTL_DAYS = 120;

/** Caps on what may be stored. The client already applies both; these are what
 *  make them true of the TABLE rather than of the builds we shipped. */
const FAULT_MSG_MAX = 160;
const FAULT_TAG_MAX = 40;

/** Ceiling on the occurrences one report may claim. This lands in a counter
 *  behind an unauthenticated GET, so it is clamped rather than trusted: five
 *  digits is the difference between somebody inflating a number and somebody
 *  destroying it, and no honest report gets near it. */
const FAULT_MAX_N = 99999;

/**
 * A SAFETY CEILING on the rows one fault or offer-failure read may return, not
 * a page size, and reaching it is reported rather than hidden.
 *
 * It used to be 4,000 with the query running OLDEST first, so once the table
 * held more than that from `since` onwards (the dashboards always ask for 400
 * days) the report kept June and silently dropped everything after about
 * Nov 20: the Failures tab drew 0 crashes for days the read never returned,
 * and the per-attempt capture funnel (`hrv.*`) stopped with it.
 *
 * Now both reads run NEWEST first, so if the ceiling is ever met it is the
 * oldest days that are missing, and `coverage` says exactly which. It sits far
 * above what the table holds today (fault rows expire after FAULT_TTL_DAYS, at
 * a few dozen signatures a day) and below what the 20 s timeout and the 6 MB
 * response limit can carry: a synthetic fault row with every split filled is
 * ~0.4 KB as JSON, so 25,000 rows is ~9 MB raw and under 1 MB gzipped (real
 * messages compress less well than synthetic ones; budget 2 MB), read in about
 * a dozen 1 MB query pages. Both dashboards take gzip; an uncompressed caller
 * asking for a long range already meets gzipReport's 413 on the counters.
 */
const FAULT_READ_MAX = 25000;

/**
 * Read a day-led partition from `since` to the newest row, NEWEST FIRST,
 * following LastEvaluatedKey until the range is exhausted or FAULT_READ_MAX
 * rows are held. Returns the rows ASCENDING (the order every consumer was
 * written against) and a coverage record a dashboard can use to tell "nothing
 * failed" from "this was never read":
 *
 *   { truncated, rows, oldestDay, newestDay }
 *
 * `truncated` means rows older than `oldestDay` exist in range and were left
 * out. Empty partition: zero rows and null days.
 */
const readDayPartition = async (pk, since, toRow) => {
  const rows = [];
  let ExclusiveStartKey;
  let truncated = false;
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk AND SK >= :since',
      ExpressionAttributeValues: { ':pk': pk, ':since': since },
      ScanIndexForward: false,
      ExclusiveStartKey,
    }));
    const items = res.Items || [];
    for (let i = 0; i < items.length; i += 1) {
      if (rows.length >= FAULT_READ_MAX) { truncated = true; break; }
      rows.push(toRow(items[i]));
    }
    ExclusiveStartKey = res.LastEvaluatedKey;
    // Held the ceiling with more still to come: the next page is older rows.
    if (rows.length >= FAULT_READ_MAX && ExclusiveStartKey) truncated = true;
  } while (ExclusiveStartKey && !truncated);
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return {
    rows,
    coverage: {
      truncated,
      rows: rows.length,
      oldestDay: rows.length ? rows[0].day : null,
      newestDay: rows.length ? rows[rows.length - 1].day : null,
    },
  };
};

/** What a read that threw reports: unknown, never an empty range. */
const failedCoverage = () => ({ truncated: false, failed: true, rows: 0, oldestDay: null, newestDay: null });

const numMap = (m) => Object.keys(m || {}).reduce((a, k) => {
  a[k] = Number(m[k]) || 0;
  return a;
}, {});

/**
 * A tag is a stable dotted key the app chose (`store.persist`, `health.check`).
 * Checked rather than cleaned: a string that is not one of ours is not a tag
 * with bad characters in it, and sanitising it would invent a call site.
 */
const safeTag = (raw) => {
  const t = String(raw || '').trim().toLowerCase().slice(0, FAULT_TAG_MAX);
  return /^[a-z0-9][a-z0-9._-]*$/.test(t) ? t : 'unknown';
};

/**
 * The client's `redactMessage`, again.
 *
 * Duplicated rather than shared, the same way `easternDay` is: the two run in
 * different runtimes, neither can import the other, and the property that
 * matters is that NOTHING unredacted can be written here whatever the caller
 * is. If these two ever disagree, this one wins, because this one is the only
 * promise that survives a build we did not ship.
 *
 * Each rule catches a real shape a real failure produces: an email in a file
 * name, a URL's path or query, an iOS container path holding the device's own
 * UUID, a receipt or update id, and any digit run long enough to be a timestamp
 * or a key. Short digit runs survive so `code 404` still reads as `code 404`.
 */
const redactFault = (raw) => {
  let s = String(raw == null ? '' : raw);
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  s = s.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>');
  s = s.replace(/\b([a-z][a-z0-9+.-]*):\/\/([^\s/?#]*)[^\s]*/gi, '$1://$2');
  s = s.replace(/(^|[\s"'(\[<])((?:\/[^\s/]+){2,}\/?)/g, (_all, pre, p) => {
    const parts = p.split('/').filter(Boolean);
    return `${pre}…/${parts[parts.length - 1] || ''}`;
  });
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>');
  s = s.replace(/\b[0-9a-f]{12,}\b/gi, '<id>');
  // A long mixed token is an id only if it carries a digit: pure letters that
  // long are a name (an exception class), and the app's own copy of this rule
  // says the same. Move both together.
  s = s.replace(/\b(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{24,}\b/g, '<id>');
  s = s.replace(/\d{4,}/g, '<n>');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > FAULT_MSG_MAX ? `${s.slice(0, FAULT_MSG_MAX - 1)}…` : s;
};

/** FNV-1a, 32 bits, 8 hex characters. Not a security hash: it is the stable
 *  part of a signature's key, so the same failure lands on the same row. */
const hash8 = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

/**
 * The row one fault lands on: `<day>#<tag>#<hash of the redacted message>`.
 *
 * The hash is taken of the message AS STORED, so what the dashboard shows is
 * what the grouping was computed from — hashing the raw text instead would let
 * two rows that read identically sit apart because of a timestamp neither of
 * them displays. A fatal is its own row: a crash and a swallowed error that
 * read alike are not the same bug.
 */
const faultKey = (day, tag, msg, fatal) => `${day}#${tag}#${hash8(msg)}${fatal ? '!' : ''}`;

/**
 * Count one fault, creating its row on first sight.
 *
 * THREE COUNTERS, and each answers a question the others cannot.
 *
 *   `occurrences`  how many times it happened, summed from every report's `n`.
 *                  The client buffers occurrences and a report carries the
 *                  count it accumulated, so this counts EVENTS, not requests.
 *   `installs`     install-days: how many phone-days saw it, moved only by a
 *                  report whose client says it owns the day for this signature
 *                  (`d=1`). Without it, one phone in a retry loop and a bug
 *                  everybody has look identical.
 *   `reports`      how many requests arrived. Diagnostic: it describes the
 *                  client's batching and nothing about the app.
 *
 * THE THREE SPLITS MOVE WITH INSTALL-DAYS, NOT WITH OCCURRENCES, and that is
 * the load-bearing choice here. "Which build is this failure on" is a question
 * about BREADTH — how many phones on 1.26.0 — and a version split weighted by
 * occurrences would let a single phone looping four hundred times on the newest
 * build report that build as 99% of the failure. That is the exact wrong answer
 * to the exact question the column exists for: it would send somebody to revert
 * a release on the strength of one device. Weighted by install-days, each of
 * `platforms`, `versions` and `tiers` sums to `installs`, which is the
 * invariant the dashboard checks against.
 *
 * `occPlatforms` is the one exception, and it exists only because platform is
 * the dashboard's global FILTER: without occurrences split by platform, an iOS
 * slice could show iOS install-days beside everybody's occurrence count. It
 * sums to `occurrences`.
 *
 * All of them are maps for the reason the ping counters' are: a nested map key
 * is addressable, so the whole thing is one atomic UpdateItem and two phones
 * reporting in the same millisecond cannot lose a count.
 *
 * `msg` and `tag` are written with `if_not_exists` so the FIRST spelling of a
 * failure is the one that sticks. They hash to the same row by construction, so
 * this only matters if the redaction ever changes under a live key — and then
 * the stored row keeping its original text is the right answer, not a race.
 */
const bumpFault = async (day, tag, msg, fatal, platform, tier, version, n, installDay, nowMs) => {
  const key = faultKey(day, tag, msg, fatal);
  const d = installDay ? 1 : 0;
  const add = new UpdateCommand({
    TableName: TABLE,
    Key: { PK: 'FAULT', SK: key },
    UpdateExpression: [
      'SET #platforms.#p = if_not_exists(#platforms.#p, :zero) + :d',
      '#versions.#v = if_not_exists(#versions.#v, :zero) + :d',
      '#tiers.#t = if_not_exists(#tiers.#t, :zero) + :d',
      '#occPlatforms.#p = if_not_exists(#occPlatforms.#p, :zero) + :n',
      '#occurrences = if_not_exists(#occurrences, :zero) + :n',
      '#installs = if_not_exists(#installs, :zero) + :d',
      '#reports = if_not_exists(#reports, :zero) + :one',
      '#day = :day, #tag = :tag, #fatal = :fatal',
      '#msg = if_not_exists(#msg, :msg)',
      '#first = if_not_exists(#first, :now)',
      '#last = :now',
      '#ttl = :ttl',
      'entityType = :et',
    ].join(', '),
    ExpressionAttributeNames: {
      '#platforms': 'platforms', '#p': platform || 'U',
      '#versions': 'versions', '#v': version || '?',
      '#tiers': 'tiers', '#t': tier || '?',
      '#occPlatforms': 'occPlatforms',
      '#occurrences': 'occurrences', '#installs': 'installs', '#reports': 'reports',
      '#day': 'day', '#tag': 'tag', '#msg': 'msg',
      '#fatal': 'fatal', '#first': 'firstAt', '#last': 'lastAt', '#ttl': 'expiresAt',
    },
    ExpressionAttributeValues: {
      ':zero': 0,
      ':one': 1,
      ':n': n,
      ':d': d,
      ':day': day,
      ':tag': tag,
      ':msg': msg,
      ':fatal': !!fatal,
      ':now': new Date(nowMs).toISOString(),
      ':ttl': Math.floor(nowMs / 1000) + FAULT_TTL_DAYS * 86400,
      ':et': 'FAULT',
    },
  });

  try {
    await ddb.send(add);
  } catch (err) {
    // Same shape as `bump`: a nested path can't be written while its parent map
    // does not exist, i.e. on a signature's first ever sighting. Create the four
    // maps, then redo. `if_not_exists` keeps that safe against a race.
    if (err?.name !== 'ValidationException') throw err;
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { PK: 'FAULT', SK: key },
      UpdateExpression: 'SET #platforms = if_not_exists(#platforms, :empty), '
        + '#versions = if_not_exists(#versions, :empty), #tiers = if_not_exists(#tiers, :empty), '
        + '#occPlatforms = if_not_exists(#occPlatforms, :empty)',
      ExpressionAttributeNames: {
        '#platforms': 'platforms', '#versions': 'versions', '#tiers': 'tiers',
        '#occPlatforms': 'occPlatforms',
      },
      ExpressionAttributeValues: { ':empty': {} },
    }));
    await ddb.send(add);
  }
};

/**
 * Every fault row from `since` onwards. The day leads the sort key, so the
 * range condition is the query and nothing is filtered afterwards.
 *
 * The three splits come back as plain objects rather than as decoded arrays
 * (the shape `cohorts` and `builds` use) because their keys are single facts
 * with obvious names — a platform letter, a tier letter, a version string —
 * and there is no composite key to take apart.
 */
const readFaults = (since) => readDayPartition('FAULT', since, (item) => ({
  key: item.SK,
  day: item.day || String(item.SK || '').slice(0, 10),
  tag: item.tag || 'unknown',
  msg: item.msg || '',
  fatal: !!item.fatal,
  // Three numbers, never one. `occurrences` is how many times it happened;
  // `installs` is install-days, which is as close to "how many phones" as a
  // system with no identifier can honestly get; `reports` is how many requests
  // carried them and is diagnostic only.
  occurrences: Number(item.occurrences) || 0,
  installs: Number(item.installs) || 0,
  reports: Number(item.reports) || 0,
  firstAt: item.firstAt || null,
  lastAt: item.lastAt || null,
  // The three splits are install-days and each sums to `installs`;
  // `occPlatforms` is occurrences and sums to `occurrences`. Weighting a version
  // split by occurrences would let one looping phone report the build it
  // happens to be on as the whole of a failure.
  platforms: numMap(item.platforms),
  versions: numMap(item.versions),
  tiers: numMap(item.tiers),
  occPlatforms: numMap(item.occPlatforms),
}));

/**
 * Every kind, keyed by route name. Shared with the dashboard API.
 *
 * Each counter started on a different day, and that is the rule every consumer
 * has to honour: a MISSING row is "no build was sending this yet", which is
 * unknown, not zero. A consumer written before a counter existed reads the same
 * object it always did and ignores the extra key.
 *
 * Read in one fan-out rather than lazily per route because the dashboard draws
 * them against each other — completions against starts, accepts against shows,
 * anything against opens — and a view that fetched them one at a time would
 * render a funnel a stage at a time.
 */
const REPORT_KINDS = Object.keys(KINDS);

const report = async (since, opts = {}) => {
  const from = isIsoDate(since) ? since : EPOCH;
  const [rows, faults, offerFailures] = await Promise.all([
    Promise.all(REPORT_KINDS.map((k) => readDays(KINDS[k], from, !!opts.compact))),
    // Read alongside the counters rather than behind a second call: the
    // dashboard shows failures against opens ("of the phones in the app today,
    // how many hit this"), and a view that fetched them separately would draw
    // the numerator before the denominator.
    readFaults(from).catch((err) => {
      // A fault read must never take the counters down with it. This is the
      // newest partition in the table and the only one with no rows at all on a
      // stage that has never received one. Its coverage says it FAILED, so a
      // dashboard can draw unknown rather than zero.
      console.error('fault read failed', err);
      return { rows: [], coverage: failedCoverage() };
    }),
    // Same rule for the same reason: a partition with no rows at all on any
    // stage that has not yet seen an offer fall through.
    readOfferFailures(from).catch((err) => {
      console.error('offer failure read failed', err);
      return { rows: [], coverage: failedCoverage() };
    }),
  ]);
  // `faults` and `offerFailures` stay bare arrays, the shape every consumer
  // reads; the coverage records sit beside them for a consumer that knows to
  // ask whether the array reaches the end of the range.
  const out = {
    since: from,
    faults: faults.rows,
    faultCoverage: faults.coverage,
    offerFailures: offerFailures.rows,
    offerFailureCoverage: offerFailures.coverage,
    ...(opts.compact ? { compact: true } : {}),
  };
  REPORT_KINDS.forEach((k, i) => { out[k] = rows[i]; });
  return out;
};

/* ---------------------------------------------------------------- handler */

/* 204 for everything a pinging client could see. The app must never learn
 * whether a ping landed — it would only be tempted to retry, and a retry is a
 * double count. Bad input is 204 too: a 4xx tells a prober which shapes are
 * real. */
const noContent = { statusCode: 204, body: '' };

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const handleReport = async (event) => {
  const q = event?.queryStringParameters || {};
  const given = String(q.key || event?.headers?.['x-ping-key'] || '');
  // Length check first so a mismatch can't be timed out of the comparison, and
  // an unset server key can't be satisfied by an empty one.
  if (!REPORT_KEY || given.length !== REPORT_KEY.length || given !== REPORT_KEY) {
    return json(403, { error: 'Not authorized.' });
  }
  // `compact=1`: the stored maps as they are, the form the phone dashboard
  // reads. A fraction of the size, for a caller prepared to decode it.
  return gzipReport(event, json(200, await report(q.since, { compact: q.compact === '1' })));
};

/**
 * The report, gzipped when the caller accepts it (`curl --compressed`).
 *
 * Lambda refuses a response over 6 MB and the caller sees a bare 500: on
 * 2026-12-01 a `since` three weeks back was 5 MB of JSON and a month back was
 * refused, with the report growing by about a quarter of a megabyte a day. It
 * is extremely repetitive JSON and compresses by more than ten times. The
 * dashboards never met this, because `/api/master` already does the same.
 *
 * A caller that will not take gzip and asks for too much is told so, in words,
 * rather than left with the runtime's 500.
 */
const REPORT_MAX_BYTES = 5.5 * 1024 * 1024;
const gzipReport = (event, res) => {
  const accept = String(event?.headers?.['accept-encoding'] || event?.headers?.['Accept-Encoding'] || '');
  if (/\bgzip\b/i.test(accept)) {
    return {
      ...res,
      headers: { ...res.headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' },
      body: zlib.gzipSync(res.body).toString('base64'),
      isBase64Encoded: true,
    };
  }
  if (Buffer.byteLength(res.body) > REPORT_MAX_BYTES) {
    return json(413, { error: 'Report too large to send uncompressed. Ask for gzip (curl --compressed), a later since, or compact=1.' });
  }
  return res;
};

/**
 * One fault report: `/fault/{code}?t=<tag>&m=<message>&n=<occurrences>&f=1&d=1`.
 *
 * The path is the same install code every ping sends, so cohort day, platform,
 * tier and build version arrive with no second decoder. The variable-length
 * parts ride in the query string, which is where a message can go without
 * fighting path encoding — error text is full of slashes, and an encoded slash
 * in a path parameter is a fight with API Gateway nobody wins.
 *
 * The cohort is decoded for its PLATFORM, TIER and VERSION and then thrown
 * away. That is deliberate: a fault is grouped by what broke, and adding the
 * cohort to the key would fragment one bug across every install age that hit
 * it — turning the one number that decides a hotfix ("how many phones") into a
 * scatter nobody can add up. It is also the one field here with no bearing on a
 * fix, so keeping it would be collecting for its own sake.
 */
const handleFault = async (event) => {
  const decoded = decodeCohort(event?.pathParameters?.cohort);
  if (!decoded) return noContent;
  const { iso: cohort, platform, tier, version } = decoded;

  const now = Date.now();
  if (cohort < EPOCH) return noContent;
  if (Date.parse(`${cohort}T00:00:00Z`) > now + SKEW_MS) return noContent;

  const q = event?.queryStringParameters || {};
  const msg = redactFault(q.m);
  // A report with nothing in it is not a report. Refusing it here is what stops
  // an empty-message row existing at all, which would otherwise be the one row
  // a prober could create for free and nobody could act on.
  if (!msg) return noContent;

  // How many OCCURRENCES this one report carries. The client buffers
  // occurrences and sends the count it accumulated, so a per-second retry loop
  // arrives as three requests a minute carrying all sixty of its occurrences
  // rather than as sixty requests from a phone already having a bad time.
  //
  // Clamped rather than trusted: this lands in a counter reached by an
  // unauthenticated GET, and a five-digit ceiling is the difference between
  // somebody inflating a number and somebody destroying it. A missing or
  // unreadable value is 1 — the honest floor, since the request itself is
  // evidence of at least one occurrence.
  const n = Math.max(1, Math.min(Math.floor(Number(q.n)) || 1, FAULT_MAX_N));
  // Does this report own the day's install-day for this signature? Only the
  // client can know — it is the only party aware of whether this phone has
  // already reported this failure today — which is exactly why it is a flag it
  // sets rather than something derived here from a request we cannot identify.
  const installDay = q.d === '1';

  await bumpFault(
    easternDay(now), safeTag(q.t), msg, q.f === '1',
    platform, tier, version, n, installDay, now,
  );
  /* A HARD crash reaches the owner's phone at once: a fatal report, on the
     first report of the day from this install (`d`), so a crash loop is one
     push per phone per day rather than one per retry. Handled errors never
     push. After the count, and unable to fail it (see push/expo.js). */
  if (q.f === '1' && installDay) await expoPush.crash({ tag: safeTag(q.t), msg, platform, version });
  return noContent;
};

/* ------------------------------------------------ offers that fell through */

/**
 * `POST /ping/ofl/{code}`: an offer was ACCEPTED (its buy button tapped,
 * `/ping/oac`) and did not become a subscription. The code is the one every
 * ping sends, its slot letter the offer (A / F); the JSON body says which way
 * the purchase fell through and, in the store's own words, why:
 *
 *   { "outcome": "failed", "code": "network-error", "response": 12,
 *     "sub": "payment-declined-due-to-insufficient-funds",
 *     "message": "Network unavailable", "d": 1 }
 *
 * The one ping with a body, and a POST for that reason: the store's text is the
 * diagnosis and it is free text. `code`, `response` and `sub` are the billing
 * library's own enumerations; `message` goes through `redactFault` here
 * whatever the client did.
 *
 * TWO THINGS ARE WRITTEN, the same split the fault route makes:
 *
 *   PING#OFL    the day counter, moved ONLY by a report carrying `d` (the
 *               client's first per offer per Eastern day). Same shape and same
 *               per-letter cap as `oac`, so `ofl / oac` is a share of the people
 *               who accepted rather than of taps.
 *   OFFERFAIL   one row per distinct way of falling through per day,
 *               `<day>#<offer>#<outcome>#<hash>`, counting every ATTEMPT — so
 *               somebody declined three times is one install and three attempts.
 *
 * Outcomes: `cancelled` (backed out of the store sheet), `failed` (the store
 * answered with an error), `pending` (Ask to Buy, a Play cash payment: it may
 * still charge, and `sub` will say), `unstarted` (the app never reached the
 * store sheet), `timeout` (neither answer inside two minutes; a purchase that
 * completes later still lands as `sub`). An outcome this file does not know is
 * stored as `unknown` rather than refused, so the client can learn one first.
 */
const OUTCOMES = { cancelled: 1, failed: 1, pending: 1, unstarted: 1, timeout: 1 };

/** Long enough to read every annual milestone (30, 90, 180 and 365 days after
 *  install) against the one before it. Rows are per distinct failure, not per
 *  attempt, so this costs little. */
const OFFER_FAIL_TTL_DAYS = 400;

/** A body larger than this is not one the app wrote. */
const OFFER_BODY_MAX = 4096;

/** A billing-library enumeration (`network-error`, `user-ineligible`). Checked,
 *  not cleaned: anything else is not one of theirs. */
const safeCode = (raw) => {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,47}$/.test(s) ? s : null;
};

/** Decode and clamp one report body, or null if it is not one. Pure. */
const readOfferFailure = (event) => {
  let raw = event?.body;
  if (typeof raw !== 'string' || !raw) return null;
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (raw.length > OFFER_BODY_MAX) return null;
  let b;
  try { b = JSON.parse(raw); } catch { return null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const r = b.response;
  return {
    outcome: OUTCOMES[b.outcome] ? b.outcome : 'unknown',
    code: safeCode(b.code),
    response: typeof r === 'number' && Number.isInteger(r) && Math.abs(r) < 1000 ? r : null,
    sub: safeCode(b.sub),
    msg: redactFault(b.message),
    installDay: b.d === 1 || b.d === '1',
  };
};

/** The row one fall-through lands on. Everything the dashboard shows is in the
 *  hash, so two rows that read identically are one row. */
const offerFailKey = (day, offer, f) => `${day}#${offer}#${f.outcome}#${
  hash8([f.code || '', f.response == null ? '' : f.response, f.sub || '', f.msg].join('|'))}`;

/**
 * Count one attempt on its row, creating it on first sight. The splits count
 * ATTEMPTS and each sums to `attempts`; `installs` is install-days, moved only
 * by `d`. Unlike the fault route there is no retry loop to guard against here —
 * every attempt is a tap on a buy button — so weighting by attempts is honest.
 */
const bumpOfferFailure = async (day, offer, f, platform, tier, version, nowMs) => {
  const add = new UpdateCommand({
    TableName: TABLE,
    Key: { PK: 'OFFERFAIL', SK: offerFailKey(day, offer, f) },
    UpdateExpression: [
      'SET #platforms.#p = if_not_exists(#platforms.#p, :zero) + :one',
      '#versions.#v = if_not_exists(#versions.#v, :zero) + :one',
      '#tiers.#t = if_not_exists(#tiers.#t, :zero) + :one',
      '#attempts = if_not_exists(#attempts, :zero) + :one',
      '#installs = if_not_exists(#installs, :zero) + :d',
      '#day = :day, #offer = :offer, #outcome = :outcome',
      '#code = :code, #response = :response, #sub = :sub, #msg = :msg',
      '#first = if_not_exists(#first, :now)',
      '#last = :now',
      '#ttl = :ttl',
      'entityType = :et',
    ].join(', '),
    ExpressionAttributeNames: {
      '#platforms': 'platforms', '#p': platform || 'U',
      '#versions': 'versions', '#v': version || '?',
      '#tiers': 'tiers', '#t': tier || '?',
      '#attempts': 'attempts', '#installs': 'installs',
      '#day': 'day', '#offer': 'offer', '#outcome': 'outcome',
      '#code': 'code', '#response': 'response', '#sub': 'sub', '#msg': 'msg',
      '#first': 'firstAt', '#last': 'lastAt', '#ttl': 'expiresAt',
    },
    ExpressionAttributeValues: {
      ':zero': 0,
      ':one': 1,
      ':d': f.installDay ? 1 : 0,
      ':day': day,
      ':offer': offer,
      ':outcome': f.outcome,
      ':code': f.code,
      ':response': f.response,
      ':sub': f.sub,
      ':msg': f.msg,
      ':now': new Date(nowMs).toISOString(),
      ':ttl': Math.floor(nowMs / 1000) + OFFER_FAIL_TTL_DAYS * 86400,
      ':et': 'OFFER_FAIL',
    },
  });

  try {
    await ddb.send(add);
  } catch (err) {
    // Same shape as `bump`: nested maps cannot be written before they exist.
    if (err?.name !== 'ValidationException') throw err;
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { PK: 'OFFERFAIL', SK: offerFailKey(day, offer, f) },
      UpdateExpression: 'SET #platforms = if_not_exists(#platforms, :empty), '
        + '#versions = if_not_exists(#versions, :empty), #tiers = if_not_exists(#tiers, :empty)',
      ExpressionAttributeNames: { '#platforms': 'platforms', '#versions': 'versions', '#tiers': 'tiers' },
      ExpressionAttributeValues: { ':empty': {} },
    }));
    await ddb.send(add);
  }
};

/** Every offer fall-through row from `since` onwards, returned under
 *  `offerFailures` on the report. */
const readOfferFailures = (since) => readDayPartition('OFFERFAIL', since, (item) => ({
  key: item.SK,
  day: item.day || String(item.SK || '').slice(0, 10),
  offer: item.offer || null,
  offerName: OFFER_FAILS[item.offer] || null,
  outcome: item.outcome || 'unknown',
  code: item.code || null,
  response: typeof item.response === 'number' ? item.response : null,
  sub: item.sub || null,
  msg: item.msg || '',
  attempts: Number(item.attempts) || 0,
  installs: Number(item.installs) || 0,
  firstAt: item.firstAt || null,
  lastAt: item.lastAt || null,
  platforms: numMap(item.platforms),
  versions: numMap(item.versions),
  tiers: numMap(item.tiers),
}));

const handleOfferFailure = async (event) => {
  if (event?.requestContext?.http?.method !== 'POST') return noContent;
  const decoded = decodeCohort(event?.pathParameters?.cohort);
  if (!decoded) return noContent;
  const { iso: cohort, platform, slot, tier, version } = decoded;
  // A fall-through that names no door belongs to nobody's funnel. The check is
  // the FAILURE route's alphabet (the offers plus `P`, the ordinary paywall),
  // not the offer cards': checking OFFERS refused every paywall failure the
  // client has sent since Sep 14 with a 204, and stored none of them.
  if (!OFFER_FAILS[slot]) return noContent;

  const now = Date.now();
  if (cohort < EPOCH) return noContent;
  if (Date.parse(`${cohort}T00:00:00Z`) > now + SKEW_MS) return noContent;

  const f = readOfferFailure(event);
  if (!f) return noContent;

  const day = easternDay(now);
  if (f.installDay) {
    try {
      await bump('OFL', day, cohort, platform, slot, tier, version);
    } catch (err) {
      console.error('ping write failed', 'OFL', err);
    }
  }
  await bumpOfferFailure(day, slot, f, platform, tier, version, now);
  return noContent;
};

/* ----------------------------------------------------- giveaway sign-up */

/**
 * `POST /ping/gvw/{code}`: the awareness-month giveaway sign-up. NOT a ping —
 * it carries an email address and it answers — which is why its parsing and
 * storage live in ./giveaway.js and none of the promises at the top of this
 * file apply to it. See that file.
 */
const handleGiveaway = async (event) => {
  if (event?.requestContext?.http?.method !== 'POST') return json(405, { error: 'POST only.' });
  const install = decodeCohort(event?.pathParameters?.cohort);
  if (!install) return json(400, { error: 'Unreadable install code.' });
  const now = Date.now();
  if (install.iso < EPOCH || Date.parse(`${install.iso}T00:00:00Z`) > now + SKEW_MS) {
    return json(400, { error: 'Unreadable install code.' });
  }
  const g = readGiveaway(event);
  if (!g) return json(400, { error: 'Not a valid sign-up.' });
  await writeGiveaway(ddb, TABLE, g, install, now);
  return json(200, { ok: true, entries: g.entries.length });
};

/* ------------------------------------------------ heard from, in words */

/**
 * `POST /ping/hdt/{code}`: the "Other" answer to "How did you hear about
 * Autonomic?", as typed. NOT a ping (it carries text); see ./heardFrom.js.
 */
const handleHeardText = async (event) => {
  if (event?.requestContext?.http?.method !== 'POST') return json(405, { ok: false });
  const install = decodeCohort(event?.pathParameters?.cohort);
  if (!install) return json(400, { ok: false });
  const now = Date.now();
  if (install.iso < EPOCH || Date.parse(`${install.iso}T00:00:00Z`) > now + SKEW_MS) return json(400, { ok: false });
  const h = readHeardFrom(event);
  if (!h) return json(400, { ok: false });
  await writeHeardFrom(ddb, TABLE, h, install, now);
  return json(200, { ok: true });
};

/* ---------------------------------------------- review card, the note */

/**
 * `POST /ping/rvt/{code}`: the note somebody wrote on the review request card
 * instead of a review. NOT a ping (it carries text); see ./reviewNote.js.
 */
const handleReviewNote = async (event) => {
  if (event?.requestContext?.http?.method !== 'POST') return json(405, { ok: false });
  const install = decodeCohort(event?.pathParameters?.cohort);
  if (!install) return json(400, { ok: false });
  const now = Date.now();
  if (install.iso < EPOCH || Date.parse(`${install.iso}T00:00:00Z`) > now + SKEW_MS) return json(400, { ok: false });
  const n = readReviewNote(event);
  if (!n) return json(400, { ok: false });
  await writeReviewNote(ddb, TABLE, n, install, now);
  return json(200, { ok: true });
};

/* ------------------------------------------- cancellation survey, body */

/**
 * `POST /ping/cxt/{code}`: the cancellation survey's typed words and, for a
 * technical or accuracy reason, the phone's build + error log. NOT a ping;
 * see ./cancel.js. Messages are redacted again with the fault route's rule.
 */
const handleCancelBody = async (event) => {
  if (event?.requestContext?.http?.method !== 'POST') return json(405, { ok: false });
  const install = decodeCohort(event?.pathParameters?.cohort);
  if (!install) return json(400, { ok: false });
  const now = Date.now();
  if (install.iso < EPOCH || Date.parse(`${install.iso}T00:00:00Z`) > now + SKEW_MS) return json(400, { ok: false });
  const c = readCancel(event, { redact: redactFault, safeTag });
  if (!c) return json(400, { ok: false });
  await writeCancel(ddb, TABLE, c, install, now);
  return json(200, { ok: true });
};

/* ------------------------------------------------------- access codes */

/**
 * `POST /ping/cde/{code}`: an access code typed into the app. NOT a ping — it
 * answers with the code's length in days (or `offer: 'promo'` for a price
 * code, spent later by `purchased: true`), 409 once it is spent, or 404 — so, like the giveaway, its
 * rules live in their own file. See ./codes.js.
 */
const handleCode = async (event) => {
  if (event?.requestContext?.http?.method !== 'POST') return json(405, { ok: false });
  const install = decodeCohort(event?.pathParameters?.cohort);
  if (!install) return json(400, { ok: false });
  const r = readRedeem(event);
  if (!r) return json(400, { ok: false });
  const res = await redeemCode(ddb, TABLE, r, install, Date.now());
  if (res.status === 'ok') {
    if (res.offer) return json(200, { ok: true, offer: res.offer });
    // A paid code also says how many redemptions it has left; older builds
    // read `days` alone and ignore the rest.
    return json(200, res.usesLeft === undefined
      ? { ok: true, days: res.days }
      : { ok: true, days: res.days, usesLeft: res.usesLeft });
  }
  // A code is single-use: 409 is "that one is spent", 404 "there is no such code".
  return res.status === 'used' ? json(409, { ok: false, used: true }) : json(404, { ok: false });
};

const handler = async (event) => {
  const path = event?.requestContext?.http?.path || '';

  if (path.startsWith('/ping/cde/')) {
    try {
      return await handleCode(event);
    } catch (err) {
      // Without the body: it holds the code.
      console.error('code redeem failed', err?.name || err);
      return json(500, { ok: false });
    }
  }

  if (path.startsWith('/ping/cxt/')) {
    try {
      return await handleCancelBody(event);
    } catch (err) {
      // Without the body: it holds what somebody typed.
      console.error('cancel survey write failed', err?.name || err);
      return json(500, { ok: false });
    }
  }

  if (path.startsWith('/ping/hdt/')) {
    try {
      return await handleHeardText(event);
    } catch (err) {
      // Without the body: it holds what somebody typed.
      console.error('heard-from write failed', err?.name || err);
      return json(500, { ok: false });
    }
  }

  if (path.startsWith('/ping/rvt/')) {
    try {
      return await handleReviewNote(event);
    } catch (err) {
      // Without the body: it holds what somebody typed.
      console.error('review note write failed', err?.name || err);
      return json(500, { ok: false });
    }
  }

  if (path.startsWith('/ping/gvw/')) {
    try {
      return await handleGiveaway(event);
    } catch (err) {
      // Without the body: it holds an address.
      console.error('giveaway write failed', err?.name || err);
      return json(500, { error: 'Could not save the sign-up.' });
    }
  }

  if (path.endsWith('/ping/report')) {
    try {
      return await handleReport(event);
    } catch (err) {
      console.error('ping report failed', err);
      return json(500, { error: 'Could not read the ping counters.' });
    }
  }

  // The fault route. Its own prefix, because it is not a counter: it carries
  // text, it is stored by signature rather than by cohort, and reading the two
  // the same way is the one mistake this endpoint's shape is designed to
  // prevent. Same 204-for-everything rule as the writers above.
  if (path.startsWith('/fault/')) {
    try {
      return await handleFault(event);
    } catch (err) {
      console.error('fault write failed', err);
      return noContent;
    }
  }

  // Before the counters below, which would otherwise take it for one: this
  // route has a body and its own rows, and the day counter is only one of them.
  if (path.startsWith('/ping/ofl/')) {
    try {
      return await handleOfferFailure(event);
    } catch (err) {
      console.error('offer failure write failed', err);
      return noContent;
    }
  }

  const kindKey = /\/ping\/([a-z]{3,4})\//.exec(path)?.[1];
  const kind = KINDS[kindKey];
  if (!kind) return noContent;

  const decoded = decodeCohort(event?.pathParameters?.cohort);
  if (!decoded) return noContent;
  const { iso: cohort, platform, slot, tier, version, evidence, door } = decoded;

  const now = Date.now();
  if (cohort < EPOCH) return noContent;
  if (Date.parse(`${cohort}T00:00:00Z`) > now + SKEW_MS) return noContent;

  // The slot letter means different things on different routes and NOTHING on
  // the rest, so it is validated against the alphabet this route actually
  // speaks. A route that takes no slot drops it: otherwise an open ping could
  // be made to fragment its own key on a letter a prober appended, and one
  // cohort's opens would split across keys that no consumer knows to re-add.
  const alphabet = ALPHABET[kind] || null;
  const slotFor = alphabet && alphabet[slot] ? slot : null;

  try {
    await bump(kind, easternDay(now), cohort, platform, slotFor, tier, version, evidence, now, door);
  } catch (err) {
    // Nothing downstream cares and the client is already gone, but log the
    // failure so a flatlined chart has an explanation other than "nobody
    // opened the app".
    //
    // WITHOUT the cohort. A log line naming what one request carried is the
    // request, retained in readable form for the log group's 30 days — the
    // one thing that would turn this endpoint from "increments a counter"
    // into "collects data". The error and the kind are enough to debug with.
    console.error('ping write failed', kind, err);
  }

  /* The two arrivals worth an instant push to the owner's phone: a FIRST RUN
     (an open whose install day is today, i.e. a new install) and a SALE.
     After the count, and unable to fail or delay it (see push/expo.js). */
  if (kind === 'OPEN' && cohort === easternDay(now)) await expoPush.newInstall({ platform, tier, version });
  else if (kind === 'SUB') await expoPush.sale({ platform, slot: slotFor, tier });
  return noContent;
};

module.exports = {
  handler, gzipReport, decodeCohort, cohortKey, buildKey, hourKey, easternDay, report, ALPHABET, KINDS,
  LOGS, FEATURES, FINDINGS, REPORTS, PLANS, READING_TYPES, MORNING_PROMPT, STRAP_CARD, DOORS,
  redactFault, safeTag, faultKey, hash8, FAULT_MSG_MAX, FAULT_TTL_DAYS, FAULT_MAX_N, FAULT_READ_MAX,
  readOfferFailure, offerFailKey, OUTCOMES, OFFER_FAIL_TTL_DAYS,
};
