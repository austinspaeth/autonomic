/* Unit tests for landing/master/analytics.js — the rules the dashboard is not
   allowed to break. No DOM involved; the module is loaded with a `window` shim.

   The fixture is a hand-built world with known answers:

     cohort 2026-05-31, 100 installs — 30 days old, mature through D30
     cohort 2026-06-15, 50 installs  — 15 days old, mature through D15
     cohort 2026-06-28, 20 installs  — 2 days old, mature for D0 and D1 only
     plus pings from a cohort of 2026-05-01, which predates the counter

   "today" is 2026-06-30. */
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../master/analytics.js', import.meta.url), 'utf8');
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const A = sandbox.window.Analytics;

const results = [];
const check = (name, ok, detail) => results.push({ name, ok, detail });
const near = (a, b, eps = 0.001) => a !== null && Math.abs(a - b) < eps;

/* ------------------------------------------------------------- fixture */

const C1 = '2026-05-31', C2 = '2026-06-15', C3 = '2026-06-28', OLD = '2026-05-01';
const FIRST = '2026-05-31', LAST = '2026-06-30';

const open = {};   // day -> cohort -> count
const sub = {};
const put = (map, day, cohort, n) => { (map[day] = map[day] || {})[cohort] = n; };

// C1: 100 born, then a clean decay we can assert exactly
put(open, C1, C1, 100);
const c1Curve = { 1: 60, 3: 45, 7: 40, 8: 30, 14: 25, 15: 12, 21: 10, 29: 8 };
Object.keys(c1Curve).forEach((n) => put(open, A.addDays(C1, +n), C1, c1Curve[n]));

// C2: 50 born. Mature through D15, and nobody is left by then — a real zero.
put(open, C2, C2, 50);
const c2Curve = { 1: 30, 3: 24, 7: 20, 8: 18, 14: 9 };
Object.keys(c2Curve).forEach((n) => put(open, A.addDays(C2, +n), C2, c2Curve[n]));

// C3: 20 born two days ago, 12 came back on D1
put(open, C3, C3, 20);
put(open, A.addDays(C3, 1), C3, 12);

// installs older than the counter, phoning in on the last day
put(open, LAST, OLD, 7);

// purchases: one inside the trial, one on D15 (the day the trial ends), one late
put(sub, A.addDays(C1, 5), C1, 2);
put(sub, A.addDays(C1, 15), C1, 3);
put(sub, A.addDays(C1, 25), C1, 1);
put(sub, A.addDays(C2, 15), C2, 0);   // deliberately zero, not missing

const shape = (map) => Object.keys(map).sort().map((day) => ({
  day,
  total: Object.values(map[day]).reduce((a, b) => a + b, 0),
  cohorts: Object.keys(map[day]).map((cohort) => ({ cohort, count: map[day][cohort] })),
}));

const ix = A.index({ open: shape(open), sub: shape(sub) });

/* --------------------------------------------------------------- index */

check('first and last day found', ix.first === FIRST && ix.last === LAST, ix.first + '..' + ix.last);
check('measurable cohorts are the three with a day 0',
  ix.cohorts.join(',') === [C1, C2, C3].join(','), ix.cohorts.join(','));
check('pre-counter installs are tracked separately, not as a cohort',
  ix.preTracking.join(',') === OLD, ix.preTracking.join(','));

/* ----------------------------------------------------------- retention */

const d7 = A.retentionAt(ix, ix.cohorts, 7);
// C1 (40/100) and C2 (20/50) are mature for D7; C3 is not.
check('D7 pools only mature cohorts', d7.kept === 60 && d7.of === 150, JSON.stringify(d7));
check('D7 rate is 40%', near(d7.pct, 40), String(d7.pct));
check('D7 reports the immature cohort it skipped', d7.cohorts === 2 && d7.immature === 1, JSON.stringify(d7));

const d60 = A.retentionAt(ix, ix.cohorts, 60);
check('D60 is unavailable, not zero', d60.available === false && d60.pct === null, JSON.stringify(d60));
// D30 exists for exactly one cohort, and nobody from it came back that day:
// that is a real 0%, and must not be reported as "unavailable".
const d30 = A.retentionAt(ix, ix.cohorts, 30);
check('D30 is available from one cohort and reads 0%',
  d30.available === true && d30.pct === 0 && d30.cohorts === 1, JSON.stringify(d30));

const d1 = A.retentionAt(ix, ix.cohorts, 1);
// every cohort is mature for D1: (60 + 30 + 12) / 170
check('D1 uses all three cohorts', d1.of === 170 && d1.kept === 102, JSON.stringify(d1));
check('D1 rate is 60%', near(d1.pct, 60), String(d1.pct));

// a cohort that IS mature but genuinely had nobody return must read 0, not null
const zero = A.retentionAt(ix, [C1], 20);
check('a mature cohort with no returns is 0%, not unavailable',
  zero.available === true && zero.pct === 0, JSON.stringify(zero));

const c = A.curve(ix, ix.cohorts, 90);
check('the curve stops at the oldest cohort, not at 90', c.length === 31, String(c.length));
check('curve day 0 is always 100%', near(c[0].pct, 100), String(c[0].pct));

/* ------------------------------------------------------------ maturity */

check('maturity is measured to the newest day', A.maturity(ix, C1) === 30, String(A.maturity(ix, C1)));
check('a 2-day-old cohort is not mature for D7', A.isMature(ix, C3, 7) === false);
check('...but is for D1', A.isMature(ix, C3, 1) === true);

/* ------------------------------------------------------------ milestones */

const row = A.milestoneRow(ix, C3, A.MILESTONES);
const unavailable = row.filter((cell) => !cell.available).map((cell) => cell.day);
check('young cohort: only D0/D1 available, rest unavailable',
  unavailable.join(',') === '3,7,14,15,21,30,60,90', unavailable.join(','));
check('unavailable cells carry null, never 0',
  row.filter((x) => !x.available).every((x) => x.pct === null));

/* ---------------------------------------------- weekly cohort grouping */

const weeks = A.weeklyCohorts(ix, ix.cohorts);
check('cohorts group into weeks by Monday', weeks.length === 3, weeks.map((w) => w.key).join(','));
check('a week\'s size is the sum of its days (each install born once)',
  weeks.reduce((a, w) => a + w.size, 0) === 170, String(weeks.reduce((a, w) => a + w.size, 0)));

/* -------------------------------------------------------- trial boundary */

/* ONE boundary, not two. The app used to run a seven-day trial and then a
   separate history wall a week later; it now runs a single fourteen-day trial,
   and the free tier's history clip falls on the same day it ends. A second
   boundary here would draw the same moment twice. */
check('the boundary is the product\'s, not a round number',
  A.BOUNDARIES.trialLastDay === 14 && A.BOUNDARIES.firstPostTrial === 15);
check('the history wall is gone rather than coincident',
  A.BOUNDARIES.firstWallDay === undefined && A.BOUNDARIES.historyLastDay === undefined,
  JSON.stringify(A.BOUNDARIES));

const s = A.survival(ix, ix.cohorts);
// D14->D15 over cohorts mature for D15, both sides on the same installs
check('D14→D15 compares both sides over the same installs',
  s.trialEnd && s.trialEnd.before.available && s.trialEnd.after.available,
  JSON.stringify(s.trialEnd && s.trialEnd.after));
check('D14→D15 change is in percentage points and negative',
  s.trialEnd && s.trialEnd.points < 0, String(s.trialEnd && s.trialEnd.points));
check('there is no second transition to report', s.historyWall === undefined);

const life = A.lifecycleNow(ix, ix.cohorts);
check('trials-started buckets every measurable install exactly once',
  life.inTrial + life.postTrial === 170, JSON.stringify(life));
check('the 2-day-old cohort counts as a trial started', life.inTrial === 20, JSON.stringify(life));

/* The usage-based lifecycle is what the tiles show, because it can see every
   active install — including ones older than the counter, whose cohort size was
   never observed but whose age is exact. The only cohort pinging on LAST is the
   pre-counter one, 7 installs at 60 days old — squarely past the trial. Under
   the old cohort-size lifecycle those 7 were invisible, which is exactly the
   bug: the most established users the app had, counted as nothing. */
const liveNow = A.lifecycleActive(ix, LAST);
check('active lifecycle counts everyone who pinged, not just measurable cohorts',
  liveNow.inTrial + liveNow.postTrial === liveNow.total,
  JSON.stringify(liveNow));
check('a pre-counter install lands in the right stage by its age',
  liveNow.postTrial === 7 && liveNow.total === 7, JSON.stringify(liveNow));
check('...which lifecycleNow alone would have missed',
  A.lifecycleNow(ix, ix.cohorts).postTrial !== liveNow.postTrial);

/* --------------------------------------------------------- monetization */

const ages = A.purchaseAges(ix);
const byKey = {};
ages.buckets.forEach((b) => { byKey[b.key] = b.count; });
check('purchase at D5 lands in the trial bucket', byKey.d0_7 === 2, JSON.stringify(byKey));
check('purchase at D15 gets its own bucket (the day the trial ends)', byKey.d15 === 3, JSON.stringify(byKey));
check('purchase at D25 lands in D22–30', byKey.d22_30 === 1, JSON.stringify(byKey));
check('purchase ages total to every purchase seen', ages.total === 6, String(ages.total));

const conv30 = A.conversion(ix, ix.cohorts, 30);
// only C1 has had 30 days; 6 of its 100 bought within 30 days
check('30-day conversion only counts cohorts that had 30 days',
  conv30.of === 100 && conv30.cohorts === 1 && conv30.immature === 2, JSON.stringify(conv30));
check('30-day conversion is 6%', near(conv30.pct, 6), String(conv30.pct));

/* -------------------------------------------------------- active shape */

const abc = A.activeByCohort(ix, LAST);
check('active-by-cohort counts pre-counter installs', abc.preTracking === 7, JSON.stringify(abc.preTracking));
check('active-by-cohort rows carry the install age',
  abc.rows.every((r) => typeof r.age === 'number'));

/* An install older than the counter still knows its own age — the ping carries
   the install date. What is missing is its cohort's SIZE, so it can be charted
   and aged but never given a retention percentage. Losing the age along with
   the percentage is the bug this pins. */
const oldRow = abc.rows.filter((r) => r.cohort === OLD)[0];
check('a pre-counter install is charted, not dropped', !!oldRow, JSON.stringify(abc.rows.map((r) => r.cohort)));
check('...at its true age', oldRow && oldRow.age === 60, oldRow && String(oldRow.age));
check('...and flagged as unmeasurable', oldRow && oldRow.measurable === false, JSON.stringify(oldRow));
check('measurable cohorts are still marked measurable',
  abc.rows.filter((r) => r.cohort !== OLD).every((r) => r.measurable === true));
check('rows run youngest first', abc.rows.map((r) => r.age).every((a, i, arr) => i === 0 || arr[i - 1] <= a),
  abc.rows.map((r) => r.age).join(','));

/* ------------------------------------------- a cohort against its own normal */

/* The bar tooltip's three comparisons. Every one of them is about ONE cohort,
   which is the only way "is this a strong day for these people" can be asked:
   the app's own busy day says nothing about a cohort of eight. */
const normC1 = A.cohortNorm(ix, C1, LAST, A.range('2026-06-16', LAST));
check('a cohort norm reads its own day', normC1.now === A.countOn(ix, LAST, C1), JSON.stringify(normC1.now));
check('...and the day before it', normC1.prev === A.countOn(ix, A.addDays(LAST, -1), C1),
  JSON.stringify(normC1.prev));
check('...over only the days the counter holds',
  normC1.all && normC1.all.days === ix.days.filter((d) => d >= C1 && d <= LAST).length,
  JSON.stringify(normC1.all));
check('...and only the range days, for the range average',
  normC1.range && normC1.range.days === ix.days.filter((d) => d >= '2026-06-16' && d <= LAST).length,
  JSON.stringify(normC1.range));

/* A cohort does not exist before its own install day, and averaging those days
   in as zeroes would make every cohort's normal a function of how much history
   it missed — the youngest would always look strongest. */
const normC3 = A.cohortNorm(ix, C3, LAST, A.range(FIRST, LAST));
check('a cohort is never averaged over days before it existed',
  normC3.all && normC3.all.days === ix.days.filter((d) => d >= C3 && d <= LAST).length,
  JSON.stringify(normC3.all));
check('...so its average is of its own life, not of the journal',
  normC3.all && normC3.all.days <= 3, JSON.stringify(normC3.all));

/* And a term with nothing to average says so, rather than reporting a change
   from a number nobody has. */
const normBorn = A.cohortNorm(ix, C3, C3, A.range(C3, C3));
check('the day before a cohort exists is unknown, not zero', normBorn.prev === null,
  JSON.stringify(normBorn.prev));

/* An install older than the counter is charted, so it is normed too. */
const normOld = A.cohortNorm(ix, OLD, LAST, A.range(FIRST, LAST));
check('a pre-counter cohort still gets a normal', normOld.all && normOld.all.days > 0,
  JSON.stringify(normOld));

/* A cohort also carries the two things that need no comparison to be read:
   what it started with, and its own best day. */
const normDay1 = A.cohortNorm(ix, C3, A.addDays(C3, 1), A.range(C3, LAST));
check('a cohort norm knows what installed', normDay1.size === 20, JSON.stringify(normDay1.size));
check('...and how much of that is still here',
  normDay1.now === 12 && near(normDay1.retained, 60), JSON.stringify([normDay1.now, normDay1.retained]));
check('...and its best day, with the day of its life it fell on',
  normDay1.peak && normDay1.peak.count === 20 && normDay1.peak.age === 0, JSON.stringify(normDay1.peak));

/* A cohort born before the counter has no denominator and never will, so the
   share is absent rather than zero — the one thing about those installs we
   genuinely cannot say. */
const normPre = A.cohortNorm(ix, OLD, LAST, A.range(FIRST, LAST));
check('a pre-counter cohort reports no share of what installed',
  normPre.size === null && normPre.retained === null, JSON.stringify([normPre.size, normPre.retained]));
check('...but still gets a normal', normPre.all && normPre.all.days > 0, JSON.stringify(normPre.all));

/* ------------------------------------------- the same age, across cohorts */

/* The other axis of a bar. C1 and C2 have both lived through a day 1 (60 of
   100 and 30 of 50), so for C3's own day 1 the typical bar is their median and
   the typical RATE is what makes two cohorts of different sizes comparable. */
const age1 = A.ageNorm(ix, 1, LAST, C3);
check('an age is compared across the cohorts that reached it', age1.cohorts === 2, JSON.stringify(age1));
check('...as the median bar', age1.median === 45, String(age1.median));
check('...and as a retention rate', near(age1.retention.pct, 60), JSON.stringify(age1.retention));

/* Yesterday's bar in the same slot is a DIFFERENT cohort, one day younger at
   the time — which is what "the D1 bar yesterday" means on a chart of ages. */
check('the same slot yesterday is the cohort one day younger', age1.yesterday === 12,
  String(age1.yesterday));

/* The cohort being asked about is never part of the normal it is measured
   against. */
const age1b = A.ageNorm(ix, 1, LAST, C1);
check('the subject cohort is excluded from its own comparison',
  age1b.cohorts === 2 && age1b.median === 21, JSON.stringify([age1b.cohorts, age1b.median]));

/* And a view of a past day never borrows from its own future. */
const early = A.ageNorm(ix, 2, '2026-06-01', null);
check('no cohort counts before it has reached that age',
  early.cohorts === 0 && early.retention === null, JSON.stringify(early));
check('a slot nobody was born into is unknown, not zero',
  A.ageNorm(ix, 1, '2026-06-01', null).yesterday === null,
  JSON.stringify(A.ageNorm(ix, 1, '2026-06-01', null).yesterday));

const pre = A.preTrackingCohorts(ix);
check('pre-counter cohorts are listed on their own', pre.length === 1 && pre[0].cohort === OLD, JSON.stringify(pre));
check('with age, last-seen and active counts',
  pre[0].age === 60 && pre[0].lastSeen === LAST && pre[0].activeLatest === 7, JSON.stringify(pre[0]));
check('and they never leak into a retention denominator',
  A.retentionAt(ix, ix.cohorts, 1).of === 170);

check('returning excludes installs born that day',
  A.returningOn(ix, C3) === 0 && A.newOn(ix, C3) === 20,
  A.returningOn(ix, C3) + '/' + A.newOn(ix, C3));

// the floor never exceeds the cohort size, and never sums days
const floor = A.peakOver(ix, [C1], C1, LAST);
check('a window floor is a max, not a sum', floor === 100, String(floor));

/* ------------------------------------------- attendance vs survival
 *
 * `retentionAt` counts installs that opened on EXACTLY day N, so a cohort whose
 * members each open a couple of days a week reads as a sawtooth and every
 * trough reads as churn. A purpose-built cohort with exactly that shape:
 * 20 installs, then 3, 0, 4, 1, 0, 2, 3 opens across D1..D7. Nobody left — they
 * are taking days off — and the two functions have to say different things
 * about it. */
const X = '2026-06-01', Y = '2026-06-28', XLAST = '2026-06-30';
const flick = {};
put(flick, X, X, 20);
[3, 0, 4, 1, 0, 2, 3].forEach((n, i) => { if (n) put(flick, A.addDays(X, i + 1), X, n); });
put(flick, Y, Y, 10);                 // 2 days old: too young for a whole window
put(flick, XLAST, X, 1);              // pins `last` so maturity is well defined
const fx = A.index({ open: shape(flick) });

const w1 = A.presenceAt(fx, [X], 1);
check('the alive floor is a MAX over the window, never a sum',
  w1.alive === 4 && w1.dayCount === 13, JSON.stringify(w1));
check('...and it reads as a share of the cohort', near(w1.alivePct, 20), String(w1.alivePct));
check('day-exact retention sees only the one day and reports less',
  near(A.retentionAt(fx, [X], 1).pct, 15), String(A.retentionAt(fx, [X], 1).pct));
check('so survival is strictly above attendance for a cohort taking days off',
  w1.alivePct > w1.dayOnePct, `${w1.alivePct} vs ${w1.dayOnePct}`);

/* Day N is counted INSIDE the sweep rather than fetched from `retentionAt`,
   because the two disagree about which cohorts are eligible — this one needs
   the whole window, that one only needs day N. Comparing them across different
   denominators can put attendance ABOVE survival, which is arithmetically
   impossible for the same installs and read as a bug in the data. Since the
   window's maximum includes its own first day, this can never invert. */
check('the day-exact figure is measured over the window-eligible cohorts',
  near(w1.dayOnePct, 15), String(w1.dayOnePct));
check('and survival can never plot below attendance, at any age',
  A.presenceCurve(fx, [X], 60).every((p) => p.alivePct >= p.dayOnePct));
const mixedAges = A.presenceCurve(ix, ix.cohorts, 30);
check('...including over a fixture with cohorts of several different ages',
  mixedAges.length > 0 && mixedAges.every((p) => p.alivePct >= p.dayOnePct));
check('intensity is opens per alive install per window day',
  near(w1.intensity, 13 / (4 * 7)), String(w1.intensity));
check('the day share is the smoothed version of the day-exact number',
  near(w1.dayPct, (13 / (20 * 7)) * 100), String(w1.dayPct));

/* Maturity is measured at the END of the window. A cohort old enough for day 0
   but not for day 6 would contribute a truncated window whose max is short by
   the days it has not lived — excluded, and counted, never averaged in. */
const w0 = A.presenceAt(fx, [X, Y], 0);
check('a cohort too young for the WHOLE window is excluded, not truncated',
  w0.cohorts === 1 && w0.immature === 1 && w0.of === 20, JSON.stringify(w0));

/* ---- one age, every weekly cohort: the only shape that shows a TREND.
   A pooled curve dilutes a real gain against history and dilutes it further the
   more installs arrive; a median split stops contrasting once the change ages
   past the midpoint. A cohort's own point does neither. */
const byWeek = A.presenceByWeek(fx, [X, Y], 1);
check('weekly cohorts come back in birth order, one point each',
  byWeek.length === 2 && byWeek[0].key < byWeek[1].key,
  byWeek.map((w) => w.key).join(','));
check('a week that cannot answer yet says so rather than reading zero',
  byWeek[1].available === false && byWeek[1].alivePct === null, JSON.stringify(byWeek[1]));
check('and a week that can carries the same floor the pooled call gives',
  near(byWeek[0].alivePct, A.presenceAt(fx, [X], 1).alivePct), String(byWeek[0].alivePct));

/* A week is PARTIAL when only some of its days have lived the whole window —
   a real answer over fewer installs, which is not the same as no answer, and
   the UI marks it instead of dropping the point. */
const mixWeek = {};
put(mixWeek, '2026-06-01', '2026-06-01', 10);   // Monday: old enough
put(mixWeek, '2026-06-06', '2026-06-06', 10);   // Saturday, same week: not
put(mixWeek, '2026-06-08', '2026-06-01', 4);
put(mixWeek, '2026-06-10', '2026-06-01', 1);
const mixIx = A.index({ open: shape(mixWeek) });
const mixed = A.presenceByWeek(mixIx, mixIx.cohorts, 1)[0];
check('a half-mature week reports on the days that qualify and flags itself',
  mixed.partial === true && mixed.cohorts === 1 && mixed.immature === 1, JSON.stringify(mixed));
check('...and its denominator is only the days it could answer for',
  mixed.of === 10, String(mixed.of));

/* ---- a fixed-date split, because the median one expires. */
const sp = A.splitCohortsAt([C1, C2, C3], C2);
check('a cohort born ON the split day counts as recent, not earlier',
  sp.recent.includes(C2) && !sp.earlier.includes(C2), JSON.stringify(sp));
check('and the split keeps every cohort exactly once',
  sp.earlier.length + sp.recent.length === 3);
check('no split day puts everything in earlier rather than guessing one',
  A.splitCohortsAt([C1, C2], null).earlier.length === 2);

/* The window costs (win - 1) days of reach at the end. Stated, not padded. */
const pc = A.presenceCurve(fx, [X], 60), rc = A.curve(fx, [X], 60);
check('the window curve ends 6 days before the day-exact one',
  rc.length - pc.length === A.PRESENCE_WINDOW - 1,
  `curve ${rc.length} vs presence ${pc.length}`);
check('and every point on it carries its own denominator',
  pc.every((p) => p.of === 20 && p.cohorts === 1));

/* ------------------------------------------------------------- funnel */

const f = A.funnel([
  { impressions: 1000, pageViews: 100, downloads: 10 },
  { impressions: 1000, pageViews: 100, downloads: 30 },
]);
check('funnel rates are computed on the totals',
  near(f.impToPage, 10) && near(f.pageToDownload, 20) && near(f.impToDownload, 2), JSON.stringify(f));
check('funnel of nothing yields null rates, not NaN', A.funnel([]).impToPage === null);

/* ------------------------------------------------------------- events */

const evs = [
  { id: 'a', date: '2026-06-10', category: 'RELEASE', title: 'v1.2' },
  { id: 'b', date: '2026-07-30', category: 'MARKETING', title: 'Meta on' },
];
check('events filter to the window', A.eventsBetween(evs, '2026-06-01', '2026-06-30').length === 1);
check('every category has a colour', Object.keys(A.EVENT_CATEGORIES)
  .every((k) => /^#[0-9a-f]{6}$/i.test(A.EVENT_CATEGORIES[k].color)));

const ba = A.beforeAfter(ix, [], { date: '2026-06-14' }, 7);
check('before/after excludes the event day itself',
  ba.before.to === '2026-06-13' && ba.after.from === '2026-06-15',
  ba.before.to + ' | ' + ba.after.from);
const d7metric = ba.metrics.filter((m) => m.label === 'D7 retention')[0];
check('before/after reports an unavailable retention rather than 0',
  d7metric && (d7metric.available === false || typeof d7metric.delta === 'number'),
  JSON.stringify(d7metric));

/* Money and purchase counts come from the LEDGER, and the subscribe ping keeps
   its own name beside them: the ping fires a launch or two after the
   transaction, so reading it as "purchases" books a shift in the LAG against
   the event. With no ledger passed there is nothing to say, and the rows are
   absent rather than zero. */
const baRow = (b, label) => b.metrics.filter((m) => m.label === label)[0];
check('the ping row is not called "purchases" any more',
  !baRow(ba, 'Purchases') && baRow(ba, 'Subscribe pings'),
  ba.metrics.map((m) => m.label).join(' | '));
check('and with no ledger there is no money row', !baRow(ba, 'Revenue'));
const baSales = A.beforeAfter(ix, [], { date: '2026-06-14' }, 7, {
  '2026-06-12': { sales: 1, revenue: 4.99 },
  '2026-06-16': { sales: 3, revenue: 29.97 },
});
check('the ledger fills the purchase row', baRow(baSales, 'Purchases').before === 1 &&
  baRow(baSales, 'Purchases').after === 3, JSON.stringify(baRow(baSales, 'Purchases')));
check('and the money row, as money', baRow(baSales, 'Revenue').kind === 'money' &&
  Math.abs(baRow(baSales, 'Revenue').delta - 24.98) < 0.001,
  JSON.stringify(baRow(baSales, 'Revenue')));
/* The event's own day is excluded from both windows for the ledger too — it is
   usually half a day of each. */
check('and the event day itself is in neither window',
  A.beforeAfter(ix, [], { date: '2026-06-14' }, 7, { '2026-06-14': { sales: 9, revenue: 90 } })
    .metrics.filter((m) => m.label === 'Purchases')[0].delta === 0);

/* ------------------------------------------------------------- platform */

/* One cohort day now arrives as two rows, one per platform. Everything above
   ran on a fixture with no platform at all, which is the shape the counter
   wrote before the marker existed — that it still indexes is the point. */
const PDAY = '2026-06-30', PC1 = '2026-06-29';
const prow = (day, cohorts) => ({
  day,
  total: cohorts.reduce((a, c) => a + c.count, 0),
  cohorts,
});
const preport = {
  open: [
    prow(PC1, [
      { cohort: PC1, platform: 'I', count: 30 },
      { cohort: PC1, platform: 'A', count: 10 },
    ]),
    prow(PDAY, [
      { cohort: PC1, platform: 'I', count: 12 },
      { cohort: PC1, platform: 'A', count: 3 },
      { cohort: PDAY, platform: 'I', count: 5 },
      { cohort: PDAY, count: 2 },                    // pre-marker build
    ]),
  ],
  sub: [prow(PDAY, [{ cohort: PC1, platform: 'A', count: 1 }])],
};

const pix = A.index(preport);
check('two platform rows for one cohort day are pooled, not overwritten',
  A.cohortSize(pix, PC1) === 40, String(A.cohortSize(pix, PC1)));
check('D1 pools both platforms', near(A.retentionAt(pix, [PC1], 1).pct, 37.5),
  String(A.retentionAt(pix, [PC1], 1).pct));

/* A PLATFORM SLICE IS STRICT. Pick iOS and you get the pings that said iOS:
   12 + 5 on PDAY, and not the 2 that named no store.

   This pooled the unattributed pings into every slice for a while, so that a
   pre-marker build still appeared somewhere rather than in no view at all. It
   was the right trade while unattributed was a small tail and the wrong one
   once it was the majority — at three-quarters unattributed, iOS read 23 and
   Android 29 against a combined 30, and the two numbers that were true (1 and
   7) were invisible behind the shared pool. Nothing is hidden by strictness,
   because COMBINED is the unfiltered index and still counts every ping. */
const pios = A.index(preport, 'ios');
check('the iOS slice is iOS pings and nothing else',
  A.cohortSize(pios, PC1) === 30 && A.activeOn(pios, PDAY) === 17,
  A.cohortSize(pios, PC1) + ' / ' + A.activeOn(pios, PDAY));
check('the iOS slice retains at 40%', near(A.retentionAt(pios, [PC1], 1).pct, 40),
  String(A.retentionAt(pios, [PC1], 1).pct));
check('a slice still reports what it left out',
  A.unattributedOn(pios, PDAY) === 2, String(A.unattributedOn(pios, PDAY)));
check('an unfiltered index leaves nothing out, so it has no unattributed count',
  A.unattributedOn(pix, PDAY) === 0, String(A.unattributedOn(pix, PDAY)));

const pand = A.index(preport, 'android');
check('the Android slice is Android pings and nothing else',
  A.cohortSize(pand, PC1) === 10 && A.activeOn(pand, PDAY) === 3,
  A.cohortSize(pand, PC1) + ' / ' + A.activeOn(pand, PDAY));

/* The property that makes the page checkable, and the whole reason for the
   change: the three buckets ADD UP to the combined total. They used to sum
   past it, by exactly the unattributed count, because that count was in both. */
check('the two slices plus the unattributed pings equal the combined total',
  A.activeOn(pios, PDAY) + A.activeOn(pand, PDAY) + A.unattributedOn(pios, PDAY)
    === A.activeOn(pix, PDAY),
  A.activeOn(pios, PDAY) + ' + ' + A.activeOn(pand, PDAY) + ' + ' +
    A.unattributedOn(pios, PDAY) + ' vs ' + A.activeOn(pix, PDAY));
check('and neither slice can exceed the combined total',
  A.activeOn(pios, PDAY) <= A.activeOn(pix, PDAY) && A.activeOn(pand, PDAY) <= A.activeOn(pix, PDAY));
/* Both slices report the same figure for what neither of them holds. */
check('what was left out is the same number whichever slice you are in',
  A.unattributedOn(pios, PDAY) === A.unattributedOn(pand, PDAY),
  A.unattributedOn(pios, PDAY) + ' vs ' + A.unattributedOn(pand, PDAY));
check('a filtered index says what it is a slice of', pand.platform === 'android', pand.platform);

check('the split is counted before the filter, so a slice can still show it',
  JSON.stringify(A.platformsOn(pand, PDAY)) === JSON.stringify({ I: 17, A: 3, U: 2 }),
  JSON.stringify(A.platformsOn(pand, PDAY)));
check('the split still books unattributed pings under U, never under a store',
  pix.platformSplit.open.U === 2 && pix.platformSplit.sub.A === 1,
  JSON.stringify(pix.platformSplit));
check('the unfiltered index is unchanged by the split',
  pix.platform === 'all' && A.activeOn(pix, PDAY) === 22, String(A.activeOn(pix, PDAY)));

/* ------------------------------------------------------- purchase rows

   The per-purchase list, which exists because every aggregate on the App usage
   view hides the two things you need at three purchases: which store each one
   was on, and whether two of them are the same ping counted twice. */

const R0 = '2026-08-11', R1 = '2026-08-12', R2 = '2026-08-13';
const rrow = (day, cohorts) => ({
  day,
  total: cohorts.reduce((a, c) => a + c.count, 0),
  cohorts: cohorts.map((c) => Object.assign({ key: c.cohort.replace(/^20(\d\d)-(\d\d)-(\d\d)$/, '$2$3$1') + (c.platform || 'U') }, c)),
});

/* Two buyers who installed on different days, plus one cohort that appears on
   two ADJACENT days — the retry fingerprint. */
const rix = A.index({
  open: [],
  sub: [
    rrow(R0, [{ cohort: '2026-07-30', platform: 'A', count: 1 }]),
    rrow(R1, [{ cohort: '2026-07-30', platform: 'A', count: 1 },
              { cohort: '2026-08-01', platform: 'U', count: 1 }]),
    rrow(R2, [{ cohort: '2026-06-01', platform: 'I', count: 2 }]),
  ],
});
const prows = A.purchaseRows(rix);

check('every purchase is a row of its own', prows.length === 4, String(prows.length));
check('newest arrival first, so the list reads as what just happened',
  prows[0].day === R2 && prows[prows.length - 1].day === R0,
  prows.map((r) => r.day).join(','));
check('a row carries the store the aggregate sums away',
  prows[0].platform === 'I' && prows.some((r) => r.platform === 'A'),
  prows.map((r) => r.platform).join(','));
check('a ping with no marker is "U", not folded into a store',
  prows.filter((r) => r.platform === 'U').length === 1,
  prows.map((r) => r.platform).join(','));
check('age is the exact gap between installing and paying',
  prows[0].age === A.ageDays('2026-06-01', R2), String(prows[0].age));
check('a count above one on a single row is kept, not split into rows',
  prows[0].count === 2, String(prows[0].count));

/* The suspicion, and — more importantly — what it must NOT accuse. */
const flagged = A.suspectRetries(prows);
check('the same cohort on two adjacent days is flagged as a possible retry',
  !!flagged[R0 + '|' + prows.find((r) => r.day === R0).key] &&
  !!flagged[R1 + '|' + prows.find((r) => r.day === R1 && r.platform === 'A').key],
  JSON.stringify(Object.keys(flagged)));
check('and only those two rows are flagged — a shared cohort alone is ordinary',
  Object.keys(flagged).length === 2, JSON.stringify(Object.keys(flagged)));

/* Two buyers born the same day who paid a fortnight apart are not a retry, and
   flagging them would tell the reader a real sale might not have happened. */
const far = A.purchaseRows(A.index({
  open: [],
  sub: [
    rrow('2026-08-01', [{ cohort: '2026-07-01', platform: 'I', count: 1 }]),
    rrow('2026-08-15', [{ cohort: '2026-07-01', platform: 'I', count: 1 }]),
  ],
}));
check('the same cohort far apart is never flagged',
  Object.keys(A.suspectRetries(far)).length === 0,
  JSON.stringify(A.suspectRetries(far)));

check('a zero count is not a purchase', A.purchaseRows(A.index({
  open: [], sub: [rrow('2026-08-01', [{ cohort: '2026-07-01', platform: 'I', count: 0 }])],
})).length === 0);
check('no subscribe rows is an empty list, not a throw',
  A.purchaseRows(A.index({ open: [], sub: [] })).length === 0);

/* The list is what the platform tiles are: always the whole picture, because
   the store is one of its own columns. */
const rslice = A.index({
  open: [],
  sub: [rrow(R1, [{ cohort: '2026-07-30', platform: 'A', count: 1 },
                  { cohort: '2026-08-01', platform: 'I', count: 1 }])],
}, 'ios');
check('the list ignores the platform filter, since store is a column of it',
  A.purchaseRows(rslice).length === 2, String(A.purchaseRows(rslice).length));

/* Plans. From the plan-letter release `sub` is a purchase made on this install
   and carries its plan; a letterless row is an older build's `sub` and still
   counts exactly as it always did. `rst` / `lap` are their own routes and never
   reach the purchase counters. */
const planIx = A.index({
  open: [],
  sub: [rrow(R1, [{ cohort: '2026-08-01', platform: 'I', slot: 'Y', plan: 'Y', count: 1 },
                  { cohort: '2026-07-01', platform: 'I', count: 1 }])],
  rst: [rrow(R1, [{ cohort: '2026-06-01', platform: 'A', slot: 'M', plan: 'M', count: 3 }])],
  lap: [rrow(R1, [{ cohort: '2026-05-01', platform: 'I', slot: 'Y', plan: 'Y', count: 2 }])],
});
check('planned and legacy subscribes both count as purchases, restores and lapses do not',
  A.purchasesOn(planIx, R1) === 2, String(A.purchasesOn(planIx, R1)));
check('restores and lapses are counted on their own routes',
  A.eventsOn(planIx, 'rst', R1) === 3 && A.eventsOn(planIx, 'lap', R1) === 2,
  A.eventsOn(planIx, 'rst', R1) + '/' + A.eventsOn(planIx, 'lap', R1));
const pr = A.purchaseRows(planIx);
check('a purchase row carries its plan, a legacy one carries none',
  pr.some((r) => r.plan === 'Y') && pr.some((r) => r.plan === null) && pr.length === 2,
  JSON.stringify(pr.map((r) => r.plan)));
/* How a sale was known: the lambda hands back `evidence` on sub rows, joined
   to the cohort key the same ping was counted under. */
const evRow = Object.assign(rrow(R1, [
  { cohort: '2026-09-24', platform: 'A', slot: 'Y', plan: 'Y', count: 2, key: '092426AY-P' },
  { cohort: '2026-09-01', platform: 'I', slot: 'M', plan: 'M', count: 1, key: '090126IM-P' },
  { cohort: '2026-08-01', platform: 'I', slot: 'Y', plan: 'Y', count: 1, key: '080126IY-P' },
]), { evidence: [
  { key: '092426AY-P', evidence: 'V', count: 1 },
  { key: '092426AY-P', evidence: 'S', count: 1 },
  { key: '090126IM-P', evidence: 'V', count: 1 },
] });
const evIx = A.index({ open: [], sub: [evRow] });
const ev = A.saleEvidenceOn(evIx, R1);
check('a day\'s sales split by how they were known', ev.V === 2 && ev.S === 1, JSON.stringify(ev));
check('and a sale with no evidence is neither, not store-only',
  A.purchasesOn(evIx, R1) - ev.V - ev.S === 1, String(A.purchasesOn(evIx, R1)));
const evAndroid = A.saleEvidenceOn(A.index({ open: [], sub: [evRow] }, 'android'), R1);
check('the split obeys the platform filter', evAndroid.V === 1 && evAndroid.S === 1, JSON.stringify(evAndroid));
const evRows = A.purchaseRows(evIx);
const rowOf = (k) => evRows.find((r) => r.key === k);
check('a purchase row carries its own evidence',
  rowOf('092426AY-P').verified === 1 && rowOf('092426AY-P').storeOnly === 1 &&
    rowOf('090126IM-P').verified === 1 && rowOf('080126IY-P').verified === 0 && rowOf('080126IY-P').storeOnly === 0,
  JSON.stringify(evRows));
check('a day with no evidence reads as none', A.saleEvidenceOn(planIx, R1).V === 0 && A.saleEvidenceOn(planIx, R1).S === 0);

check('the plan letters have names on all three routes',
  A.planName('P') === 'Promo year' && A.slotName('rst', 'M') === 'Monthly' &&
    A.slotName('lap', 'F') === 'Founder year' && A.planName(null) === 'Plan unknown');
check('the report routes include rst and lap', A.KINDS.includes('rst') && A.KINDS.includes('lap'));
check('the report routes include the reading-kind and morning-card routes',
  A.KINDS.includes('rdg') && A.KINDS.includes('mbp'));
check('reading kinds and the morning card are per-letter, so their totals are not people',
  !A.isHeadcount('rdg') && !A.isHeadcount('mbp'));
check('the reading-kind letters are named',
  A.slotName('rdg', 'M') === 'Morning baseline' && A.slotName('rdg', 'T') === 'Training',
  A.slotName('rdg', 'M'));
check('the morning card letters are named',
  A.slotName('mbp', 'T') === 'Took the reading' && A.slotName('mbp', 'X') === 'Closed',
  A.slotName('mbp', 'X'));

check('the review-ask route is reported, carries no letter, and is a headcount',
  A.KINDS.includes('rvw') && A.isHeadcount('rvw') && !A.PER_LETTER.rvw);

/* ---------------------------------------------------------- activation */

/* Activation is the one counter whose rows really do count people, since the
   app sends it once per install ever. The fixture:

     C1 (100 installs)  60 activate on day 0, 10 more on D3, 5 more on D20
     C2 (50 installs)   20 activate on day 0
     C3 (20 installs)   8 activate on day 0

   so day 0 is 88/170, by D7 is 98/170, and by D30 only C1 is old enough
   (75/100). Methods are counted across every row. */
const act = {};
const putM = (day, cohort, methods) => { (act[day] = act[day] || {})[cohort] = methods; };
putM(C1, C1, { B: 40, F: 15, W: 5 });
putM(A.addDays(C1, 3), C1, { F: 10 });
putM(A.addDays(C1, 20), C1, { W: 5 });
putM(C2, C2, { B: 12, F: 8 });
putM(C3, C3, { F: 8 });

const shapeAct = (map) => Object.keys(map).sort().map((day) => ({
  day,
  total: Object.values(map[day]).reduce((a, m) => a + Object.values(m).reduce((x, y) => x + y, 0), 0),
  cohorts: Object.keys(map[day]).reduce((rows, cohort) => rows.concat(
    Object.keys(map[day][cohort]).map((method) => ({
      cohort, platform: 'I', method, count: map[day][cohort][method],
    })),
  ), []),
}));

const aix = A.index({ open: shape(open), sub: shape(sub), act: shapeAct(act) });

const a0 = A.activation(aix, aix.cohorts, 0);
check('activation on day 0 pools every cohort', a0.kept === 88 && a0.of === 170, JSON.stringify(a0));
check('and reads 51.76%', near(a0.pct, (88 / 170) * 100), String(a0.pct));

const a7 = A.activation(aix, aix.cohorts, 7);
// C3 is two days old, so it cannot have had seven days to activate.
check('D7 activation excludes the cohort too young for it',
  a7.of === 150 && a7.immature === 1, JSON.stringify(a7));
check('D7 activation counts C1\'s D3 stragglers but not its D20 ones',
  a7.kept === 70 + 20, JSON.stringify(a7));

const a30 = A.activation(aix, aix.cohorts, 30);
check('D30 activation is C1 alone, all 75 of them',
  a30.of === 100 && a30.kept === 75 && a30.cohorts === 1, JSON.stringify(a30));

check('activations on a day are counted whole', A.activationsOn(aix, C1) === 60, String(A.activationsOn(aix, C1)));
check('a day with no activation ping is 0, never a throw',
  A.activationsOn(aix, A.addDays(C1, 1)) === 0);

const split = A.methodsOver(aix, A.range(FIRST, LAST));
check('the method split pools every row',
  split.B === 52 && split.F === 41 && split.W === 10, JSON.stringify(split));

/* A platform slice is strict for activations exactly as it is for opens: the
   whole fixture says iOS, so Android sees none of it. */
const androidAct = A.index({ open: shape(open), sub: shape(sub), act: shapeAct(act) }, 'android');
check('an Android slice keeps none of an all-iOS activation set',
  A.activationsOn(androidAct, C1) === 0 && A.activation(androidAct, androidAct.cohorts, 0).kept === 0);

/* Day 0 is where a working onboarding puts nearly everything, so the age
   buckets have to separate it from the recoveries that follow. */
const actAges = A.activationAges(aix);
check('activation ages total every activation', actAges.total === 103, JSON.stringify(actAges.total));
check('and the first bucket holds the same-day ones plus C1\'s D3',
  actAges.buckets[0].count === 98, JSON.stringify(actAges.buckets));

/* A report with no `act` key at all — every dashboard cached before this
   shipped — must read as "no activations", never as a crash. */
const legacy = A.index({ open: shape(open), sub: shape(sub) });
check('a report with no activation rows is empty, not broken',
  A.activationsOn(legacy, C1) === 0 && A.activation(legacy, legacy.cohorts, 0).kept === 0);

/* ------------------------------------------------------------ measuring

   The reading counter (`hrv`), which shipped LATER than the other three. Its
   whole value is that it is the open counter's twin — both one per install per
   Eastern day — so their ratio is a share of people. Its whole risk is that the
   days before it existed look exactly like days on which nobody measured. */

const HRV_FIRST = '2026-06-16';
const hrv = {};
put(hrv, HRV_FIRST, C2, 9);                 // C2's D1: 9 of 50
put(hrv, '2026-06-21', C1, 4);              // C1's D21: 4 of 100
put(hrv, '2026-06-22', C2, 6);              // C2's D7: 6 of 50
put(hrv, C3, C3, 8);                        // C3's D0: 8 of 20
put(hrv, '2026-06-29', C3, 5);              // C3's D1: 5 of 20

const mix = A.index({ open: shape(open), sub: shape(sub), hrv: shape(hrv) });

check('the reading counter\'s own start day is found', mix.hrvFirst === HRV_FIRST, String(mix.hrvFirst));
check('a day before it is unknown, a day after it is known',
  A.hrvKnown(mix, '2026-06-15') === false && A.hrvKnown(mix, HRV_FIRST) === true);

/* The rule the whole module turns on: a busy day before the counter shipped is
   NOT a day on which nobody measured. C2's own day 0 had 50 installs on the
   app and no reading rows, and reporting that as 0% would be a claim about
   people made out of a deploy date. */
check('a pre-counter day with real actives reads null, never 0%',
  A.measureShare(mix, C2) === null && A.activeOn(mix, C2) === 62,
  String(A.activeOn(mix, C2)));
check('a covered day reports the share of the people who were there',
  near(A.measureShare(mix, '2026-06-21'), 40), String(A.measureShare(mix, '2026-06-21')));
check('a covered day on which nobody measured is a real 0%',
  A.measureShare(mix, '2026-06-18') === 0, String(A.measureShare(mix, '2026-06-18')));

const rate = A.measureRate(mix, A.range(FIRST, LAST));
check('the window rate pools install-days on both sides',
  rate.readings === 32 && rate.active === 158, JSON.stringify(rate));
check('and leaves the pre-counter days out of both, counting them',
  rate.days === 15 && rate.blind === 16, JSON.stringify(rate));
check('the pooled rate is readings over install-days', near(rate.pct, (32 / 158) * 100), String(rate.pct));

/* A share above 100% is information, not a bug: a reading saved either side of
   midnight Eastern, or on a launch whose open ping was lost offline, lands in a
   day without its open. Clamping it would hide the only signal that says the
   two counters have drifted. */
const drifted = A.index({
  open: shape({ [C3]: { [C3]: 4 } }),
  hrv: shape({ [C3]: { [C3]: 5 } }),
});
check('a drifted day is reported above 100%, not clamped',
  near(A.measureShare(drifted, C3), 125), String(A.measureShare(drifted, C3)));

/* The same day cut by WHO the person was, which the pooled share cannot see: a
   day heavy with installs and a day heavy with regulars reach the same number
   for opposite reasons, and the ratio between the two halves is the only thing
   that says whether the wizard's first reading is landing.

     D1  20 active — 8 first runs, 12 back for a second day
         8 readings — 2 by first runs (25%), 6 by returners (50%)
     D2  5 active, all returning, 2 of them measured (40%) and no first run
         at all, which must read as unknown rather than as a 0% first-run rate */
const D1 = A.addDays(C3, 1), D2 = A.addDays(C3, 2);
const cut = A.index({
  open: shape({ [C3]: { [C3]: 20 }, [D1]: { [C3]: 12, [D1]: 8 }, [D2]: { [C3]: 5 } }),
  hrv: shape({ [C3]: { [C3]: 6 }, [D1]: { [C3]: 6, [D1]: 2 }, [D2]: { [C3]: 2 } }),
});
const cs = A.measureShareSplit(cut, D1);
check('the split reads the numerator off the same cohort key the denominator does',
  cs.fresh.did === 2 && cs.fresh.of === 8 && cs.returning.did === 6 && cs.returning.of === 12,
  JSON.stringify(cs));
check('and each side is a rate over its OWN population, not a part of the whole',
  near(cs.fresh.pct, 25) && near(cs.returning.pct, 50) && near(A.measureShare(cut, D1), 40),
  JSON.stringify(cs));
/* The two halves are the two halves of `activeOn`, and their readings are all
   of the day's readings — so the counts partition even though the rates do not,
   which is what stops a reading from a cohort the open rows never saw being
   dropped on the floor. */
check('the counts behind the two rates account for the whole day',
  cs.fresh.did + cs.returning.did === A.readingsOn(cut, D1) &&
  cs.fresh.of + cs.returning.of === A.activeOn(cut, D1), JSON.stringify(cs));

const cs2 = A.measureShareSplit(cut, D2);
check('a day with nobody of one kind reports unknown for it, never 0%',
  cs2.fresh.of === 0 && cs2.fresh.pct === null && near(cs2.returning.pct, 40),
  JSON.stringify(cs2));

check('the split obeys the counter\'s birthday exactly as the share does',
  A.measureShareSplit(mix, C2) === null && A.measureShareSplit(legacy, LAST) === null);

/* ------------------------------------------------------------- records

   "Is this the best number we have ever had?" The badge on a day tile is one
   line of copy over this function, so every rule that stops it lying lives
   here.

   A twenty-day series, one install per cohort so the arithmetic IS the series:
   sixteen quiet days at 2, then 5, 3, 9, 4. Only the 9 has ever been beaten by
   nothing. */
const REC0 = '2026-07-01';
const rDay = (n) => A.addDays(REC0, n);
const recSeries = [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 5, 3, 9, 4];
const recOpen = {};
recSeries.forEach((n, i) => put(recOpen, rDay(i), rDay(i), n));
const recIx = A.index({ open: shape(recOpen) });
const athOf = (day, opts) => A.dayRecord(recIx, day, A.activeOn, opts);

check('a day above every other day is a record',
  athOf(rDay(18)).isRecord === true && athOf(rDay(18)).best === 5 &&
  athOf(rDay(18)).bestDay === rDay(16), JSON.stringify(athOf(rDay(18))));
check('an ordinary day is not', athOf(rDay(19)).isRecord === false);

/* EVERY OTHER DAY, not just the earlier ones. rDay(16) was the highest thing
   we had when it happened, and it is not the highest thing we have — the badge
   says the second, so a day beaten later must not wear it. */
check('a day beaten LATER is not called a record',
  athOf(rDay(16)).isRecord === false && athOf(rDay(16)).best === 9,
  JSON.stringify(athOf(rDay(16))));

/* STRICTLY GREATER. Matching the best day is not an all-time high, it is a
   tie, and the two are different claims — so a joint top gives nobody the
   badge rather than giving it to both. */
const tieSeries = recSeries.slice(0, 19).concat([9]);
const tieOpen = {};
tieSeries.forEach((n, i) => put(tieOpen, rDay(i), rDay(i), n));
const tieIx = A.index({ open: shape(tieOpen) });
check('a day that only MATCHES the best is not a record',
  A.dayRecord(tieIx, rDay(19), A.activeOn).isRecord === false &&
  A.dayRecord(tieIx, rDay(19), A.activeOn).best === 9,
  JSON.stringify(A.dayRecord(tieIx, rDay(19), A.activeOn)));
check('and neither is the day it tied with',
  A.dayRecord(tieIx, rDay(18), A.activeOn).isRecord === false);

/* "Ever" needs enough history to mean anything, or the third day a counter ran
   is the best day it ever had — trivially, and uselessly. */
check('the bar is a fortnight of comparable days', A.RECORD_MIN_DAYS === 14);
const tooNew = A.index({ open: shape({ [REC0]: { [REC0]: 1 }, [rDay(1)]: { [rDay(1)]: 9 } }) });
check('a series with no history yet claims nothing',
  A.dayRecord(tooNew, rDay(1), A.activeOn).isRecord === false &&
  A.dayRecord(tooNew, rDay(1), A.activeOn).days === 1,
  JSON.stringify(A.dayRecord(tooNew, rDay(1), A.activeOn)));
check('and says how little it had, so the UI can explain its silence',
  athOf(rDay(18)).days === 19 && athOf(rDay(18)).enough === true, JSON.stringify(athOf(rDay(18))));

/* A series that has never moved sits at its maximum every day, and zero is not
   a record however long it has held the top. */
const flatDays = {};
for (let i = 0; i < 20; i++) put(flatDays, rDay(i), rDay(i), 0);
const flatIx = A.index({ open: shape(flatDays) });
check('a series that has never moved has no record in it',
  A.dayRecord(flatIx, rDay(19), A.activeOn).isRecord === false);

/* `comparable` is ONE gate doing two jobs, because they are the same question.
   A counter's pre-ship days would read as zeros, and a history of false lows
   hands the badge to an ordinary day: with the first sixteen days excluded the
   window is [5, 3, 9, 4], where the quiet 4 is now second-best and still not a
   record, and the real high still is one. */
const late = (i, d) => d >= rDay(16);
const lateOpts = { comparable: late, minDays: 3 };
check('days before a counter shipped are excluded rather than counted as lows',
  A.dayRecord(recIx, rDay(19), A.activeOn, lateOpts).isRecord === false &&
  A.dayRecord(recIx, rDay(19), A.activeOn, lateOpts).days === 3,
  JSON.stringify(A.dayRecord(recIx, rDay(19), A.activeOn, lateOpts)));
check('and the real high still holds the record inside that window',
  A.dayRecord(recIx, rDay(18), A.activeOn, lateOpts).isRecord === true);
check('a day the gate refuses makes no claim at all',
  A.dayRecord(recIx, rDay(2), A.activeOn, lateOpts) === null);

/* The other half of the same gate: a rate over a denominator too small to
   divide by. The highest share this app has ever seen must not be the day two
   people opened it and one of them measured — so a thin day leaves the history
   as well as failing to claim the badge. */
const thinDay = (i, d) => A.activeOn(i, d) >= 3;
check('a denominator too small to divide by drops out of both sides',
  A.dayRecord(recIx, rDay(18), A.activeOn, { comparable: thinDay, minDays: 3 }).days === 3,
  JSON.stringify(A.dayRecord(recIx, rDay(18), A.activeOn, { comparable: thinDay, minDays: 3 })));

/* The activation counter gained a birthday for this: `activation` works over
   cohorts, where `first` already excludes the unmeasurable, but a DAY SERIES
   needs to know which days the route was even running. */
const actRec = A.index({ open: shape(open), sub: shape(sub), act: shapeAct(act) });
check('the activation counter has a birthday of its own now',
  actRec.actFirst === C1 && A.actKnown(actRec, C1) === true &&
  A.actKnown(actRec, A.addDays(C1, -1)) === false, String(actRec.actFirst));
check('and a report with no activation rows has none, rather than claiming day one',
  legacy.actFirst === null && A.actKnown(legacy, LAST) === false);

/* Measuring at day N: retention's twin, with one extra exclusion nothing else
   here has — a cohort whose day N fell before the counter shipped is neither
   churned nor too young. */
const m0 = A.measuringAt(mix, mix.cohorts, 0);
check('D0 measuring counts only the cohort the counter could see',
  m0.kept === 8 && m0.of === 20 && m0.cohorts === 1 && m0.blind === 2, JSON.stringify(m0));
check('and reads 40%', near(m0.pct, 40), String(m0.pct));

const m1 = A.measuringAt(mix, mix.cohorts, 1);
check('D1 measuring pools the two covered cohorts',
  m1.kept === 14 && m1.of === 70 && m1.cohorts === 2 && m1.blind === 1, JSON.stringify(m1));

const m7 = A.measuringAt(mix, mix.cohorts, 7);
check('D7 measuring separates too-young from before-the-counter',
  m7.kept === 6 && m7.of === 50 && m7.immature === 1 && m7.blind === 1, JSON.stringify(m7));

const m21 = A.measuringAt(mix, mix.cohorts, 21);
check('D21 measuring is C1 alone', m21.kept === 4 && m21.of === 100 && m21.cohorts === 1, JSON.stringify(m21));

const mCurve = A.measuringCurve(mix, mix.cohorts, 60);
check('the habit curve starts at D0 and stops where nothing is knowable',
  mCurve.length > 0 && near(mCurve[0].pct, 40) && mCurve.length <= 31, String(mCurve.length));

/* The counter's start day is read UNFILTERED. Android shipped the route in its
   own release, so dating it from a platform slice would date it from the wrong
   build — and the slice itself is still strict. */
const iosMix = A.index({ open: shape(open), sub: shape(sub), hrv: shape(hrv) }, 'ios');
check('hrvFirst survives a platform slice that keeps none of the rows',
  iosMix.hrvFirst === HRV_FIRST && A.readingsOn(iosMix, '2026-06-21') === 0);

/* A report cached before the reading counter existed must read as "no readings
   yet", never as a crash and never as a wall of zero percents. */
check('a report with no hrv rows knows nothing rather than claiming zero',
  legacy.hrvFirst === null && A.hrvKnown(legacy, LAST) === false &&
  A.measureShare(legacy, LAST) === null && A.measureRate(legacy, [LAST]).available === false);

/* --------------------------------------------- what readings are taken with

   The daily counter carries the same sensor letter the activation route does.
   Two rules the UI leans on: the letter splits the KEY and never the count (so
   a day's readings still sum to what they always summed to), and a row written
   before the letter shipped is "no sensor", which is NOT the same as a day the
   counter itself was not running. */

const sensed = A.index({
  hrv: [
    { day: C3, total: 9, cohorts: [
      { cohort: C3, platform: 'I', method: 'W', count: 3 },
      { cohort: C3, platform: 'I', method: 'G', count: 2 },
      { cohort: C3, platform: 'A', method: 'F', count: 1 },
      // the same cohort+platform again with no letter: a build that predates it
      { cohort: C3, platform: 'I', method: null, count: 3 },
    ] },
    { day: A.addDays(C3, 1), total: 2, cohorts: [
      { cohort: C3, platform: 'I', method: 'B', count: 2 },
    ] },
  ],
});

check('the sensor letter does not change what a day counts',
  A.readingsOn(sensed, C3) === 9, String(A.readingsOn(sensed, C3)));
check('a day splits by sensor, with the letterless rows disclosed as unknown',
  JSON.stringify(A.hrvMethodsOn(sensed, C3)) === JSON.stringify({ W: 3, G: 2, F: 1, '?': 3 }),
  JSON.stringify(A.hrvMethodsOn(sensed, C3)));
check('Garmin is a sensor of its own',
  A.methodName('G') === 'Garmin watch' && A.METHOD_ORDER.indexOf('G') > -1);
check('the split pools over days',
  A.hrvMethodsOver(sensed, [C3, A.addDays(C3, 1)]).B === 2);
check('a day that named a sensor is separable from one that only has unknowns',
  A.hrvMethodKnown(sensed, C3) === true &&
  A.hrvMethodKnown(A.index({ hrv: [{ day: C3, total: 2, cohorts: [
    { cohort: C3, platform: 'I', method: null, count: 2 }] }] }), C3) === false);
check('a report whose hrv rows predate the letter still knows the counter ran',
  A.hrvKnown(sensed, C3) === true);
/* ------------------------------------------ the reading route's SENSOR
 *
 * A third staggered start, one level below `hrvFirst`: the reading route
 * shipped anonymous as to sensor and gained the letter in a later build. Rows
 * from between the two are real readings whose sensor was never asked for, and
 * pooling them under '?' would put a wall of "unknown sensor" across the
 * history — a claim about the data standing in for a fact about the instrument.
 *
 * The fixture's load-bearing day is 2026-06-22, where TWO cohorts measured on
 * DIFFERENT sensors. A day's `methods` map pools every cohort in it, so an
 * age-based mix built from that map would hand C2's day 7 the strap readings
 * that belonged to C1's day 22. `cohortMethods` keeps the cross that the
 * storage key already carried, and this is the case that proves it. */
const METHOD_FIRST = '2026-06-22';
const hrvM = {};                                    // day -> cohort -> {method: n}
put(hrvM, METHOD_FIRST, C2, { W: 2, F: 4 });        // C2's D7  — 6 of 50
put(hrvM, METHOD_FIRST, C1, { B: 3 });              // C1's D22 — same day, other sensor
put(hrvM, C3, C3, { F: 6, B: 2 });                  // C3's D0  — 8 of 20
put(hrvM, '2026-06-29', C3, { F: 1, B: 3 });        // C3's D1

const shapeM = (plain, withMethod) => {
  const days = [...new Set([...Object.keys(plain), ...Object.keys(withMethod)])].sort();
  return days.map((day) => {
    const rows = [];
    Object.keys(plain[day] || {}).forEach((cohort) => rows.push({ cohort, count: plain[day][cohort] }));
    Object.keys(withMethod[day] || {}).forEach((cohort) => {
      Object.keys(withMethod[day][cohort]).forEach((method) => {
        rows.push({ cohort, method, count: withMethod[day][cohort][method] });
      });
    });
    return { day, total: rows.reduce((a, r) => a + r.count, 0), cohorts: rows };
  });
};

// The letterless days that survive from the block above, plus the new ones.
const sensored = A.index({
  open: shape(open),
  hrv: shapeM({ [HRV_FIRST]: { [C2]: 9 }, '2026-06-21': { [C1]: 4 } }, hrvM),
});

check('the sensor letter has its own start day, later than the counter\'s',
  sensored.hrvFirst === HRV_FIRST && sensored.hrvMethodFirst === METHOD_FIRST,
  sensored.hrvFirst + ' / ' + sensored.hrvMethodFirst);
check('a reading day before the letter is unknown as to sensor, not "?"',
  A.hrvMethodKnown(sensored, '2026-06-21') === false &&
  A.hrvMethodKnown(sensored, METHOD_FIRST) === true);
check('a day\'s sensor split pools every cohort measuring that day',
  JSON.stringify(A.hrvMethodsOn(sensored, METHOD_FIRST)) === JSON.stringify({ W: 2, F: 4, B: 3 }),
  JSON.stringify(A.hrvMethodsOn(sensored, METHOD_FIRST)));
/* Pooled: the two letterless days (C2's 9 and C1's 4) drop out entirely, so
   this is 06-22 + C3's D0 + C3's D1 and nothing else. */
const pooledM = A.hrvMethodsOver(sensored, A.range(FIRST, LAST));
check('pooling over a range drops the days the letter had not shipped',
  pooledM.W === 2 && pooledM.B === 8 && pooledM.F === 11 && pooledM['?'] === undefined,
  JSON.stringify(pooledM));

/* THE cross test: C2's day 7 is 2026-06-22, the day C1 also measured on a
   strap. C2 used a watch and the camera; the strap must not appear. */
const mix7 = A.hrvMethodsAt(sensored, sensored.cohorts, 7);
check('an age\'s sensor mix takes only its own cohort\'s readings from a shared day',
  JSON.stringify(mix7.methods) === JSON.stringify({ W: 2, F: 4 }) && mix7.total === 6,
  JSON.stringify(mix7));

const mix0 = A.hrvMethodsAt(sensored, sensored.cohorts, 0);
check('D0 sensor mix counts the one cohort born after the letter shipped',
  mix0.total === 8 && mix0.cohorts === 1 && mix0.blind === 2, JSON.stringify(mix0));
check('and the older cohorts are blind, never a zero band',
  JSON.stringify(mix0.methods) === JSON.stringify({ F: 6, B: 2 }), JSON.stringify(mix0.methods));

const mCurveM = A.hrvMethodCurve(sensored, sensored.cohorts, 30);
check('the age curve starts at D0 and ends on a day with readings',
  mCurveM.length > 0 && mCurveM[0].total === 8 &&
  mCurveM[mCurveM.length - 1].available === true, String(mCurveM.length));

/* A report whose reading rows all predate the letter must say so, rather than
   drawing every reading as an unknown sensor. */
const anon = A.index({ open: shape(open), hrv: shape(hrv) });
check('reading rows that never named a sensor leave the breakdown empty',
  anon.hrvMethodFirst === null &&
  A.hrvMethodKnown(anon, LAST) === false &&
  JSON.stringify(A.hrvMethodsOver(anon, A.range(FIRST, LAST))) === '{}');

/* ------------------------------------------------ background launches
   The app files an iOS crash from a scene-less (background) launch as
   native.bgCrash / native.bgHang, and one launched that way but opened later
   as native.crash ending "[bg launch, opened]". */

check('a background tag reads as background',
  A.faultLaunch({ tag: 'native.bgCrash', msg: 'SIGTRAP' }) === 'background' &&
  A.faultLaunch({ tag: 'native.bgHang', msg: 'Hang' }) === 'background');
check('an opened background launch reads as opened, off the message',
  A.faultLaunch({ tag: 'native.crash', msg: 'SIGSEGV: x [v2.1.0] [bg launch, opened]' }) === 'opened');
check('an ordinary crash is neither',
  A.faultLaunch({ tag: 'native.crash', msg: 'SIGSEGV: x [v2.1.0]' }) === null &&
  A.faultLaunch(null) === null);
const bgSummary = A.faultSummary([
  { tag: 'native.bgCrash', msg: 'a', fatal: true, installDays: 2, occurrences: 2, firstDay: LAST, lastDay: LAST },
  { tag: 'native.bgHang', msg: 'b', fatal: false, installDays: 1, occurrences: 1, firstDay: LAST, lastDay: LAST },
  { tag: 'native.crash', msg: 'c [bg launch, opened]', fatal: true, installDays: 1, occurrences: 1, firstDay: LAST, lastDay: LAST },
], LAST);
check('only a FATAL pure-background row counts toward bgFatal',
  bgSummary.fatal === 2 && bgSummary.bgFatal === 1, JSON.stringify(bgSummary));

/* -------------------------------------------------------------- report */

let failed = 0;
results.forEach((r) => {
  if (!r.ok) failed += 1;
  console.log((r.ok ? '  ok  ' : '  FAIL') + '  ' + r.name + (r.ok || !r.detail ? '' : '   <- ' + r.detail));
});
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
