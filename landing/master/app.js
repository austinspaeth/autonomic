/* app.js — Autonomic dashboard.
   DynamoDB is the store of record (see sync.js); localStorage is kept as a
   local cache so the page paints instantly and survives a dead network. Every
   save() writes the cache and schedules a push. */
(function () {
  'use strict';

  var KEY = 'autonomic.dashboard.v1';
  var COLOR = {
    s1: '#3987e5', s2: '#d95926', s3: '#199e70', s4: '#c98500',
    s5: '#d55181', s6: '#008300', s7: '#9085e9', s8: '#e66767',
    // platform identities, validated as a pair on the dark surface
    ios: '#3987e5', android: '#6aa80f',
    // lifecycle stages — green while in trial, gold at the boundary, red once
    // past it and on the free tier
    green: '#00a08f', gold: '#c98500', red: '#c9403f',
    muted: '#898781', text: '#c3c2b7'
  };

  /* Entity colours — fixed, never assigned by rank.
     Downloads own slot 1 and the trial threshold slot 2. `wallHit` is slot 3
     and is now simply "past the trial": it kept its key when the separate
     history wall was removed, because the colour is referenced widely and the
     rename would have been the whole diff. */
  var ENTITY = {
    downloads: COLOR.s1,        // blue
    inTrial: COLOR.green,       // still inside the free trial
    trialEnd: COLOR.gold,       // past the trial
    wallHit: COLOR.red,         // past the trial, on the free tier
    sales: COLOR.s7,            // violet — "paid" covers sales and revenue
    revenue: COLOR.s7,
    impressions: COLOR.s2,      // orange
    pageViews: COLOR.s5,        // magenta
    ios: COLOR.ios,
    android: COLOR.android
  };

  var PLATFORMS = { ios: 'iOS', android: 'Android' };

  /* ---------------------------------------------------------------- store */

  var db = load();

  function load() {
    var d = {
      entries: [], events: [], ads: [], costs: [], sales: [], churn: [], links: [],
      settings: { trialDays: 14, currency: '$', storeCutPct: 15 }
    };
    try {
      var raw = localStorage.getItem(KEY);
      if (raw) {
        var p = JSON.parse(raw);
        if (p && Array.isArray(p.entries)) d.entries = p.entries;
        if (p && Array.isArray(p.events)) d.events = p.events;
        if (p && Array.isArray(p.ads)) d.ads = p.ads;
        if (p && Array.isArray(p.costs)) d.costs = p.costs;
        if (p && Array.isArray(p.sales)) d.sales = p.sales;
        /* Churn has to come back from the cache like every other collection.
           It used to be left for the pull to refill, which was harmless only
           while nothing diffed the cache: sync.js now replays unsent edits on
           boot, and a collection missing from the cache reads as every one of
           its rows deleted. */
        if (p && Array.isArray(p.churn)) d.churn = p.churn;
        if (p && Array.isArray(p.links)) d.links = p.links;
        // conversion rate used to be an entered field; it is derived now, so drop
        // any stale values rather than carrying them into exports and backups
        d.entries.forEach(function (e) { if (e) delete e.conversionRate; });
        if (p && p.settings) Object.assign(d.settings, p.settings);
        migrateSettings(d.settings);
      }
    } catch (e) { console.warn('Could not read saved data', e); }
    return d;
  }

  /**
   * Bring a settings record written by the two-boundary build up to date.
   *
   * `wallDays` is the tell: only a build that still had a separate history wall
   * ever wrote it. Such a record also carries the OLD seven-day trial, and
   * because the field is stored per dashboard rather than derived, a stored 7
   * would have quietly outlived the change — the code would say fourteen days
   * everywhere and the screen would still say seven, which is exactly the drift
   * that let `analytics.js` and `app.js` disagree in the first place.
   *
   * Keyed on `wallDays` and not on the value 7, so it only ever touches records
   * the old build wrote. A trial length typed in deliberately after this ships
   * has no `wallDays` beside it and is left alone.
   */
  function migrateSettings(st) {
    if (!st || st.wallDays === undefined) return;
    delete st.wallDays;
    st.trialDays = 14;
  }

  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(db));
    } catch (e) {
      toast('Could not save — local storage may be full or blocked.');
    }
    if (window.Sync) window.Sync.schedule();
  }

  var state = {
    view: 'overview',
    range: '30', from: '', to: '',
    platform: 'combined',
    grain: 'day',
    ovMode: 'daily',
    cohGrain: 'day',
    dowMetric: 'downloads',
    /* The App-usage day cursor: an ISO day, or '' for the counter's newest.
       Empty rather than today's date, so a dashboard left open overnight rolls
       forward with the counter instead of pinning itself to yesterday. */
    pingDay: '',
    exportN: 1,
    exportUnit: 'days',
    lastView: 'overview',
    fc: { horizon: 12, model: 'mix' }
  };
  try {
    var st = JSON.parse(localStorage.getItem(KEY + '.ui') || 'null');
    if (st) Object.assign(state, st);
  } catch (e) { /* ignore */ }
  /* `compare` was a fourth platform option and is gone. A browser that had it
     selected — or a synced UI state written by a build that still had it —
     would otherwise land on a filter with no button to leave it by. */
  if (state.platform === 'compare') state.platform = 'combined';
  function saveUI() {
    try { localStorage.setItem(KEY + '.ui', JSON.stringify(state)); } catch (e) {}
    if (window.Sync) window.Sync.schedule();
  }

  /* Is there anything in the cache worth painting before the server answers?

     The dashboard used to wait for the pull on principle: a second device
     would otherwise flash the first one's numbers. That was the wrong trade for
     an app one person reads on three devices — it made every open cost a round
     trip, and on a phone with a slow connection that is the difference between
     a dashboard and a loading screen. The cache paints first now, and the pull
     lands on top of it a moment later. What used to be a "stale numbers" risk
     is bounded by the same thing that always bounded it: the data is one
     account's, the pull is already in flight, and the refresh button spins
     until it lands. */
  function hasCache() {
    return !!(db.entries.length || (db.sales || []).length || (db.churn || []).length ||
      (db.costs || []).length || (db.ads || []).length || (db.events || []).length);
  }

  /* True between "the page came up with nothing cached" and "the first pull
     landed" — the only window in which the whole page is a skeleton. */
  var bootPending = false;

  /* ---------------------------------------------------------------- dates */

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function toISO(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parseISO(s) { var p = String(s).split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function addDays(s, n) { var d = parseISO(s); d.setDate(d.getDate() + n); return toISO(d); }
  function diffDays(a, b) { return Math.round((parseISO(b) - parseISO(a)) / 86400000); }
  /* Day-of-month of the `n`th Sunday of a month (1-based n, 0-based month). */
  function nthSunday(year, month, n) {
    var firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return 1 + ((7 - firstDow) % 7) + (n - 1) * 7;
  }
  /* Is this instant inside US Eastern daylight time? Second Sunday of March at
     02:00 standard (07:00 UTC) through the first Sunday of November at 02:00
     daylight (06:00 UTC). */
  function isEasternDst(ms) {
    var year = new Date(ms).getUTCFullYear();
    return ms >= Date.UTC(year, 2, nthSunday(year, 2, 2), 7)
        && ms < Date.UTC(year, 10, nthSunday(year, 10, 1), 6);
  }

  /**
   * The dashboard's own calendar day, in US EASTERN — not the browser's.
   *
   * This is a copy of `easternDay` in sls/lambdas/ping/main.js, which is a copy
   * of the one in mobile/src/lib/ping.ts, and the three must stay identical:
   * the ping counter buckets every arrival on the Eastern day, so a dashboard
   * reading the browser's local day disagrees with its own data for part of
   * every day. Opened from a laptop on UTC, the page started calling tomorrow
   * "today" at 8pm Eastern and showed a fresh, nearly empty day hours before
   * one existed. Anchoring here rather than shifting the data means the page
   * reads the same wherever it is opened, which is the point: these are the
   * business's numbers, read against the business's calendar.
   */
  function easternDay(ms) {
    var t = (ms === undefined ? Date.now() : ms);
    return new Date(t - (isEasternDst(t) ? 4 : 5) * 3600000).toISOString().slice(0, 10);
  }
  function today() { return easternDay(); }
  /* Store reporting always lags, so the current calendar day never has data.
     `reportDay` is the newest day the dashboard treats as real; `asOf` is the
     same thing but extended if entries somehow run later, so a manually entered
     day is never silently hidden. */
  function reportDay() { return addDays(today(), -1); }
  function asOf() { var b = base(); return b.dates.length ? b.end : reportDay(); }
  function weekStart(s) { var d = parseISO(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return toISO(d); }
  function monthStart(s) { return s.slice(0, 7) + '-01'; }

  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  var WD_LONG = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  /* Monday-first weekday index */
  function dow(isoStr) { return (parseISO(isoStr).getDay() + 6) % 7; }
  function labelDay(s) { var d = parseISO(s); return MON[d.getMonth()] + ' ' + d.getDate(); }
  function labelFull(s) { var d = parseISO(s); return MON[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear(); }
  function labelMonth(s) { var d = parseISO(s); return MON[d.getMonth()] + ' ' + d.getFullYear(); }

  /* --------------------------------------------------------------- format */

  function fmtInt(n) {
    if (n === null || n === undefined || isNaN(n)) return '–';
    return Math.round(n).toLocaleString();
  }
  function fmtPct(n) {
    if (n === null || n === undefined || isNaN(n) || !isFinite(n)) return '–';
    return (Math.abs(n) >= 10 ? n.toFixed(1) : n.toFixed(2)) + '%';
  }
  function fmtMoney(n) {
    if (n === null || n === undefined || isNaN(n)) return '–';
    var cur = db.settings.currency || '$';
    var abs = Math.abs(n);
    var s = abs >= 1000 ? Math.round(abs).toLocaleString() : abs.toFixed(2);
    return (n < 0 ? '-' : '') + cur + s;
  }
  var esc = Chart.escapeHTML;

  /* --------------------------------------------------------------- derive */

  function num(v) { return (v === null || v === undefined || v === '' || isNaN(v)) ? 0 : +v; }

  /* Every numeric field a day carries. The first four come from the store CSVs
     you paste in; `sales` / `revenue` and the three after them are folded in
     from the sales ledger (see base()). Listed once so the running totals, the
     cumulative record and an empty day can never drift out of step — they used
     to be three hand-written copies of the same six names. */
  var FIELDS = ['downloads', 'impressions', 'pageViews', 'updates',
    'sales', 'revenue', 'mrr', 'annualSales', 'monthlySales'];
  function blank() {
    var o = {};
    FIELDS.forEach(function (f) { o[f] = 0; });
    return o;
  }

  /* daily[platform][date] = summed record; built once per render pass */
  var cache = null;
  /* Bumped on every write, so a memoised derivation can key on "has anything
     changed" without knowing WHAT changed. An edit that leaves a list the same
     length — correcting an ad spot's price, say — moves this. */
  var revision = 0;
  function invalidate() { cache = null; revision += 1; }

  function base() {
    if (cache) return cache;
    var byPlat = { ios: {}, android: {}, all: {} };
    var min = null, max = null;

    db.entries.forEach(function (e) {
      if (!e || !e.date || !PLATFORMS[e.platform]) return;
      [e.platform, 'all'].forEach(function (p) {
        var r = byPlat[p][e.date] || (byPlat[p][e.date] = blank());
        r.downloads += num(e.downloads);
        r.impressions += num(e.impressions);
        r.pageViews += num(e.pageViews);
        r.updates += num(e.updates);
      });
      if (!min || e.date < min) min = e.date;
      if (!max || e.date > max) max = e.date;
    });

    /* Sales come from the LEDGER, never from the store entry any more.
       `sales` and `revenue` still mean exactly what they meant when they were
       two columns on an entry — a unit count and gross bookings at the
       customer-facing price — so every consumer downstream (Overview, Costs,
       Trial & conversion, the weekday chart) reads one source of truth without
       knowing the shape underneath it changed. `mrr` and the plan counts are
       new and only the Sales view asks for them. */
    var salesByDay = Sales.dailyTotals(salesList());
    ['ios', 'android', 'all'].forEach(function (p) {
      Object.keys(salesByDay[p]).forEach(function (d) {
        var s = salesByDay[p][d];
        var r = byPlat[p][d] || (byPlat[p][d] = blank());
        r.sales += s.sales; r.revenue += s.revenue; r.mrr += s.mrr;
        r.annualSales += s.annual; r.monthlySales += s.monthly;
      });
    });
    /* A sale widens the spine the way a cost does: the first purchase can
       predate the first store CSV you happened to paste in, and an "All time"
       that started at the first download would drop it off the left edge. */
    Object.keys(salesByDay.all).forEach(function (d) {
      if (!min || d < min) min = d;
      if (!max || d > max) max = d;
    });

    /* The spine has to reach back to the first cost as well as the first store
       entry: the developer programme is usually paid for months before there is
       anything to download, and "All time" that starts at the first install
       would silently drop it. Store days stay the only source of store numbers
       — these dates only widen the axis. */
    (db.costs || []).forEach(function (c) {
      if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(String(c.date || ''))) return;
      if (!min || c.date < min) min = c.date;
    });
    (db.ads || []).forEach(function (a) {
      if (!a || !/^\d{4}-\d{2}-\d{2}$/.test(String(a.start || ''))) return;
      if (!min || a.start < min) min = a.start;
    });

    var end = reportDay();
    if (max && max > end) end = max;
    var start = min || end;

    // continuous date spine + running cumulative totals per platform
    var dates = [], cum = { ios: {}, android: {}, all: {} };
    var run = { ios: blank(), android: blank(), all: blank() };
    for (var d = start; d <= end; d = addDays(d, 1)) {
      dates.push(d);
      ['ios', 'android', 'all'].forEach(function (p) {
        var r = byPlat[p][d];
        if (r) FIELDS.forEach(function (f) { run[p][f] += r[f]; });
        var c = {};
        FIELDS.forEach(function (f) { c[f] = run[p][f]; });
        cum[p][d] = c;
      });
    }

    cache = { byPlat: byPlat, cum: cum, dates: dates, start: start, end: end, min: min, max: max };
    return cache;
  }

  function dayRec(p, d) {
    return base().byPlat[p][d] || blank();
  }
  /* cumulative value at a date, clamped to the data spine (0 before it starts) */
  function cumAt(p, d, field) {
    var b = base();
    if (!b.dates.length) return 0;
    if (d < b.start) return 0;
    if (d > b.end) d = b.end;
    var c = b.cum[p][d];
    return c ? c[field] : 0;
  }

  function trialDays() { return Math.max(1, num(db.settings.trialDays) || 14); }
  /* The limit is inclusive — day 14 is still inside the trial — so a cohort
     leaves on the day AFTER it. This is the shift every threshold metric is
     derived with. */
  function trialExit() { return trialDays() + 1; }

  /* There was a SECOND boundary here once: a shorter trial, and then a separate
     "history wall" some days later where a free user lost their older charts.
     The app now runs one fourteen-day trial and the free tier's history clip
     falls on the same day it ends, so the wall describes the same moment the
     trial exit does. These two survive as aliases rather than as a stored
     setting: every `wallHit` / `pastWall` field below is therefore numerically
     identical to its trial twin by construction, and cannot drift back apart
     the way a second settings field silently did. New code should say trial. */
  function wallDays() { return trialDays(); }
  function wallExit() { return trialExit(); }

  /* selected range as an inclusive [from,to] pair of ISO dates */
  function activeRange() {
    var b = base();
    var end = b.end, start = b.start;
    if (state.range === 'custom' && state.from && state.to) {
      return { from: state.from <= state.to ? state.from : state.to, to: state.to >= state.from ? state.to : state.from };
    }
    if (state.range === 'all') return { from: start, to: end };
    var n = parseInt(state.range, 10) || 30;
    var f = addDays(end, -(n - 1));
    return { from: f < start ? start : f, to: end };
  }

  function bucketOf(d) {
    return state.grain === 'week' ? weekStart(d) : state.grain === 'month' ? monthStart(d) : d;
  }
  function bucketLabel(key, grain) {
    grain = grain || state.grain;
    if (grain === 'month') return { label: labelMonth(key), full: labelMonth(key) };
    if (grain === 'week') return { label: labelDay(key), full: 'Week of ' + WD[dow(key)] + ' ' + labelFull(key) };
    return { label: labelDay(key), full: WD[dow(key)] + ' ' + labelFull(key) };
  }

  /* One calendar day as a chart x-entry. Charts that plot a run of days used to
     map `labelDay` straight in, which yields a STRING — and every consumer here
     reads `.label` / `.full` off the entry, so the axis and the hover title both
     rendered the word "undefined". Always hand the engine an entry, never a
     string. */
  function dayX(d) { return bucketLabel(d, 'day'); }

  /* Build per-bucket metrics for one platform key over a date range. */
  function buildBuckets(p, from, to, grain) {
    grain = grain || state.grain;
    var T = trialExit(), Wd = wallExit();
    var order = [], map = {};
    var b = base();
    if (!b.dates.length) return [];
    for (var d = from; d <= to; d = addDays(d, 1)) {
      var k = grain === 'week' ? weekStart(d) : grain === 'month' ? monthStart(d) : d;
      var row = map[k];
      if (!row) {
        row = map[k] = {
          key: k, start: d, end: d,
          downloads: 0, impressions: 0, pageViews: 0, updates: 0, sales: 0, revenue: 0,
          trialEnd: 0, wallHit: 0
        };
        order.push(row);
      }
      row.end = d;
      var r = dayRec(p, d);
      row.downloads += r.downloads; row.impressions += r.impressions; row.pageViews += r.pageViews;
      row.updates += r.updates; row.sales += r.sales; row.revenue += r.revenue;
      // cohorts crossing a threshold on day d are the installs from T / Wd days earlier
      row.trialEnd += dayRec(p, addDays(d, -T)).downloads;
      row.wallHit += dayRec(p, addDays(d, -Wd)).downloads;
    }

    order.forEach(function (row) {
      var e = row.end;
      row.cumDownloads = cumAt(p, e, 'downloads');
      row.cumSales = cumAt(p, e, 'sales');
      row.cumRevenue = cumAt(p, e, 'revenue');
      row.cumTrialEnd = cumAt(p, addDays(e, -T), 'downloads');
      row.cumWallHit = cumAt(p, addDays(e, -Wd), 'downloads');
      row.inTrial = row.cumDownloads - row.cumTrialEnd;
      /* One boundary now, so this band is empty by construction: it used to
         hold the installs between the trial ending and the history wall biting,
         and those two are the same day. Kept as a field because the export
         columns and the stacked chart both still name it, and zero is the
         honest value rather than a missing key. */
      row.pastTrial = row.cumTrialEnd - row.cumWallHit;
      row.pastWall = row.cumWallHit;

      // store conversion is always derived — downloads over impressions
      row.convRate = row.impressions ? (row.downloads / row.impressions) * 100 : null;
      row.ppvConv = row.pageViews ? (row.downloads / row.pageViews) * 100 : null;
      row.tapThrough = row.impressions ? (row.pageViews / row.impressions) * 100 : null;
      row.arppu = row.sales ? row.revenue / row.sales : null;
      row.rpi = row.downloads ? row.revenue / row.downloads : null;
      row.paidOfTrial = row.cumTrialEnd ? (row.cumSales / row.cumTrialEnd) * 100 : null;
      row.paidOfWall = row.cumWallHit ? (row.cumSales / row.cumWallHit) * 100 : null;
      row.paidOfInstalls = row.cumDownloads ? (row.cumSales / row.cumDownloads) * 100 : null;
    });
    return order;
  }

  /* Totals for a platform over [from,to], plus all-time state at `to`. */
  function summarize(p, from, to) {
    var T = trialExit(), Wd = wallExit();
    var s = {
      downloads: 0, impressions: 0, pageViews: 0, updates: 0, sales: 0, revenue: 0,
      trialEnd: 0, wallHit: 0,          // crossings that happened DURING the range
      cohortPastTrial: 0, cohortPastWall: 0  // maturity of the range's OWN installs, as of today
    };
    if (base().dates.length) {
      var now = base().end;
      for (var d = from; d <= to; d = addDays(d, 1)) {
        var r = dayRec(p, d);
        s.downloads += r.downloads; s.impressions += r.impressions; s.pageViews += r.pageViews;
        s.updates += r.updates; s.sales += r.sales; s.revenue += r.revenue;
        s.trialEnd += dayRec(p, addDays(d, -T)).downloads;
        s.wallHit += dayRec(p, addDays(d, -Wd)).downloads;
        var age = diffDays(d, now);
        if (age >= T) s.cohortPastTrial += r.downloads;
        if (age >= Wd) s.cohortPastWall += r.downloads;
      }
    }
    s.totalInstalls = cumAt(p, to, 'downloads');
    s.totalSales = cumAt(p, to, 'sales');
    s.totalRevenue = cumAt(p, to, 'revenue');
    s.outOfTrial = cumAt(p, addDays(to, -T), 'downloads');
    s.hitWall = cumAt(p, addDays(to, -Wd), 'downloads');
    s.inTrial = s.totalInstalls - s.outOfTrial;
    s.betweenTrialAndWall = s.outOfTrial - s.hitWall;
    s.convOfInstalls = s.totalInstalls ? (s.totalSales / s.totalInstalls) * 100 : null;
    s.convOfOutOfTrial = s.outOfTrial ? (s.totalSales / s.outOfTrial) * 100 : null;
    s.convOfWall = s.hitWall ? (s.totalSales / s.hitWall) * 100 : null;
    s.storeConv = s.impressions ? (s.downloads / s.impressions) * 100 : null;
    s.ppvConv = s.pageViews ? (s.downloads / s.pageViews) * 100 : null;
    s.tapThrough = s.impressions ? (s.pageViews / s.impressions) * 100 : null;
    s.arppu = s.totalSales ? s.totalRevenue / s.totalSales : null;
    s.rpi = s.totalInstalls ? s.totalRevenue / s.totalInstalls : null;
    return s;
  }

  /* which platform keys the current filter puts on screen */
  function platKeys() {
    if (state.platform === 'ios') return ['ios'];
    if (state.platform === 'android') return ['android'];
    return ['all'];
  }
  function platName(k) { return k === 'all' ? 'All platforms' : PLATFORMS[k]; }
  function platColor(k) { return k === 'all' ? ENTITY.downloads : ENTITY[k]; }
  /* The filter bar once carried a fourth option, `compare`, which drew iOS and
     Android as two series in every chart. It is gone: it doubled the series
     count on charts that were already stacked, it had no single answer for any
     tile (so half of them silently fell back to combined), and the iOS vs
     Android tab answers the same question properly. This survives as a constant
     `false` so the branches that read it collapse rather than being deleted one
     by one — a `compare` in a saved filter state now simply reads as combined. */
  function isCompare() { return false; }

  /* --------------------------------------------------------------- charts */

  var chartCfgs = {};

  function drawChart(id, cfg) {
    var host = document.getElementById(id);
    if (!host) return;
    chartCfgs[id] = cfg;
    Chart.render(host, cfg);
    var t = document.getElementById(id + '-table');
    if (t && !t.classList.contains('hidden')) t.innerHTML = Chart.tableHTML(cfg);
  }

  function xAxis(rows, grain) {
    return rows.map(function (r) { return bucketLabel(r.key, grain); });
  }

  /* ------------------------------------------------------------ tiles */

  /** One signed percentage as its own coloured span. `invert` is for the
   *  measures where down is the good direction. */
  function deltaSpan(pct, invert) {
    if (pct === undefined || pct === null || !isFinite(pct)) return '';
    var cls = pct > 0.05 ? 'up' : pct < -0.05 ? 'down' : 'flat';
    if (invert) cls = cls === 'up' ? 'down' : cls === 'down' ? 'up' : 'flat';
    var arrow = pct > 0.05 ? '▲' : pct < -0.05 ? '▼' : '■';
    return '<span class="delta ' + cls + '">' + arrow + ' ' + Math.abs(pct).toFixed(1) + '%</span>';
  }

  /** A RATE's move, in percentage POINTS.
   *
   *  A share that goes from 20% to 25% did not go up 5%, and reporting it that
   *  way is the oldest wrong number in analytics — it is up 5 points, or up
   *  25%, and only one of those two is what a reader takes from a "%" glued to
   *  a percentage tile. Every tile whose VALUE is already a percentage takes
   *  this instead of `delta`. */
  function ptsSpan(pts, invert) {
    if (pts === undefined || pts === null || !isFinite(pts)) return '';
    var cls = pts > 0.05 ? 'up' : pts < -0.05 ? 'down' : 'flat';
    if (invert) cls = cls === 'up' ? 'down' : cls === 'down' ? 'up' : 'flat';
    var arrow = pts > 0.05 ? '\u25b2' : pts < -0.05 ? '\u25bc' : '\u25a0';
    return '<span class="delta ' + cls + '">' + arrow + ' ' +
      Math.abs(pts).toFixed(1) + ' pts</span>';
  }

  /**
   * The all-time-high badge, and the line under the number that backs it up.
   *
   * `A.dayRecord` decides whether there IS a record — every rule about what
   * "ever" may mean lives there. This only says it, in two places at once,
   * because the two have different jobs: the badge is the glance and the meta
   * line is the evidence, and a badge with no stated previous best is a boast.
   *
   * The badge rides in the VALUE line rather than the meta, which is the one
   * layout decision here. On a phone a tile is condensed to its label and its
   * number and everything else folds away — including, by an explicit rule in
   * the stylesheet, the delta. The badge deliberately survives that: "the best
   * we have ever had" is the single thing on a stat tile worth seeing without
   * opening it.
   */
  function athBadge(rec) {
    if (!rec || !rec.isRecord) return '';
    return '<span class="ath" title="Higher than any of the other ' +
      fmtInt(rec.days) + ' days on record">ATH</span>';
  }
  /**
   * The evidence, for the tile's meta line. `fmt` is the tile's own formatter,
   * so the previous best is printed in the units the value above it is in.
   *
   * A record off a floor of NOTHING gets its own sentence. "Past 0 on Aug 20"
   * is true and reads as nonsense — it names the day that happened to be first
   * among a run of identical zeros, as though that day were the thing being
   * beaten. What actually happened is that a number moved for the first time,
   * and on the purchases tile that is a first sale, which deserves saying.
   */
  function athNote(rec, fmt) {
    if (!rec || !rec.isRecord) return '';
    if (!rec.best) return ' · best day yet — nothing on any day before it';
    return ' · best day yet, past ' + (fmt || fmtInt)(rec.best) +
      (rec.bestDay ? ' on ' + labelDay(rec.bestDay) : '');
  }

  function tile(o) {
    var delta = deltaSpan(o.delta, o.invertDelta) || ptsSpan(o.deltaPts, o.invertDelta);
    /* The stacked comparisons under a day tile. A count on its own says
       nothing about whether it is a good day: `deltas` is the same number read
       against yesterday, against the same weekday a week ago (traffic here is
       strongly weekly, so Monday only means anything beside another Monday)
       and against the range's own average. Rows whose baseline was too small
       to divide by are dropped upstream — see dayDeltas — so a tile with
       nothing honest to compare simply shows no block. */
    var deltas = '';
    var rows = (o.deltas || []).filter(function (d) {
      return d && d.pct !== undefined && d.pct !== null && isFinite(d.pct);
    });
    if (rows.length) {
      deltas = '<div class="deltas">' + rows.map(function (d) {
        return '<div>' + deltaSpan(d.pct, o.invertDelta) +
          '<span>' + esc(d.label) + '</span></div>';
      }).join('') + '</div>';
    }
    /* A tile may carry two splits, and they are two ROWS rather than one long
       wrapping line: a store split and a sensor split answer different
       questions about the same count, and run together they read as one list
       of seven things that do not sum to anything. */
    function splitRow(parts) {
      if (!parts || !parts.length) return '';
      return '<div class="split">' + parts.map(function (s) {
        return '<span><span class="swatch" style="background:' + s.color + '"></span> ' + esc(s.name) + ' <b>' + s.value + '</b></span>';
      }).join('') + '</div>';
    }
    var split = splitRow(o.split) + splitRow(o.splitB);
    /* Everything under the value goes in ONE wrapper, because on a phone the
       tile is condensed to its label and its number and this is the part that
       is folded away — see `.cards.condensed` in styles.css and `toggleTile`
       below. One element to measure and one to animate; the desktop tile is
       unchanged, since the wrapper carries no styling of its own. */
    /* A record's evidence is appended to whatever the tile was already saying
       about itself, rather than replacing it: the meta line is where a tile
       explains its number, and "best day yet" is one more thing about it. */
    var meta = (o.meta || '') + athNote(o.record, o.recordFmt);
    var more = (meta ? '<div class="meta">' + meta + '</div>' : '') +
      deltas + split +
      (o.spark ? '<div style="margin-top:8px">' + o.spark + '</div>' : '');

    /* The badge sits closest to the number, ahead of the delta: one of the two
       is a comparison with yesterday and the other is a comparison with every
       day there has ever been. */
    var ath = athBadge(o.record);
    return '<div class="card tile' + (more ? ' has-more' : '') + (ath ? ' is-ath' : '') + '">' +
      (more ? '<span class="tile-chev" aria-hidden="true">›</span>' : '') +
      '<div class="label">' + (o.color ? '<span class="swatch" style="background:' + o.color + '"></span>' : '') + esc(o.label) + '</div>' +
      '<div class="value' + (o.smallValue ? ' small' : '') + '">' + o.value + ath + (delta ? ' ' + delta : '') + '</div>' +
      (more ? '<div class="tile-more">' + more + '</div>' : '') +
      '</div>';
  }

  /* ---------------------------------------------------------- tile layout
   *
   * How many tiles go on a row, decided here rather than by the stylesheet.
   *
   * "As many as fit" is the wrong answer whenever the count does not divide by
   * it: six columns and eight tiles leaves the last two sitting beside a
   * four-column void, with a whole block of tiles below it. `.cards` is a flex
   * row (see styles.css) so the trailing row always GROWS into that space, but
   * left alone that turns two tiles into two half-page slabs.
   *
   * So the column count is chosen to make the last row as full as it can be:
   * eight tiles go 4 + 4 rather than 6 + 2, fourteen go 5 + 5 + 4 rather than
   * 6 + 6 + 2. Only the top two or three counts are considered, so a row never
   * thins out just to divide evenly, and a set that fits on one row keeps it.
   *
   * The minimum tile width lives in the stylesheet as `--tile-min`, so the
   * measurement and the CSS fallback cannot drift apart. */
  function tileColumns(n, maxCols) {
    if (n <= maxCols) return n;
    /* Never down to a single column while two fit. One column divides ANY count
       perfectly, so on a phone — where `maxCols` is 2 and the window below
       reaches `maxCols - 2` — "fullest last row" chose it every time and the
       condensed row was a stack of full-width cards. The rule this loop is for
       is trimming a wide row to balance its tail, not collapsing a narrow one. */
    var lo = Math.max(1, maxCols - 2);
    if (maxCols >= 2) lo = Math.max(lo, 2);
    var best = maxCols, bestFill = -1;
    for (var c = lo; c <= maxCols; c++) {
      var rest = n % c, fill = (rest === 0 ? c : rest) / c;
      if (fill >= bestFill) { bestFill = fill; best = c; }   // ties go to the wider row
    }
    return best;
  }

  /* The tiles of one row, flattened past any `.tile-group` (which is
     `display: contents`, so its children are the flex items, not it). */
  function tileItems(host) {
    var items = [];
    [].slice.call(host.children).forEach(function (el) {
      if (el.classList.contains('tile-group')) items = items.concat([].slice.call(el.children));
      else items.push(el);
    });
    return items;
  }

  /* ------------------------------------------------------ condensed tiles
   *
   * On a phone a stat tile is its LABEL and its NUMBER, and nothing else.
   *
   * The tiles carry a lot under the number — a store split, a sensor split,
   * three baselines to read the day against — and all of it is worth having on
   * a desktop, where a row of six sits above the fold. On a 390px screen the
   * same eleven tiles are a full screen of scrolling before the first chart,
   * and the reader is looking for one number. So the phone shows two columns of
   * label + value, and the rest is one tap away.
   *
   * Opening one is a real transition rather than a re-render: the tile grows
   * across the row while its neighbours slide to where they now belong. That
   * movement is not decoration — it is the only thing that says the wide card
   * you are now reading is the small one you just pressed, on a screen where
   * everything else moved at the same moment.
   *
   * How it is done, and why it is not simply a CSS class:
   *
   *   The width and the height are CSS transitions on the tile itself
   *   (`flex-basis`, and an inline `max-height` on `.tile-more` because `auto`
   *   is not animatable). The NEIGHBOURS are FLIPped — measured before, measured
   *   after, inverted with a transform and released — because their move is a
   *   change of flex line, which reflow does instantly and no property can tween.
   *
   *   The "after" pass is taken with the opening tile's body still folded, so
   *   the neighbours' final positions are their positions at t=0 of the height
   *   growth rather than after it. Measured the other way, every neighbour
   *   starts the animation a card's height above where it actually is and
   *   drifts down into place, which reads as a bug in the layout.
   *
   * Only one tile is open at a time. Two open tiles on a phone is a list of
   * cards with a two-column row wedged in the middle of it, and the point of
   * the condensed row is that it is skimmable. */
  var TILE_ANIM_MS = 420;

  function tilesCondensed() {
    try { return window.matchMedia('(max-width: 700px)').matches; }
    catch (e) { return false; }
  }

  /** The flex-basis every tile in `host` should hold, written to `data-basis`
   *  so an animation can play toward it and layout can restore it. */
  function applyBases(host, items) {
    var w = host.clientWidth;
    if (!items.length || !w) return;             // a hidden view has no width to divide
    var cs = getComputedStyle(host);
    var gap = parseFloat(cs.columnGap) || 14;
    var min = parseFloat(cs.getPropertyValue('--tile-min')) || 215;
    var maxCols = Math.max(1, Math.floor((w + gap) / (min + gap)));
    /* An expanded tile owns its own line, so the columns are chosen for the
       ones that still share rows. */
    var rest = items.filter(function (el) { return !el.classList.contains('expanded'); });
    var cols = tileColumns(rest.length || items.length, maxCols);
    var basis = 'calc((100% - ' + ((cols - 1) * gap) + 'px) / ' + cols + ')';
    items.forEach(function (el) {
      var b = el.classList.contains('expanded') ? '100%' : basis;
      el.style.flexBasis = b;
    });
  }

  function layoutTiles() {
    /* Never mid-tween: inserting the placeholder is itself a mutation, so the
       observer below calls straight back into here while a tile is out of
       flow. `settleTiles` is what ends a tween, not this. */
    if (flying) return;
    document.querySelectorAll('.cards').forEach(function (host) {
      var condensed = tilesCondensed();
      host.classList.toggle('condensed', condensed);
      /* Leaving the phone width behind takes every fold with it: a tile left
         open in a rotated phone would otherwise be the one wide card in a row
         of six. */
      if (!condensed) {
        tileItems(host).forEach(function (el) {
          el.classList.remove('expanded');
          el.style.transform = '';
          var m = el.querySelector('.tile-more');
          if (m) m.style.maxHeight = '';
        });
      }
      applyBases(host, tileItems(host));
    });
  }

  var tileAnimTimer = 0;
  var flying = null;          // { host, el, ph, items } while a tween is running

  /** Put a finished (or interrupted) tween back into the ordinary flow. */
  function settleTiles() {
    window.clearTimeout(tileAnimTimer);
    if (!flying) return;
    var f = flying;
    flying = null;
    f.items.forEach(function (t) { t.style.transform = ''; });
    f.el.classList.remove('tile-flying');
    ['position', 'left', 'top', 'width', 'height', 'margin', 'zIndex'].forEach(function (k) {
      f.el.style[k] = '';
    });
    var m = f.el.querySelector('.tile-more');
    if (m) m.style.maxHeight = '';
    if (f.ph.parentNode) f.ph.parentNode.removeChild(f.ph);
    applyBases(f.host, tileItems(f.host));
  }

  /**
   * Open `el` — or close it, if it is the one already open — and move
   * everything else out of the way.
   *
   * The tile being opened leaves the flow for the length of the tween and a
   * PLACEHOLDER takes its slot. That is the whole trick, and it is worth the
   * twenty lines: a flex item cannot be widened smoothly in place, because the
   * moment its basis passes half the row its neighbour wraps to the next line
   * and `flex-grow` snaps the widened tile across the whole row in one frame —
   * measured, the width went 177px to 366px between two frames while the height
   * tweened perfectly. Out of flow it is just a box with a left, a top, a width
   * and a height, all four of which animate; the placeholder holds the final
   * slot, so nothing else has to guess where the row is going.
   *
   * The other tiles are FLIPped — measured before, measured after, inverted with
   * a transform and released — because their move is a change of flex line, and
   * reflow does that instantly whatever you transition.
   *
   * The "after" pass is taken with the placeholder still at the OLD height, so
   * their final positions are their positions at the start of the growth rather
   * than after it. The placeholder then grows under them, which carries them
   * (and the charts below the row) down at the same speed the card opens.
   * Measured the other way, every tile below starts a card-height too high and
   * drifts down into place, which reads as a bug in the layout.
   */
  function toggleTile(el) {
    var host = el.parentNode && el.parentNode.classList.contains('tile-group')
      ? el.parentNode.parentNode : el.parentNode;
    if (!host || !host.classList.contains('cards')) return;

    settleTiles();                       // finish anything still in flight first
    var items = tileItems(host);
    var hostBox = host.getBoundingClientRect();
    var before = items.map(function (t) { return t.getBoundingClientRect(); });
    var mine = before[items.indexOf(el)];

    var opening = !el.classList.contains('expanded');
    items.forEach(function (t) { t.classList.remove('expanded'); });
    if (opening) el.classList.add('expanded');

    /* The stand-in. It carries the `expanded` class so `applyBases` gives it
       the width the tile is heading for, and it starts at the tile's CURRENT
       height so nothing below the row has moved yet. */
    var ph = document.createElement('div');
    ph.className = 'tile-ph' + (opening ? ' expanded' : '');
    ph.style.height = mine.height + 'px';
    el.parentNode.insertBefore(ph, el);

    host.classList.add('tiles-still');
    el.classList.add('tile-flying');
    el.style.position = 'absolute';
    el.style.margin = '0';
    el.style.zIndex = '2';
    var more = el.querySelector('.tile-more');
    /* Folded for the MEASUREMENT below and held open for the tween itself.
       Both halves matter. The height the tile is heading for is the height it
       will rest at, which on the way back down is the header alone — measured
       with the body still open, a closing tile grew to 209px before snapping to
       80, because the same text is TALLER in a half-width column. And during
       the tween the body has to stay laid out, or the text would vanish in one
       frame and leave an empty box shrinking. */
    if (more) more.style.maxHeight = opening ? 'none' : '0px';

    applyBases(host, items.map(function (t) { return t === el ? ph : t; }));

    var after = items.map(function (t) { return t.getBoundingClientRect(); });
    var slot = ph.getBoundingClientRect();
    // The height the tile wants at the width it is heading for.
    el.style.width = slot.width + 'px';
    el.style.height = 'auto';
    var wantH = el.offsetHeight;
    if (more) more.style.maxHeight = 'none';

    // Invert: put everything back where it was, with nothing transitioning.
    items.forEach(function (t, i) {
      if (t === el) return;
      var dx = before[i].left - after[i].left;
      var dy = before[i].top - after[i].top;
      if (dx || dy) t.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    });
    el.style.left = (mine.left - hostBox.left) + 'px';
    el.style.top = (mine.top - hostBox.top) + 'px';
    el.style.width = mine.width + 'px';
    el.style.height = mine.height + 'px';

    void host.offsetHeight;              // flush the inverted frame
    host.classList.remove('tiles-still');
    flying = { host: host, el: el, ph: ph, items: items };

    // Play.
    window.requestAnimationFrame(function () {
      if (!flying) return;
      items.forEach(function (t) { if (t !== el) t.style.transform = ''; });
      el.style.left = (slot.left - hostBox.left) + 'px';
      el.style.top = (slot.top - hostBox.top) + 'px';
      el.style.width = slot.width + 'px';
      el.style.height = wantH + 'px';
      ph.style.height = wantH + 'px';
    });

    /* Hand the resting state back to the stylesheet once it is over: an open
       tile has to be free to reflow — a rotation, a refresh that changes its
       rows — which a pinned pixel height would prevent. */
    tileAnimTimer = window.setTimeout(settleTiles, TILE_ANIM_MS + 40);
  }

  /* Tiles are written straight into `innerHTML` from a dozen render functions;
     watching for that is one hook rather than a dozen call sites. renderAll
     calls it too, for the case a view is shown without its content changing. */
  function watchTileRows() {
    /* One delegated listener rather than a handler per tile: the rows are
       rewritten wholesale on every refresh, and a listener bound to a node that
       innerHTML has since replaced is a leak with no symptom. */
    document.addEventListener('click', function (e) {
      if (!tilesCondensed()) return;
      var t = e.target;
      while (t && t !== document.body) {
        if (t.classList && t.classList.contains('tile')) break;
        t = t.parentNode;
      }
      if (!t || t === document.body || !t.classList.contains('has-more')) return;
      toggleTile(t);
    });
    /* Crossing the phone breakpoint changes the column count AND retires any
       open tile — see layoutTiles. */
    window.addEventListener('resize', function () { settleTiles(); layoutTiles(); });

    if (!window.MutationObserver) return;
    var mo = new MutationObserver(function () { layoutTiles(); });
    document.querySelectorAll('.cards').forEach(function (host) {
      mo.observe(host, { childList: true, subtree: true });
    });
  }

  /* A delta is only honest when the comparison window is fully covered by data —
     otherwise "up 391%" just means the previous window predates the first entry. */
  var deltaOK = true;
  function pctDelta(cur, prev) {
    if (!deltaOK || !prev) return null;
    return ((cur - prev) / prev) * 100;
  }

  /* --------------------------------------------------------- view: overview */

  function renderOverview() {
    var r = activeRange();
    var keys = platKeys();
    var prevTo = addDays(r.from, -1);
    var prevFrom = addDays(prevTo, -diffDays(r.from, r.to));
    deltaOK = base().min !== null && prevFrom >= base().min;

    var cur = {}, prev = {};
    ['all', 'ios', 'android'].forEach(function (p) {
      cur[p] = summarize(p, r.from, r.to);
      prev[p] = summarize(p, prevFrom, prevTo);
    });
    var main = isCompare() ? 'all' : keys[0];
    var s = cur[main], ps = prev[main];

    var rowsMain = buildBuckets(main, r.from, r.to);
    var spark = function (field, color) {
      return Chart.sparkline(rowsMain.map(function (x) { return x[field]; }), color);
    };
    var splitOf = function (fn) {
      return isCompare() ? [
        { name: 'iOS', color: ENTITY.ios, value: fn(cur.ios) },
        { name: 'Android', color: ENTITY.android, value: fn(cur.android) }
      ] : null;
    };

    var tiles = [
      tile({
        label: 'First-time downloads', color: ENTITY.downloads, value: fmtInt(s.downloads),
        delta: pctDelta(s.downloads, ps.downloads),
        meta: 'in range · ' + fmtInt(s.totalInstalls) + ' all time',
        split: splitOf(function (x) { return fmtInt(x.downloads); }),
        spark: spark('downloads', ENTITY.downloads)
      }),
      tile({
        label: 'Out of trial (past day ' + trialDays() + ')', color: ENTITY.trialEnd, value: fmtInt(s.outOfTrial),
        meta: pctOf(s.outOfTrial, s.totalInstalls) + ' of all installs · ' + fmtInt(s.inTrial) + ' still in trial',
        split: splitOf(function (x) { return fmtInt(x.outOfTrial); })
      }),
      tile({
        label: 'Paid conversions', color: ENTITY.sales, value: fmtInt(s.totalSales),
        delta: pctDelta(s.sales, ps.sales),
        meta: fmtInt(s.sales) + ' in range · ' + fmtMoney(s.totalRevenue) + ' all time',
        split: splitOf(function (x) { return fmtInt(x.totalSales); }),
        spark: spark('sales', ENTITY.sales)
      }),
      tile({
        label: 'Convert rate — past trial', value: fmtPct(s.convOfOutOfTrial),
        meta: fmtInt(s.totalSales) + ' paid ÷ ' + fmtInt(s.outOfTrial) + ' who finished the trial',
        split: splitOf(function (x) { return fmtPct(x.convOfOutOfTrial); })
      }),
      tile({
        label: 'Revenue', color: ENTITY.revenue, value: fmtMoney(s.revenue), smallValue: true,
        delta: pctDelta(s.revenue, ps.revenue),
        meta: 'in range · ' + fmtMoney(s.arppu) + ' per paying user',
        split: splitOf(function (x) { return fmtMoney(x.revenue); }),
        spark: spark('revenue', ENTITY.revenue)
      }),
      tile({
        label: 'Impression → install', value: fmtPct(s.storeConv), smallValue: true,
        meta: fmtInt(s.impressions) + ' impressions → ' + fmtInt(s.downloads) + ' downloads',
        split: splitOf(function (x) { return fmtPct(x.storeConv); })
      }),
      tile({
        label: 'Page view → install', color: ENTITY.pageViews, value: fmtPct(s.ppvConv), smallValue: true,
        meta: fmtInt(s.pageViews) + ' product page views → ' + fmtInt(s.downloads) + ' downloads',
        split: splitOf(function (x) { return fmtPct(x.ppvConv); })
      }),
      tile({
        label: 'Impression → page view', value: fmtPct(s.tapThrough), smallValue: true,
        meta: fmtInt(s.impressions) + ' impressions → ' + fmtInt(s.pageViews) + ' page views',
        split: splitOf(function (x) { return fmtPct(x.tapThrough); })
      })
    ];

    document.getElementById('ovTiles').innerHTML = tiles.join('');
    renderOverviewMoney(r);

    /* main chart — downloads with the two thresholds shaded underneath */
    var cumulative = state.ovMode === 'cumulative';
    document.getElementById('ovChartTitle').textContent =
      cumulative ? 'Cumulative downloads and thresholds' : 'Downloads over time';
    document.getElementById('ovChartHint').innerHTML = cumulative
      ? 'Everyone who has ever installed, and how many of them have since passed the ' + trialDays() +
        '-day trial. Paid conversions are on the same axis — same unit, so the gap between the '
        + 'past-trial band and the paid line is the conversion you are leaving on the table.'
      : 'The line is new installs. The shaded band is the same installs re-plotted on the day they aged out of the ' +
        trialDays() + '-day trial — so a spike moves right across the chart as that cohort matures.';

    var series = [];
    if (isCompare()) {
      ['ios', 'android'].forEach(function (p) {
        var rows = buildBuckets(p, r.from, r.to);
        series.push(mk(rows, p, cumulative ? 'cumDownloads' : 'downloads', platName(p) + ' downloads', ENTITY[p], 'line'));
        series.push(mk(rows, p, cumulative ? 'cumTrialEnd' : 'trialEnd', platName(p) + ' past trial', ENTITY[p], 'area', true));
      });
    } else {
      series = [
        mk(rowsMain, main, cumulative ? 'cumDownloads' : 'downloads', 'First-time downloads', ENTITY.downloads, 'line'),
        mk(rowsMain, main, cumulative ? 'cumTrialEnd' : 'trialEnd', 'Past the ' + trialDays() + '-day trial', ENTITY.trialEnd, 'area')
      ];
      // paid is the same unit (people), so it shares the axis honestly — it sits low
      // against the thresholds, which is exactly the comparison worth seeing
      if (cumulative) series.push(mk(rowsMain, main, 'cumSales', 'Paid', ENTITY.sales, 'line'));
    }
    drawChart('ovChart', {
      x: xAxis(rowsMain), series: series, height: 320, format: fmtInt, xLabel: 'Period',
      ariaLabel: 'Downloads over time with the trial threshold',
      tooltipNote: (!cumulative && state.grain === 'day') ? function (i) {
        var row = rowsMain[i];
        if (!row) return '';
        return 'The trial band here is the cohort that installed on ' + labelFull(addDays(row.start, -trialExit()));
      } : null
    });

    /* lifecycle mix */
    var lifeSeries;
    if (isCompare()) {
      lifeSeries = ['ios', 'android'].map(function (p) {
        var rows = buildBuckets(p, r.from, r.to);
        return mk(rows, p, 'cumDownloads', platName(p) + ' installs', ENTITY[p], 'area');
      });
      drawChart('ovStack', { x: xAxis(rowsMain), series: lifeSeries, stacked: true, height: 260, format: fmtInt });
    } else {
      lifeSeries = [
        mk(rowsMain, main, 'inTrial', 'In free trial (day 0–' + trialDays() + ')', ENTITY.inTrial, 'area'),
        mk(rowsMain, main, 'pastWall', 'Past the trial — Pro features locked', ENTITY.wallHit, 'area')
      ];
      drawChart('ovStack', { x: xAxis(rowsMain), series: lifeSeries, stacked: true, height: 260, format: fmtInt });
    }

    /* store reach — impressions alone; page views live on the next card beside the
       installs they produced, and the tap-through rate is a tile */
    var reachSeries = isCompare()
      ? ['ios', 'android'].map(function (p) {
          return mk(buildBuckets(p, r.from, r.to), p, 'impressions', platName(p) + ' impressions', ENTITY[p], 'line');
        })
      : [mk(rowsMain, main, 'impressions', 'Impressions', ENTITY.impressions, 'area')];
    drawChart('ovReach', { x: xAxis(rowsMain), series: reachSeries, height: 260, format: fmtInt });

    /* page views -> installs */
    var storeSeries = isCompare()
      ? ['ios', 'android'].reduce(function (acc, p) {
          var rows = buildBuckets(p, r.from, r.to);
          acc.push(mk(rows, p, 'pageViews', platName(p) + ' page views', ENTITY[p], 'area'));
          acc.push(mk(rows, p, 'downloads', platName(p) + ' downloads', ENTITY[p], 'line', true));
          return acc;
        }, [])
      : [
          mk(rowsMain, main, 'downloads', 'First-time downloads', ENTITY.downloads, 'line'),
          mk(rowsMain, main, 'pageViews', 'Product page views', ENTITY.pageViews, 'area')
        ];
    drawChart('ovStore', { x: xAxis(rowsMain), series: storeSeries, height: 260, format: fmtInt });

    /* sales & revenue — counts and money never share an axis, so revenue gets its own card row */
    var salesSeries = isCompare()
      ? ['ios', 'android'].map(function (p) {
          return mk(buildBuckets(p, r.from, r.to), p, 'sales', platName(p) + ' sales', ENTITY[p], 'bar');
        })
      : [mk(rowsMain, main, 'sales', 'Paid conversions', ENTITY.sales, 'bar')];
    drawChart('ovSales', {
      x: xAxis(rowsMain), series: salesSeries, height: 260, format: fmtInt, stacked: isCompare(),
      tooltipNote: function (i) {
        var row = rowsMain[i];
        return row ? 'Revenue ' + fmtMoney(row.revenue) : '';
      }
    });

    /* conversion rates — both are percentages, so they share one axis honestly */
    var convSeries = isCompare()
      ? ['ios', 'android'].reduce(function (acc, p) {
          var rr = buildBuckets(p, r.from, r.to);
          acc.push(mk(rr, p, 'ppvConv', platName(p) + ' page view → install', ENTITY[p], 'line'));
          acc.push(mk(rr, p, 'convRate', platName(p) + ' impression → install', ENTITY[p], 'line', true));
          return acc;
        }, [])
      : [
          mk(rowsMain, main, 'ppvConv', 'Page view → install', ENTITY.pageViews, 'line'),
          mk(rowsMain, main, 'convRate', 'Impression → install', ENTITY.downloads, 'line')
        ];
    convSeries.forEach(function (s) { s.format = fmtPct; });
    drawChart('ovConv', {
      x: xAxis(rowsMain), series: convSeries, height: 260, format: fmtPct,
      yTickFormat: function (v) { return v.toFixed(v < 10 ? 1 : 0) + '%'; }
    });

    renderWeekday(r);
  }

  /**
   * The Overview's money strip.
   *
   * It reads the same two engines the Costs and Sales views do — `CS.summary`
   * for the cash and `Sales.summarize` for the recurring side — rather than
   * doing any arithmetic of its own, so a number here can never disagree with
   * the view it came from. Four rules it inherits from them, each of which was
   * a decision made once and must not be re-made here:
   *
   * - **Gross and net are both shown.** Entries carry the customer-facing
   *   price; the store keeps 15% or 30%. Profit is always struck against the
   *   net, and the commission is named rather than silently applied.
   * - **Cash and MRR are never blended.** An annual plan is a year of cash on
   *   one day and a twelfth of its price every month; a single figure called
   *   "revenue" that picked one is the thing the Sales view was built to stop.
   * - **Everything here is BOTH stores.** No ad network splits spend the way
   *   the stores split downloads, and a hosting bill is neither, so the filter
   *   bar does not apply and the strip says so.
   * - **Cost per install is blended** — marketing ÷ every install, organic
   *   ones included — which is the honest ceiling rather than the number an ad
   *   network reports about its own work.
   *
   * The whole strip is hidden when there is no money at all to report, rather
   * than sitting at six zeroes above the funnel.
   */
  function renderOverviewMoney(r) {
    var host = document.getElementById('ovMoney');
    var head = document.getElementById('ovMoneyHead');
    if (!host) return;

    var money = costSummary(r);
    var ix = Sales.index(salesList(), 'all', churnList());
    var s = Sales.summarize(ix, r.from, r.to);
    var live = money.spend || money.grossRevenue || s.mrr || s.bookings;

    if (head) head.classList.toggle('hidden', !live);
    host.classList.toggle('hidden', !live);
    if (!live) { host.innerHTML = ''; return; }

    var cut = storeCut();
    var tiles = [
      tile({
        label: 'Net profit in range', color: money.profit >= 0 ? COLOR.s3 : COLOR.red,
        value: fmtMoney(money.profit), smallValue: true,
        meta: fmtMoney(money.netRevenue) + ' after the store cut − ' + fmtMoney(money.spend) + ' spent' +
          (money.margin === null ? '' : ' · ' + fmtPct(money.margin) + ' margin')
      }),
      tile({
        label: 'Spend in range', color: ENTITY.impressions,
        value: fmtMoney(money.spend), smallValue: true,
        meta: fmtMoney(money.marketing) + ' marketing · ' + fmtMoney(money.other) + ' everything else'
      }),
      tile({
        label: 'Revenue, net of commission', color: ENTITY.revenue,
        value: fmtMoney(money.netRevenue), smallValue: true,
        meta: fmtMoney(money.grossRevenue) + ' at list · ' + fmtMoney(money.commission) +
          ' kept by the stores at ' + cut + '%'
      })
    ];

    /* The recurring side. `active` counts subscriptions only — a lifetime
       purchase and an unclassified legacy row are real money with no term, so
       counting either would put "13 active" beside an MRR that does not
       include them. Both are named in the meta line instead. */
    var noTerm = s.activeByPlan.lifetime.count + s.activeByPlan.unknown.count;
    tiles.push(tile({
      label: 'MRR at ' + labelDay(r.to), color: ENTITY.sales,
      value: fmtMoney(s.mrr), smallValue: true,
      meta: fmtMoney(s.arr) + ' a year · ' + fmtInt(s.active) + ' active ' +
        (s.active === 1 ? 'subscription' : 'subscriptions') +
        (noTerm ? ' · ' + fmtInt(noTerm) + ' more carry no term and are not in it' : '')
    }));

    tiles.push(tile({
      label: 'Bookings in range', color: ENTITY.sales,
      value: fmtMoney(s.bookings), smallValue: true,
      meta: 'cash taken · ' + fmtMoney(s.newMrr) + ' of new MRR' +
        (s.refunds ? ' · ' + fmtMoney(s.refunds) + ' refunded' : '')
    }));

    if (money.spend) {
      tiles.push(tile({
        label: 'Cost per install', value: fmtMoney(money.costPerInstall), smallValue: true,
        meta: 'blended · ' + fmtMoney(money.costPerPaid) + ' per paid conversion · ' +
          (money.roas === null ? 'no marketing spend' : fmtMoney(money.roas) + ' back per ' + (db.settings.currency || '$') + '1 of ads')
      }));
    }

    var be = breakevenSeries();
    tiles.push(tile({
      label: 'All-time net', value: fmtMoney(be.revenue - be.spend), smallValue: true,
      color: be.revenue - be.spend >= 0 ? COLOR.s3 : COLOR.red,
      meta: be.at
        ? 'broke even ' + labelFull(be.at) + ' · every day since ' + labelDay(be.from)
        : fmtMoney(be.spend - be.revenue) + ' still to make back · since ' + labelDay(be.from)
    }));

    host.innerHTML = tiles.join('');
  }

  var DOW_METRICS = {
    downloads: { label: 'downloads', color: function () { return ENTITY.downloads; }, fmt: fmtInt },
    sales: { label: 'paid conversions', color: function () { return ENTITY.sales; }, fmt: fmtInt },
    pageViews: { label: 'product page views', color: function () { return ENTITY.pageViews; }, fmt: fmtInt },
    impressions: { label: 'impressions', color: function () { return ENTITY.impressions; }, fmt: fmtInt },
    revenue: { label: 'revenue', color: function () { return ENTITY.revenue; }, fmt: fmtMoney }
  };

  /* Average per weekday over the range, plus the most recent occurrence of each. */
  function weekdayStats(p, from, to, field) {
    var acc = [];
    for (var i = 0; i < 7; i++) acc.push({ sum: 0, count: 0, last: null, lastDate: null });
    if (base().dates.length) {
      for (var d = from; d <= to; d = addDays(d, 1)) {
        var w = acc[dow(d)];
        var v = dayRec(p, d)[field];
        w.sum += v; w.count++;
        w.last = v; w.lastDate = d;   // dates ascend, so this ends on the latest one
      }
    }
    return acc;
  }

  function renderWeekday(r) {
    var field = state.dowMetric in DOW_METRICS ? state.dowMetric : 'downloads';
    var spec = DOW_METRICS[field];
    var keys = platKeys();
    var stats = {};
    keys.forEach(function (p) { stats[p] = weekdayStats(p, r.from, r.to, field); });
    var main = isCompare() ? null : keys[0];

    var x = WD.map(function (w, i) {
      var st = (stats[main] || stats[keys[0]])[i];
      return { label: w, full: WD_LONG[i] + (st.count ? ' · ' + st.count + ' in range' : '') };
    });

    var series;
    if (isCompare()) {
      series = keys.map(function (p) {
        return {
          key: p, name: platName(p) + ' average', color: ENTITY[p], type: 'bar', format: spec.fmt,
          values: stats[p].map(function (w) { return w.count ? w.sum / w.count : null; })
        };
      });
    } else {
      series = [
        { key: 'avg', name: 'Average ' + spec.label, color: spec.color(), type: 'bar', format: spec.fmt,
          values: stats[main].map(function (w) { return w.count ? w.sum / w.count : null; }) },
        // a neutral reference tick, not a second identity
        { key: 'last', name: 'Most recent', color: COLOR.text, type: 'marker', format: spec.fmt,
          values: stats[main].map(function (w) { return w.lastDate === null ? null : w.last; }) }
      ];
    }

    drawChart('ovDow', {
      x: x, series: series, height: 300, format: spec.fmt, xLabel: 'Weekday',
      yTickFormat: field === 'revenue'
        ? moneyTick : undefined,
      tooltipNote: function (i) {
        var st = (stats[main] || stats[keys[0]])[i];
        if (!st.count) return '';
        var note = st.count + ' ' + WD_LONG[i] + (st.count === 1 ? '' : 's') + ' in range';
        if (st.lastDate) {
          note += ' · most recent ' + labelFull(st.lastDate);
          var avg = st.sum / st.count;
          if (avg > 0) {
            var diff = ((st.last - avg) / avg) * 100;
            note += ' (' + (diff >= 0 ? '+' : '') + diff.toFixed(0) + '% vs average)';
          }
        }
        return note;
      }
    });
  }

  function mk(rows, plat, field, name, color, type, dashed) {
    return {
      key: plat + '.' + field, name: name, color: color, type: type || 'line',
      dashed: !!dashed,
      values: rows.map(function (r) { return r[field]; })
    };
  }

  function pctOf(a, b) { return b ? ((a / b) * 100).toFixed(1) + '%' : '–'; }

  /* ------------------------------------------------------- view: trial */

  /* The recent-conversion windows, in days. Fixed rather than following the
     range selector: "where is the rate heading" is a question about the last
     week against the last quarter, and a range picked for some other view
     should not change which windows answer it. */
  var CONV_WINDOWS = [7, 14, 30, 60, 90];

  /**
   * Conversion over the `n` days ending on `end`: paid in the window over the
   * installs that FINISHED THE TRIAL in the window (installed `trialExit()`
   * days before each day in it). That denominator is the whole point — a surge
   * of installs enters it only once it has had the full trial to decide, so a
   * spike in downloads cannot dilute the rate the way paid ÷ installs is
   * diluted. `installs` is carried for exactly that contrast.
   *
   * The numerator is sales by purchase date, which the store data cannot tie
   * back to an install, so a surge that buys DURING its trial lifts the rate
   * early. The UI says so rather than pretending the two sides are one cohort.
   *
   * `covered` is how many of the window's days the data spine reaches; a
   * window longer than the history is reported as partial, not as zero.
   */
  function windowConv(p, end, n) {
    var T = trialExit();
    var b = base();
    var from = addDays(end, -(n - 1));
    var out = { from: from, to: end, days: n, covered: 0, paid: 0, crossed: 0, installs: 0 };
    if (!b.dates.length) return finishConv(out);
    for (var d = from; d <= end; d = addDays(d, 1)) {
      if (d >= b.start && d <= b.end) out.covered += 1;
      var r = dayRec(p, d);
      out.paid += r.sales;
      out.installs += r.downloads;
      out.crossed += dayRec(p, addDays(d, -T)).downloads;
    }
    return finishConv(out);
  }
  function finishConv(o) {
    o.rate = o.crossed ? (o.paid / o.crossed) * 100 : null;
    o.installRate = o.installs ? (o.paid / o.installs) * 100 : null;
    o.partial = o.covered < o.days;
    var ci = wilson(o.paid, o.crossed);
    o.lo = ci ? ci.lo : null;
    o.hi = ci ? ci.hi : null;
    return o;
  }

  /**
   * 95% Wilson score interval for k of n, in percent — the honest width of a
   * small-sample rate. Null when it does not apply: no one in the denominator,
   * or more purchases than people finishing the trial (possible here, since
   * the numerator is not a subset of the denominator), where a binomial
   * interval would be describing something that did not happen.
   */
  function wilson(k, n) {
    if (!n || k < 0 || k > n) return null;
    var z = 1.96, p = k / n, z2 = z * z;
    var den = 1 + z2 / n;
    var mid = (p + z2 / (2 * n)) / den;
    var half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
    return { lo: Math.max(0, mid - half) * 100, hi: Math.min(1, mid + half) * 100 };
  }

  function renderRecentConversion(main) {
    var end = asOf();
    var T = trialExit();
    document.querySelectorAll('.trExitDay').forEach(function (el) { el.textContent = String(T); });
    var scope = document.getElementById('trRecentScope');
    if (scope) scope.textContent = 'through ' + labelFull(end) + (main === 'all' ? '' : ' · ' + platName(main));

    var rows = CONV_WINDOWS.map(function (n) {
      var cur = windowConv(main, end, n);
      var prev = windowConv(main, addDays(end, -n), n);
      var move = cur.rate !== null && prev.rate !== null && !prev.partial ? cur.rate - prev.rate : null;
      return '<tr><td>Last ' + n + ' days' +
          (cur.partial ? ' <span class="na">(' + cur.covered + ' days of data)</span>' : '') + '</td>' +
        '<td>' + fmtInt(cur.paid) + '</td>' +
        '<td>' + fmtInt(cur.crossed) + '</td>' +
        '<td><b>' + fmtPct(cur.rate) + '</b></td>' +
        '<td>' + (cur.lo === null ? '<span class="na">–</span>'
          : '<span class="na">' + cur.lo.toFixed(1) + '–' + cur.hi.toFixed(1) + '%</span>') + '</td>' +
        '<td>' + (move === null ? '<span class="na">–</span>' : ptsSpan(move)) + '</td>' +
        '<td>' + fmtPct(cur.installRate) + '</td></tr>';
    }).join('');

    /* The surge itself, stated: everyone still inside the trial is in NO rate
       above yet, and saying how many is what makes a flat rate during a surge
       readable as "not decided yet" rather than "not converting". */
    var s = summarize(main, end, end);
    var waiting = s.inTrial;
    /* The cohorts still inside the trial are the last T days' (ages 0 to
       trialDays inclusive), so the surge test compares exactly those days
       with the T days before them. */
    var trialDaysBack = windowConv(main, end, T).installs;
    var prevBack = windowConv(main, addDays(end, -T), T).installs;
    var surge = prevBack > 0 && trialDaysBack >= prevBack * 1.5;

    document.getElementById('trRecent').innerHTML =
      '<div class="table-scroll"><table><thead><tr><th>Window</th><th>Paid</th><th>Finished trial</th>' +
      '<th>Conversion</th><th>± range</th><th>vs the window before</th><th>Paid ÷ installs</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>' +
      '<p class="hint" style="margin:8px 0 0"><b>' + fmtInt(waiting) + '</b> ' +
        (waiting === 1 ? 'install is' : 'installs are') + ' still inside the ' + trialDays() +
        '-day trial and in none of the conversion rates yet — they enter as they reach day ' + T + '.' +
        (surge
          ? ' That is <b>' + (trialDaysBack / prevBack).toFixed(1) + '×</b> the installs of the ' + (T - 1) +
            ' days before, so the short windows will move a lot over the next two weeks as those people ' +
            'finish the trial. Purchases they make <em>during</em> the trial are already counted, which lifts ' +
            'the short windows early; the rate settles once they have all finished.'
          : '') +
      '</p>';
  }

  function renderRollingConversion(main, r) {
    var days = [];
    for (var d = r.from; d <= r.to; d = addDays(d, 1)) days.push(d);
    var T = trialExit();
    var line = function (n) {
      return days.map(function (d) { return windowConv(main, d, n).rate; });
    };
    var lifetime = days.map(function (d) {
      var out = cumAt(main, addDays(d, -T), 'downloads');
      return out ? (cumAt(main, d, 'sales') / out) * 100 : null;
    });
    drawChart('trRolling', {
      x: days.map(dayX), height: 260, format: fmtPct, xLabel: 'Day',
      yTickFormat: function (v) { return v.toFixed(v < 10 ? 1 : 0) + '%'; },
      series: [
        { key: 'r7', name: 'Last 7 days', color: COLOR.s1, type: 'line', format: fmtPct, values: line(7) },
        { key: 'r30', name: 'Last 30 days', color: ENTITY.trialEnd, type: 'line', format: fmtPct, values: line(30) },
        { key: 'life', name: 'Lifetime', color: COLOR.muted, type: 'line', dashed: true, format: fmtPct, values: lifetime }
      ],
      emptyText: 'No one has finished the trial in this range yet.'
    });
  }

  function renderTrial() {
    var r = activeRange();
    var main = isCompare() ? 'all' : platKeys()[0];
    var s = summarize(main, r.from, r.to);
    var cur = { ios: summarize('ios', r.from, r.to), android: summarize('android', r.from, r.to) };
    var splitOf = function (fn) {
      return isCompare() ? [
        { name: 'iOS', color: ENTITY.ios, value: fn(cur.ios) },
        { name: 'Android', color: ENTITY.android, value: fn(cur.android) }
      ] : null;
    };

    document.getElementById('trTiles').innerHTML = [
      tile({
        label: 'Crossed day ' + trialDays() + ' in range', color: ENTITY.trialEnd, value: fmtInt(s.trialEnd),
        meta: 'reached day ' + trialExit() + ' during this range — they installed between ' +
          labelFull(addDays(r.from, -trialExit())) + ' and ' + labelFull(addDays(r.to, -trialExit())),
        split: splitOf(function (x) { return fmtInt(x.trialEnd); })
      }),
      tile({
        label: 'Paid in range', color: ENTITY.sales, value: fmtInt(s.sales),
        meta: fmtMoney(s.revenue) + ' · ' + fmtMoney(s.arppu) + ' per paying user',
        split: splitOf(function (x) { return fmtInt(x.sales); })
      }),
      tile({
        label: 'In-range convert rate', value: fmtPct(s.trialEnd ? (s.sales / s.trialEnd) * 100 : null),
        meta: fmtInt(s.sales) + ' paid ÷ ' + fmtInt(s.trialEnd) + ' who crossed day ' + trialExit() + ' in this range',
        split: splitOf(function (x) { return fmtPct(x.trialEnd ? (x.sales / x.trialEnd) * 100 : null); })
      }),
      tile({
        label: 'Lifetime convert — past trial', value: fmtPct(s.convOfOutOfTrial),
        meta: 'all-time paid ÷ everyone all-time past day ' + trialDays(),
        split: splitOf(function (x) { return fmtPct(x.convOfOutOfTrial); })
      }),
      tile({
        label: 'Revenue per install', value: fmtMoney(s.rpi), smallValue: true,
        meta: 'all-time revenue ÷ all-time installs',
        split: splitOf(function (x) { return fmtMoney(x.rpi); })
      }),
      tile({
        label: 'Still inside the trial', color: ENTITY.inTrial, value: fmtInt(s.inTrial),
        meta: 'installed within the last ' + trialDays() + ' days — not yet a conversion opportunity',
        split: splitOf(function (x) { return fmtInt(x.inTrial); })
      })
    ].join('');

    renderRecentConversion(main);
    renderRollingConversion(main, r);

    /* Funnel — a true nested funnel: every step after "downloads" is a subset of the
       installs in this range, aged forward to today. (Using crossings that happened
       during the range instead would compare two different install windows.) */
    document.getElementById('trFunnelScope').textContent = labelFull(r.from) + ' → ' + labelFull(r.to);
    var steps = [
      { name: 'Impressions', sub: 'store listing seen', v: s.impressions, color: ENTITY.impressions },
      { name: 'Product page views', sub: 'tapped through', v: s.pageViews, color: ENTITY.pageViews },
      { name: 'First-time downloads', sub: 'installed', v: s.downloads, color: ENTITY.downloads },
      { name: 'Now past day ' + trialDays(), sub: 'of those installs, day ' + trialExit() + '+ by now',
        v: s.cohortPastTrial, color: ENTITY.trialEnd },
      { name: 'Paid', sub: 'sales recorded in this range', v: s.sales, color: ENTITY.sales }
    ];
    var maxV = Math.max.apply(null, steps.map(function (x) { return x.v; })) || 1;
    var html = '';
    steps.forEach(function (st, i) {
      if (i === steps.length - 1) {
        // sales are recorded on the purchase date, not attributed back to a cohort —
        // so a step rate here would be comparing two different populations
        html += '<div class="funnel-gap">↓ recorded separately — sales are not attributed back to an install cohort</div>';
      } else if (i > 0) {
        var prev = steps[i - 1].v;
        var rate = prev ? (st.v / prev) * 100 : null;
        html += '<div class="funnel-gap">↓ ' + (rate === null ? '–' : fmtPct(rate)) +
          ' of ' + esc(steps[i - 1].name.toLowerCase()) + '</div>';
      }
      html += '<div class="funnel-step">' +
        '<div class="fname">' + esc(st.name) + '<small>' + esc(st.sub) + '</small></div>' +
        '<div class="funnel-bar" style="background:' + st.color + ';opacity:.9;width:' +
          Math.max(0.4, (st.v / maxV) * 100) + '%"></div>' +
        '<div class="fval">' + fmtInt(st.v) + '<small>' + pctOf(st.v, steps[0].v) + ' of impressions</small></div>' +
        '</div>';
    });
    document.getElementById('trFunnel').innerHTML = html;

    /* pressure points per period */
    var rows = buildBuckets(main, r.from, r.to);
    var pressSeries = isCompare()
      ? ['ios', 'android'].reduce(function (acc, p) {
          var rr = buildBuckets(p, r.from, r.to);
          acc.push(mk(rr, p, 'wallHit', platName(p) + ' past day ' + wallDays(), ENTITY[p], 'bar'));
          return acc;
        }, []).concat(['ios', 'android'].map(function (p) {
          return mk(buildBuckets(p, r.from, r.to), p, 'sales', platName(p) + ' paid', ENTITY[p], 'line', true);
        }))
      : [
          mk(rows, main, 'trialEnd', 'Past day ' + trialDays(), ENTITY.trialEnd, 'bar'),
          mk(rows, main, 'sales', 'Paid', ENTITY.sales, 'line')
        ];
    drawChart('trPressure', { x: xAxis(rows), series: pressSeries, height: 280, format: fmtInt });

    /* cumulative conversion rate over time */
    var rateSeries = isCompare()
      ? ['ios', 'android'].map(function (p) {
          return mk(buildBuckets(p, r.from, r.to), p, 'paidOfWall', platName(p) + ' of wall-hitters', ENTITY[p], 'line');
        })
      : [
          mk(rows, main, 'paidOfInstalls', 'of all installs', ENTITY.downloads, 'line'),
          mk(rows, main, 'paidOfTrial', 'of everyone past day ' + trialDays(), ENTITY.trialEnd, 'line')
        ];
    rateSeries.forEach(function (s) { s.format = fmtPct; });
    drawChart('trRate', {
      x: xAxis(rows), series: rateSeries, height: 280, format: fmtPct,
      yTickFormat: function (v) { return v.toFixed(v < 10 ? 1 : 0) + '%'; }
    });
  }

  /* ------------------------------------------------------ view: cohorts */

  function renderCohorts() {
    var b = base();
    var r = activeRange();
    var grain = state.cohGrain;
    var main = isCompare() ? 'all' : platKeys()[0];
    var T = trialExit(), Wd = wallExit(), now = asOf();

    var rows = buildBuckets(main, r.from, r.to, grain).filter(function (x) { return x.downloads > 0; });
    var iosRows = buildBuckets('ios', r.from, r.to, grain);
    var andRows = buildBuckets('android', r.from, r.to, grain);
    var byKey = {};
    iosRows.forEach(function (x) { (byKey[x.key] = byKey[x.key] || {}).ios = x; });
    andRows.forEach(function (x) { (byKey[x.key] = byKey[x.key] || {}).android = x; });

    var totalCohort = rows.reduce(function (a, x) { return a + x.downloads; }, 0);
    var matured = { trial: 0, wall: 0, young: 0 };
    rows.forEach(function (x) {
      var age = diffDays(x.start, now);
      if (age >= T) matured.wall += x.downloads;
      else matured.young += x.downloads;
    });

    document.getElementById('cohTiles').innerHTML = [
      tile({ label: 'Cohorts in range', value: fmtInt(rows.length), smallValue: true, meta: 'grouped by ' + grain }),
      tile({ label: 'Installs in these cohorts', color: ENTITY.downloads, value: fmtInt(totalCohort) }),
      tile({ label: 'Fully past the trial', color: ENTITY.wallHit, value: fmtInt(matured.wall), meta: pctOf(matured.wall, totalCohort) + ' of these installs' }),
      tile({ label: 'Still inside the trial', color: ENTITY.inTrial, value: fmtInt(matured.young), meta: 'too young to judge — ' + pctOf(matured.young, totalCohort) + ' of these installs' })
    ].join('');

    var head = '<tr><th>Cohort</th><th>Age (days)</th><th style="text-align:left">Status</th><th>Installs</th><th>iOS</th><th>Android</th>' +
      '<th>Share</th><th>Cumulative</th></tr>';
    var run = 0;
    var body = rows.slice().reverse().map(function (x) {
      var age = diffDays(x.start, now);
      var status = age >= T ? '<span class="pill past14">Past the ' + trialDays() + '-day trial</span>'
        : '<span class="pill trial">In trial</span>';
      return { x: x, age: age, status: status };
    });
    // cumulative reads oldest → newest, then display newest first
    var cumMap = {};
    rows.forEach(function (x) { run += x.downloads; cumMap[x.key] = run; });
    var bodyHTML = body.map(function (o) {
      var x = o.x, pair = byKey[x.key] || {};
      return '<tr><td>' + esc(bucketLabel(x.key, grain).full) + '</td>' +
        '<td>' + o.age + '</td><td style="text-align:left">' + o.status + '</td>' +
        '<td>' + fmtInt(x.downloads) + '</td>' +
        '<td>' + fmtInt(pair.ios ? pair.ios.downloads : 0) + '</td>' +
        '<td>' + fmtInt(pair.android ? pair.android.downloads : 0) + '</td>' +
        '<td>' + pctOf(x.downloads, totalCohort) + '</td>' +
        '<td>' + fmtInt(cumMap[x.key]) + '</td></tr>';
    }).join('');
    document.getElementById('cohTable').innerHTML = rows.length
      ? '<div class="table-scroll"><table><thead>' + head + '</thead><tbody>' + bodyHTML + '</tbody></table></div>'
      : '<div class="empty">No install cohorts in this range.</div>';

    /* maturity chart — each cohort sits in exactly one band */
    var young = [], old = [];
    rows.forEach(function (x) {
      var age = diffDays(x.start, now);
      young.push(age < T ? x.downloads : 0);
      old.push(age >= T ? x.downloads : 0);
    });
    drawChart('cohChart', {
      x: rows.map(function (x) { return bucketLabel(x.key, grain); }),
      series: [
        { key: 'young', name: 'Still in trial', color: ENTITY.inTrial, type: 'bar', values: young },
        { key: 'old', name: 'Past the ' + trialDays() + '-day trial', color: ENTITY.wallHit, type: 'bar', values: old }
      ],
      stacked: true, height: 300, format: fmtInt, xLabel: 'Cohort',
      tooltipNote: function (i) { return rows[i] ? 'Age ' + diffDays(rows[i].start, now) + ' days' : ''; }
    });
  }

  /* ---------------------------------------------------- view: app usage */

  /* The one view fed by the app rather than by store CSVs.
   *
   * All of the arithmetic lives in analytics.js — see its header for the three
   * rules it exists to enforce (never sum actives across days, immature is not
   * churned, a rate carries its denominator). This file is presentation: it
   * decides what to draw and how to say what a number does not know.
   *
   * The data is read-only and lives outside `db`, so sync.js never sees it.
   * Events, by contrast, ARE part of `db` and do sync — they are the one thing
   * on this screen a human enters. */

  var A = window.Analytics;
  var CS = window.Costs;

  var PING_DAYS = 400;                 // history pulled in one call, then cached
  var pings = { status: 'idle', report: null, at: null, error: '', stale: false };

  /* The counter's last answer, kept in localStorage beside the store.

     It is the only source on this page that is NOT part of `db` — it is
     read-only and never synced — so it used to live in memory alone, which
     meant App usage and Timeline opened on "Reading the counter…" every single
     time however recently you had read it. Cached, they open on the numbers you
     last saw and swap them for the fresh ones a moment later, exactly like
     every other view.

     `stale` is what stops the cache being mistaken for a fetch: a cached report
     is drawn immediately AND refetched, where a report fetched this session is
     left alone until the auto-refresh comes round. It is also why the alerts
     baseline is not seeded from this — see the note in `pingLoad`. */
  var PING_KEY = KEY + '.pings';

  function loadPingCache() {
    try {
      var raw = localStorage.getItem(PING_KEY);
      if (!raw) return;
      var p = JSON.parse(raw);
      if (!p || !p.report) return;
      pings.report = p.report;
      pings.at = p.at ? new Date(p.at) : null;
      pings.status = 'ready';
      pings.stale = true;
    } catch (e) { /* unreadable cache is no cache */ }
  }

  function savePingCache() {
    try {
      localStorage.setItem(PING_KEY, JSON.stringify({
        at: pings.at ? pings.at.toISOString() : null, report: pings.report
      }));
    } catch (e) {
      /* 400 days of cohorts is the biggest thing this page stores, and it is
         the most disposable: if the quota is tight the journal keeps the room. */
      try { localStorage.removeItem(PING_KEY); } catch (e2) { /* ignore */ }
    }
  }
  var pingUI = { tlMode: 'usage', tlMetric: 'active', curveMode: 'all', presenceMode: 'gap', trendAge: '3', heatGrain: 'week', cohort: null, event: null, editing: null, rawKind: 'all', fltSort: 'installs' };

  var PC = {
    fresh: COLOR.green,        // first run — an install the counter had not seen
    back: COLOR.s1,            // returning
    active: COLOR.s1,
    downloads: COLOR.s2,       // store-sourced, deliberately not the blue above
    pageViews: COLOR.s5,
    subs: ENTITY.sales,        // violet, as "paid" is everywhere else
    activation: COLOR.s6,      // green — the step between installing and paying,
                               // and the same green its alert card wears
    reading: COLOR.s5,         // a reading taken TODAY — deliberately not the
                               // activation green: one is a first, one is a
                               // habit, and the two are read side by side
    trial: COLOR.green,
    postTrial: COLOR.gold,
    wall: COLOR.red
  };

  /* All THREE counter-fed views repaint when the fetch lands. Naming only one
     of them here is how the Timeline tab ended up rendering an empty chart: the
     data arrived, and nothing asked the view to draw it again. */
  function repaintPingViews() {
    if (state.view !== 'ping' && state.view !== 'timeline' && state.view !== 'pings') return;
    /* Through renderAll while a skeleton is up, because the skeleton is what is
       currently standing in for the view and only renderAll takes it down. */
    if (skeletonOn) { renderAll(); return; }
    if (state.view === 'ping') renderPing();
    else if (state.view === 'pings') renderPings();
    else renderTimelineView();
  }

  /* The filter bar's platform, as the ping index speaks it. Anything that is
     not one of the two stores reads as "all", and the platform tile carries the
     split instead. */
  function pingPlatform() {
    return (state.platform === 'ios' || state.platform === 'android') ? state.platform : 'all';
  }

  function pingLoad(force) {
    if (pings.status === 'loading') return Promise.resolve();
    if (pings.status === 'ready' && !force && !pings.stale) return Promise.resolve();
    pings.status = 'loading';
    pings.error = '';
    /* Only repaint into the loading state when there is nothing on screen to
       keep. A refetch holds the numbers it already has and swaps them when the
       new ones land — tearing the view down and rebuilding it is the whole
       reason the page used to blink on every refresh. */
    if (!pings.report) repaintPingViews();
    return window.Api.call('PINGS', { since: addDays(today(), -PING_DAYS) }).then(function (res) {
      pings.report = res || { open: [], sub: [], act: [] };
      pings.at = new Date();
      pings.status = 'ready';
      pings.stale = false;
      savePingCache();
      /* Every path that reads the counter goes through here, so this is the one
         place the live alerts have to hang off. The baseline they compare
         against is REMEMBERED across sessions (alerts.js), so opening the
         dashboard after a day away announces what arrived while it was shut —
         which is why the cached report above is never handed to `sync`. Feeding
         it the cache first would move the baseline forward to what you have
         already been told about, and the news would be swallowed silently.
         A failure to make a noise must never cost the repaint. */
      if (window.Alerts) {
        try { window.Alerts.sync(pings.report); } catch (e) { /* never block the view */ }
      }
      repaintPingViews();
    }).catch(function (err) {
      pings.status = 'error';
      pings.error = (err && err.message) || 'Could not reach the counter.';
      repaintPingViews();
    });
  }

  /* --------------------------------------------------------------- events */

  function events() { return db.events || (db.events = []); }

  /**
   * Releases, as annotations the dashboard derives rather than stores.
   *
   * The app's own release log (mobile/src/lib/whatsNew.ts, generated into
   * releases.js) already knows every version and the day it was cut, so a
   * hand-entered copy would only drift from what actually shipped. They behave
   * like events everywhere it matters — flags on charts, before/after analysis
   * — but they are read-only, and `derived` is what stops the editor offering
   * to change something this dashboard does not own.
   */
  function releaseEvents() {
    return (window.RELEASES || []).map(function (r) {
      return {
        id: 'rel-' + r.version,
        date: r.date,
        category: 'RELEASE',
        type: 'New version',
        title: 'v' + r.version,
        note: (r.notes || []).join(' '),
        derived: true
      };
    });
  }

  /**
   * Ad spots, as annotations. Same argument as releases: Edit data already
   * knows the day each spot started and stopped, so a hand-entered MARKETING
   * event beside it would be a second copy free to drift. They are derived and
   * therefore not editable from the event form — the spot itself is edited in
   * the Spending section.
   */
  function adEvents() {
    return CS.adMarks(ads()).map(function (m) {
      return {
        id: m.id,
        date: m.date,
        category: 'MARKETING',
        type: m.ad.platform || 'Ad spot',
        title: m.ad.name + (m.edge === 'end' ? ' ended' : ' started'),
        note: m.ad.note || '',
        derived: true
      };
    });
  }

  /** Everything that can be annotated or analysed: recorded plus derived. */
  function timelineItems() {
    return events().concat(releaseEvents()).concat(adEvents());
  }

  function eventById(id) {
    return timelineItems().filter(function (e) { return e.id === id; })[0] || null;
  }
  function newEventId() {
    return 'ev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }
  function putEvent(ev) {
    var list = events();
    var at = -1;
    list.forEach(function (e, i) { if (e.id === ev.id) at = i; });
    if (at >= 0) list[at] = ev; else list.push(ev);
    list.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    save();
  }
  function removeEvent(id) {
    db.events = events().filter(function (e) { return e.id !== id; });
    if (pingUI.event === id) pingUI.event = null;
    save();
  }

  /* How each kind of annotation draws its rule. The pattern is the category,
     so a chart can be read without hovering: releases dashed, marketing dotted,
     store changes dash-dot, everything else solid. */
  var MARK_DASH = {
    RELEASE: '6 4',
    MARKETING: '1 5',
    STORE: '6 3 2 3',
    EXTERNAL: null
  };

  /**
   * Chart annotations for a day-indexed x axis.
   *
   * Built centrally and handed to whichever chart wants them, so no chart ever
   * decides for itself what happened on a date — that was the whole point of
   * recording events in one place.
   */
  function marksFor(days, indexOf) {
    var idx = {};
    days.forEach(function (d, i) { idx[d] = i; });
    /* `days` is the axis when a chart is per-day, and every day the axis covers
       when it is per-week or per-month. `indexOf` is how the second kind says
       which column a date belongs in; without it a Wednesday release would be
       dropped from a weekly chart for not being a bucket's first day. */
    var at = indexOf || function (d) { return idx[d]; };
    return A.eventsBetween(timelineItems(), days[0], days[days.length - 1]).map(function (ev) {
      var cat = A.EVENT_CATEGORIES[ev.category] || {};
      return {
        id: ev.id,
        index: at(ev.date),
        color: A.eventColor(ev),
        title: ev.title,
        categoryLabel: (cat.label || 'Event') + (ev.type ? ' · ' + ev.type : ''),
        dateLabel: labelDay(ev.date),
        note: ev.note || '',
        dash: MARK_DASH[ev.category] || null
      };
    }).filter(function (m) { return m.index !== undefined; });
  }

  /* Clicking a flag opens its before/after — but ONLY on the Timeline tab,
     where that analysis lives.
     A flag used to navigate: a click anywhere else switched you to Timeline and
     scrolled you to the event. That is a whole-view change fired by a rule two
     pixels wide, and on a touch screen it was unusable — the rules sit on top of
     the plot, a tap near one to read a day's value landed on the flag instead,
     and the App usage view you were reading vanished. There is no way to
     "hover instead" on a phone, so the only safe behaviour is to do nothing:
     the flag still carries its tooltip, and Timeline is a tab away. */
  /* Charts only get a click handler on the tab where the click leads somewhere.
     Everywhere else the flag is a hover target and nothing more, which is also
     what stops `charts.js` painting a pointer cursor over a rule that does not
     act. */
  function markClickFor() { return state.view === 'timeline' ? onMarkClick : null; }

  function onMarkClick(mark) {
    if (state.view !== 'timeline') return;
    pingUI.event = mark.id;
    renderTimelineView();
    var node = document.getElementById('pgEventAnalysis');
    if (node) node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /* ------------------------------------------------------------ formatting */

  /** A rate, with "not yet knowable" kept distinct from zero. */
  function fmtRate(r) {
    if (!r || !r.available) return '<span class="na" title="No cohort has reached this milestone yet">–</span>';
    return fmtPct(r.pct);
  }
  function rateMeta(r, noun) {
    if (!r || !r.available) {
      var waiting = r && r.immature ? r.immature + ' cohort' + (r.immature === 1 ? '' : 's') + ' still too young' : 'not enough history yet';
      return waiting;
    }
    return fmtInt(r.kept) + ' of ' + fmtInt(r.of) + ' ' + (noun || 'installs') +
      (r.immature ? ' · ' + r.immature + ' cohort' + (r.immature === 1 ? '' : 's') + ' too young to count' : '') +
      (r.small ? ' · <span class="warn-small">small sample</span>' : '');
  }

  /* ---------------------------------------------------------------- render */

  function pingStatusHTML() {
    // A refetch over data we already hold says nothing: the header's refresh is
    // already spinning, and a banner appearing above the charts would move
    // every one of them down a line and back.
    if (pings.status === 'loading') {
      return pings.report ? '' :
        '<div class="card" style="margin-bottom:14px"><div class="empty">Reading the counter…</div></div>';
    }
    if (pings.status === 'error') {
      return '<div class="card" style="margin-bottom:14px"><div class="empty">' + esc(pings.error) +
        ' <button class="btn sm" id="pgRetry" style="margin-left:8px">Try again</button></div></div>';
    }
    return '';
  }

  function renderPing() {
    document.getElementById('pgStatus').innerHTML = pingStatusHTML();
    var retry = document.getElementById('pgRetry');
    if (retry) retry.addEventListener('click', function () { pingLoad(true); });

    var full = A.index(pings.report, pingPlatform());
    /* Everything below reads the index AS OF the cursor day, which is the
       counter's newest until somebody steps back. `full` is kept only for the
       cursor control itself, which has to know where the ends of the road are.
       */
    syncDayCursor(full);
    var ix = asOfCursor(full);
    /* Anything we hold is worth drawing, whatever the fetch is doing now: a
       failed refresh should leave the last good read on screen under its error,
       not replace a working page with an empty one. */
    var ready = pings.status === 'ready' || !!pings.report;
    var blank = !ix.days.length;

    var hosts = ['pgTilesToday', 'pgTilesRange', 'pgTilesLife', 'pgTodayNote', 'pgRangeNote', 'pgHeat', 'pgCohortDetail', 'pgTransitions', 'pgConversion',
      'pgActivationRates', 'pgMethodNote', 'pgMeasureNote', 'pgMeasureRates', 'pgReadMethodNote',
      'pgPayNote', 'pgSurfaceNote', 'pgTierNote', 'pgBuildNote', 'pgBuildShareNote',
      'pgFunnelNote', 'pgOfferNote', 'pgEventNote', 'pgLogNote', 'pgDigNote',
      'pgFaultTiles', 'pgFaultHeadNote', 'pgCrashNote', 'pgFaultNote',
      'pgWeekdayRetention', 'pgPlatformNote', 'pgFilterNote'];
    if (!ready || blank) hosts.forEach(function (id) {
      var n = document.getElementById(id);
      if (n) n.innerHTML = '';
    });
    if (!ready) return;

    /* The two group notes. This is what is left of the old "counter data
       through <date>" row, which stated the counter's last day above a wall of
       tiles that each already carried that date in their own label.

       What the row was actually FOR is the caveat, and the caveat is only
       sometimes true: a last day that IS today is a partial count, so every
       comparison against it is reading a day that is not finished. That is
       said here, under the heading it applies to, and nothing is said when
       there is nothing to say. When the counter's newest day is not today —
       nobody has opened the app yet, or the report is cached — the note names
       the day instead, because then "Today" is not the day it means. */
    /* The range heading names the window it covers. The filter bar says which
       range is selected; this says what that resolved to, which is not the
       same thing on a counter whose history is shorter than the selection. */
    var rangeNote = document.getElementById('pgRangeNote');
    if (rangeNote) {
      var rr = blank ? null : pingRange(ix);
      rangeNote.textContent = rr
        ? labelFull(rr.from) + ' – ' + labelFull(rr.to) +
          ' · ' + fmtInt(A.range(rr.from, rr.to).length) + ' days'
        : '';
    }

    /* The heading names the day the tiles under it are about. "Today" is only
       true while the cursor is on the counter's newest day — stepped back, the
       section is about a specific Saturday and saying "Today" over six tiles
       that each read "on Sep 12" is the heading contradicting its own
       contents. */
    var todayTitle = document.getElementById('pgTodayTitle');
    if (todayTitle) {
      todayTitle.textContent = (blank || !state.pingDay) ? 'Today' : labelFull(ix.last);
    }
    var todayNote = document.getElementById('pgTodayNote');
    if (todayNote) {
      todayNote.textContent = blank ? ''
        : state.pingDay ? 'Stepped back — everything below is as of this day'
        : ix.last === today() ? labelDay(ix.last) + ' — still running, so it is a partial day'
        : 'Newest day with pings: ' + labelFull(ix.last);
    }

    if (blank) {
      document.getElementById('pgHeat').innerHTML =
        '<div class="empty">No pings yet. The counter starts filling the first time a build carrying it is opened.</div>';
      ['pgTimeline', 'pgCurve', 'pgSurvival', 'pgPresence', 'pgTrend', 'pgActiveCohort', 'pgPurchaseAge',
        'pgActivationAge', 'pgMethods', 'pgMeasureDaily', 'pgMeasureCurve', 'pgReadMethods',
        'pgPayDaily', 'pgSurfaces', 'pgTiers', 'pgBuilds', 'pgBuildShare',
        'pgFunnel', 'pgOffers', 'pgEvents', 'pgLogs', 'pgDig',
        'pgCrashDaily', 'pgFaultDaily',
        'pgPlatforms', 'pgWeekday'].forEach(function (id) {
        drawChart(id, { x: [], series: [], emptyText: 'Waiting for the first ping.' });
      });
      return;
    }

    var r = pingRange(ix);
    var days = A.range(r.from, r.to);
    var marks = marksFor(days);
    var scoped = scopeToRange(ix, r);

    renderPingTiles(scoped, r, days);
    renderTimeline(scoped, days, marks);
    renderCurve(scoped);
    renderSurvival(scoped);
    renderPresence(scoped);
    renderTrend(scoped);
    renderHeat(scoped);
    renderActiveByCohort(scoped, r);
    renderPurchases(scoped, r);
    renderActivation(scoped, days);
    renderMeasuring(scoped, days);
    renderCaptureFunnel(scoped, days);
    renderReadingMethods(scoped, days);
    renderPaywall(scoped, days);
    renderOffers(scoped, days);
    renderEvents(scoped, days);
    renderUsage(scoped, days);
    renderFaultUsage(scoped, days, r);
    renderTierBuild(scoped, days);
    /* The one card that stays on the FULL index by design: it is what the
       platform filter is a slice of, so filtering it would leave nothing to
       compare. Its hint says so on screen. */
    renderPingPlatforms(ix, days);
    renderPingWeekday(scoped, days);
  }

  /**
   * The filter bar's range, applied to the cohort-based half of App usage.
   *
   * Only `cohorts` is narrowed — to the installs BORN inside the range. Every
   * day map (`open` / `sub` / `act` / `days` / `last`) is left whole on purpose,
   * because a cohort born inside the range has to be aged with data from after
   * it: clipping the days too would report D30 retention as "not yet available"
   * for every cohort in any window shorter than a month, which is not a filter,
   * it is a lie about maturity.
   *
   * This exists because changing the range used to move the tiles, the timeline
   * and the weekday chart while the retention curve, the survival funnel, the
   * cohort heatmap and the active-by-age chart all quietly went on reporting
   * all-time numbers — four cards on one screen answering a different question
   * from the six above them, with nothing on screen saying so.
   */
  function scopeToRange(ix, r) {
    if (!r || (!r.from && !r.to)) return ix;
    var cohorts = ix.cohorts.filter(function (c) {
      return (!r.from || c >= r.from) && (!r.to || c <= r.to);
    });
    /* A range holding no cohort at all would blank every retention card. That
       is the honest answer — the cards say "no cohort has reached this yet"
       rather than showing numbers the range excludes. */
    var out = {};
    for (var k in ix) out[k] = ix[k];
    out.cohorts = cohorts;
    return out;
  }

  /**
   * The index as it stood at the end of the cursor day.
   *
   * This is the WHOLE of the day cursor, and it is one function on purpose.
   * `ix.last` is already "the day the today-tiles describe" everywhere in this
   * view — *Active on*, *Installs on*, *Measured on*, the deltas beside them,
   * and `pingRange`'s own window all read it — so moving that one field moves
   * the entire view to that day with no second implementation to drift from
   * the first. Days after the cursor are dropped, and so are cohorts born
   * after it: an "as of Sep 12" view that knew about an install from Sep 14
   * would be answering a question nobody asked.
   *
   * It is a shallow copy, the same shape `scopeToRange` makes, so the route
   * maps underneath are shared rather than rebuilt on every render.
   */
  /**
   * Draw the cursor control, and keep it inside the road.
   *
   * `full` is the UNCLAMPED index, because this is the one thing that has to
   * know both ends: you cannot step forward past the newest day the counter
   * holds, and you cannot step back before its first. Both arrows are DISABLED
   * at their end rather than tappable-then-refused, which is the same rule the
   * strap picker follows in the app.
   *
   * A day inside the window with nothing in it is a different thing and stays
   * steppable — the view says so, because "no pings recorded" is a fact about
   * that day and not a failure to load.
   */
  function syncDayCursor(full) {
    var group = document.getElementById('fgDay');
    if (!group) return;
    var newest = (full && full.last) || '';
    var oldest = (full && full.first) || '';
    /* A cursor beyond either end is nonsense to keep: the counter's window
       slides, so a day pinned three weeks ago can fall off the back of it. */
    if (state.pingDay && (!newest || state.pingDay >= newest || (oldest && state.pingDay < oldest))) {
      if (!newest || state.pingDay >= newest) state.pingDay = '';
      else state.pingDay = oldest;
      saveUI();
    }
    var day = state.pingDay || newest;
    var onNewest = !state.pingDay;

    var label = document.getElementById('dayLabel');
    if (label) {
      /* On the newest day the label says so AND gives the date: the control
         reads as "you are here" rather than as a date somebody chose. */
      label.textContent = !day ? '—'
        : onNewest ? 'Today \u00b7 ' + labelDay(day)
        : WD[dow(day)] + ' ' + labelDay(day);
    }
    var back = document.getElementById('dayBack');
    var fwd = document.getElementById('dayFwd');
    if (back) back.disabled = !day || !oldest || day <= oldest;
    if (fwd) fwd.disabled = onNewest;
    var today = document.getElementById('dayToday');
    if (today) today.classList.toggle('hidden', onNewest);

    /* One line of context, and only when there is something to say: which end
       of the road you are on, or that this day recorded nothing at all. */
    var note = document.getElementById('dayNote');
    if (note) {
      var txt = '';
      if (day && !onNewest) {
        if (day <= oldest) txt = 'First day the counter recorded';
        else if (full && full.days.indexOf(day) === -1) txt = 'No pings recorded';
      }
      note.textContent = txt;
      note.classList.toggle('hidden', !txt);
    }
  }

  /** Step the cursor by `n` days, clamped to the counter's own window. */
  function stepDay(n, full) {
    var ix = full || A.index(pings.report, pingPlatform());
    var newest = ix.last, oldest = ix.first;
    if (!newest) return;
    var day = addDays(state.pingDay || newest, n);
    if (!oldest || day < oldest) day = oldest;
    /* Landing on or past the newest day means you are back on "today", which
       is the empty cursor rather than today's date — see `state.pingDay`. */
    state.pingDay = day >= newest ? '' : day;
    saveUI();
    renderPing();
  }

  function asOfCursor(ix) {
    var day = state.pingDay;
    if (!day || !ix || !ix.last || day >= ix.last) return ix;
    var out = {};
    for (var k in ix) out[k] = ix[k];
    out.days = ix.days.filter(function (d) { return d <= day; });
    out.cohorts = (ix.cohorts || []).filter(function (c) { return c <= day; });
    out.last = out.days.length ? out.days[out.days.length - 1] : ix.first;
    return out;
  }

  /* The filter bar's range, anchored to the pings rather than to the store:
     store reporting lags a day, a ping lands the moment the app opens. */
  function pingRange(ix) {
    var sel = activeRange();
    var to = (ix.last && ix.last > sel.to) ? ix.last : sel.to;
    var from = sel.from;
    if (state.range !== 'custom' && state.range !== 'all') {
      from = addDays(to, -((parseInt(state.range, 10) || 30) - 1));
    }
    if (state.range === 'all' && ix.first) from = ix.first;
    if (ix.first && from < ix.first) from = ix.first;
    return { from: from, to: to };
  }

  /* ------------------------------------------------------------- 1. tiles */

  /* The floor a baseline has to clear before a percentage means anything.
     Two purchases yesterday against three today is not "+50%", it is two and
     three; a percentage off a base that small reads as a trend and is noise.
     Below this the row is DROPPED rather than printed, which is why the
     purchase tile usually carries no comparisons and the active one always
     does — the same rule, applied to numbers of different sizes. */
  var DELTA_MIN_BASE = 5;

  function pctChange(now, before) {
    if (now === null || now === undefined) return null;
    if (before === null || before === undefined || !isFinite(before)) return null;
    if (before < DELTA_MIN_BASE) return null;
    return ((now - before) / before) * 100;
  }

  /**
   * The window immediately before this one, of the same length — or null when
   * the counter did not cover all of it.
   *
   * "Up 12% on the previous 30 days" is only a fact if the previous 30 days
   * were being counted. A range that reaches back past `ix.first` has a
   * previous window the counter was not running for, and comparing against it
   * would report the deploy date as a surge. Same rule the tiles' own
   * `covered` check has always used, lifted out so every card can share it.
   */
  function prevWindow(ix, days) {
    if (!days || !days.length) return null;
    var to = addDays(days[0], -1);
    var from = addDays(to, -(days.length - 1));
    if (!ix.first || from < ix.first) return null;
    return A.range(from, to);
  }

  /**
   * This range's total against the previous range's, as a signed percentage.
   *
   * `valueOf(day)` returns the day's count, or **null** for a day the measure
   * could not be taken on at all — the days before a staggered counter shipped
   * are the live case. A single unknown day in EITHER window returns null for
   * the whole comparison rather than being treated as a zero: a counter that
   * was not running is not a quiet day, and half a window compared against a
   * whole one is not a comparison. This is `hrvKnown`'s rule, one level up.
   */
  function rangeDelta(ix, days, valueOf) {
    var prev = prevWindow(ix, days);
    if (!prev) return null;
    var now = 0, before = 0, i, v;
    for (i = 0; i < days.length; i += 1) {
      v = valueOf(days[i]);
      if (v === null || v === undefined) return null;
      now += v;
    }
    for (i = 0; i < prev.length; i += 1) {
      v = valueOf(prev[i]);
      if (v === null || v === undefined) return null;
      before += v;
    }
    return pctChange(now, before);
  }

  /** The same, as a trailing clause a card note can end with. Empty when there
      is nothing honest to say, so the sentence simply does not gain a tail. */
  function rangeTrendNote(ix, days, valueOf) {
    var pct = rangeDelta(ix, days, valueOf);
    if (pct === null) return '';
    return ' · ' + deltaSpan(pct) + ' vs the previous ' + fmtInt(days.length) +
      ' day' + (days.length === 1 ? '' : 's');
  }

  /**
   * The three comparisons a day's count is worth reading against: yesterday,
   * the same weekday a week back, and the range's own daily average.
   *
   * The weekday one is not a nicety. Openings here swing by a third between a
   * Sunday and a Wednesday, so "down 28% on yesterday" on a Monday morning is
   * usually just Monday; only Monday against Monday separates a real move from
   * the week's own shape.
   *
   * `valueOf(day)` returns the count, or `null` for a day the measure could not
   * be taken on at all — the days before the reading counter shipped are the
   * live case. An unknown baseline drops its row; it never becomes a zero, and
   * it never lands in the average's denominator.
   */
  function dayDeltas(day, days, valueOf) {
    var now = valueOf(day);
    if (now === null || now === undefined) return [];
    var weekAgoDay = addDays(day, -7);
    var sum = 0, seen = 0;
    (days || []).forEach(function (d) {
      var v = valueOf(d);
      if (v === null || v === undefined) return;
      sum += v; seen++;
    });
    return [
      { label: 'vs the day before', pct: pctChange(now, valueOf(addDays(day, -1))) },
      { label: 'vs ' + WD[dow(weekAgoDay)] + ' last week', pct: pctChange(now, valueOf(weekAgoDay)) },
      { label: 'vs the range average', pct: pctChange(now, seen ? sum / seen : null) }
    ];
  }

  function renderPingTiles(ix, r, days) {
    var latest = ix.last;
    var activeToday = A.activeOn(ix, latest);
    var returningToday = A.returningOn(ix, latest);

    var avg = 0, avgRet = 0;
    days.forEach(function (d) { avg += A.activeOn(ix, d); avgRet += A.returningOn(ix, d); });
    avg = days.length ? avg / days.length : 0;
    avgRet = days.length ? avgRet / days.length : 0;

    /* Installs across the whole window, which is the acquisition number the
       date filter is usually being moved to answer.
       This is a SUM, on a view whose governing rule is that daily counts are
       never summed — and it is the one measure the rule does not apply to. An
       open ping counts the same install again on every day it opens the app,
       which is why there is no weekly active number here; a FIRST RUN happens
       once in an install's life, on its own cohort day, so adding them across
       days double-counts nobody. It is the same property that makes cohort
       size exact, and `lifecycleNow` already sums it. */
    var freshRange = A.newOver(ix, days);
    var rangeFresh = A.newPlatformsOver(ix, days);

    // previous window of equal length, only when the counter covered all of it
    var prevTo = addDays(r.from, -1), prevFrom = addDays(prevTo, -(days.length - 1));
    var covered = ix.first && prevFrom >= ix.first;
    var prevAvg = 0, prevAvgRet = 0, prevFreshRange = 0;
    if (covered) {
      var prevDays = A.range(prevFrom, prevTo);
      prevDays.forEach(function (d) { prevAvg += A.activeOn(ix, d); prevAvgRet += A.returningOn(ix, d); });
      prevAvg /= days.length; prevAvgRet /= days.length;
      prevFreshRange = A.newOver(ix, prevDays);
    }
    var dActive = covered && prevAvg ? ((avg - prevAvg) / prevAvg) * 100 : null;
    var dRet = covered && prevAvgRet ? ((avgRet - prevAvgRet) / prevAvgRet) * 100 : null;
    var dFresh = covered ? pctChange(freshRange, prevFreshRange) : null;

    var d1 = A.retentionAt(ix, ix.cohorts, 1);
    var d7 = A.retentionAt(ix, ix.cohorts, 7);
    var d14 = A.retentionAt(ix, ix.cohorts, 14);
    var d30 = A.retentionAt(ix, ix.cohorts, 30);
    // Usage-based, so installs older than the counter are included: their age
    // is exact even though their cohort size was never observed.
    var live = A.lifecycleActive(ix, ix.last);
    var started = A.lifecycleNow(ix, ix.cohorts);

    var subsRange = 0;
    days.forEach(function (d) { subsRange += A.purchasesOn(ix, d); });
    var rangeBuys = A.purchasePlatformsOver(ix, days);
    /* The two subscription events that are NOT purchases, read beside the
       purchase count and never into it — see subscriberNote. */
    var rstRange = 0, lapRange = 0;
    days.forEach(function (d) {
      rstRange += A.eventsOn(ix, 'rst', d);
      lapRange += A.eventsOn(ix, 'lap', d);
    });
    var evRange = { V: 0, S: 0 };
    days.forEach(function (d) { var e = A.saleEvidenceOn(ix, d); evRange.V += e.V; evRange.S += e.S; });
    var conv7 = A.conversion(ix, ix.cohorts, 7);
    var conv30 = A.conversion(ix, ix.cohorts, 30);
    /* Activation on the install day is the onboarding's own number: everything
       later is a recovery, not the wizard working. */
    var act0 = A.activation(ix, ix.cohorts, 0);
    var act7 = A.activation(ix, ix.cohorts, 7);
    /* Opening the app is not using it. This pair is the whole point of the
       reading counter: the day's share, and the range's habit rate. */
    var shareToday = A.measureShare(ix, ix.last);
    /* And the same day's rate cut by who the person was. See measureShareSplit:
       these are TWO RATES over two populations and not a partition of the tile
       above them, which is why they are printed as percentages rather than as
       the counts every other split on this page carries. */
    var shareSplit = A.measureShareSplit(ix, ix.last);
    var measured = A.measureRate(ix, days);
    /* The same rate over the window before this one, so the range tile can say
       which way it moved. Null unless that window was fully counted AND the
       rate is available on both sides — `measureRate` already refuses a window
       whose days predate the counter, so this inherits that refusal. */
    var prevRangeDays = prevWindow(ix, days);
    var measuredPrevRate = prevRangeDays ? A.measureRate(ix, prevRangeDays) : null;
    var measuredPrev = measuredPrevRate && measuredPrevRate.available
      ? measuredPrevRate.pct : null;

    /* Activations across the window, the range twin of the day tile above.
       First readings are once-per-install-ever, so summing them across days
       double-counts nobody — the same property that makes `newOver` legal. */
    var actRange = 0;
    days.forEach(function (d) { actRange += A.activationsOn(ix, d); });
    var rangeActMethods = A.methodsOver(ix, days);

    /* How many installs this slice LEFT OUT because they named no store. Zero
       when the filter is off, since Combined counts everything. It rides on the
       headline tile rather than only in the platform card lower down: the
       number a reader questions is the one they are looking at, and "1" beside
       a combined "30" needs its own explanation just as much as the old
       double-counted "23" did. */
    var unattrToday = A.unattributedOn(ix, ix.last);

    /* The newest day's installs, as their own tile rather than only as the
       "first run" half of the active tile's split. It is the number every
       other number on this page is downstream of, and the one question the
       split could not answer was which store they came from — `newPlatformsOn`
       is that answer, and it is the unfiltered one, like every split here. */
    var freshToday = A.newPlatformsOn(ix, ix.last);

    /* The store split of everyone active that day, for the active tile's second
       pair of swatches. Unfiltered like every split on this page — with a
       platform filter on, the tile's own number is the slice and this says what
       the whole day was. */
    var activeStores = A.platformsOn(ix, ix.last);

    /* ALL-TIME HIGHS, opt-in per tile.
     *
     * Every rule about what "ever" may mean is in `A.dayRecord`; this table is
     * only which day series may carry the claim and what makes a day of it
     * comparable. Opt-in rather than automatic, because a record is a
     * CONGRATULATION and most numbers here are not the kind of thing to be
     * congratulated on: "Active past the trial" hitting a high is a pile of
     * people who did not convert, and a record iOS share is not good news, it
     * is Android news. Both would wear the badge under any rule that simply
     * looked for a maximum.
     *
     * Only the TODAY tiles are eligible, and that is the same restraint: their
     * value is one day's number, which is the only thing "the best we have ever
     * had" can be checked against without inventing a comparison. A range tile
     * is a window aggregate — a record there would mean the best thirty-day
     * window ever, which is a different claim needing a rolling sweep — and the
     * lifetime tiles are pooled over cohorts and are not a day series at all.
     *
     * Two shapes of `comparable`. A counter's pre-ship days are excluded, or a
     * history of false zeros would hand the badge to an ordinary day; and a
     * RATE additionally needs a denominator worth dividing by, at the same
     * `SMALL_COHORT` bar the rest of this module refuses to divide below —
     * 100% measured on a day when one person opened the app is not a record,
     * it is a small number. */
    var bigEnough = function (known) {
      return function (i, d) { return known(i, d) && A.activeOn(i, d) >= A.SMALL_COHORT; };
    };
    var recordOf = function (read, comparable) {
      return A.dayRecord(ix, ix.last, read, { comparable: comparable });
    };
    var recActive = recordOf(A.activeOn);
    var recFresh = recordOf(A.newOn);
    var recBuys = recordOf(A.purchasesOn);
    var recAct = recordOf(A.activationsOn, A.actKnown);
    var recRead = recordOf(A.readingsOn, A.hrvKnown);
    var recShare = recordOf(A.measureShare, bigEnough(A.hrvKnown));

    /* THREE HOSTS, THREE SCOPES, and the split is the point. These tiles used
       to be one wrapping row in which "Active on Aug 28", "Returning / day"
       (a range average) and "D7 retention" (every cohort that ever installed)
       sat side by side, told apart only by whether the label happened to end
       in a date. Each block now sits under the heading that says what its
       numbers are about. Nothing here is recomputed — the tiles are the same
       tiles, dealt into the pile they always belonged to. */
    document.getElementById('pgTilesToday').innerHTML = [
      tile({
        label: 'Active on ' + labelDay(ix.last), color: PC.active, value: fmtInt(activeToday),
        /* The range average used to ride here, which is exactly the confusion
           the three groups exist to end: it is a claim about thirty days,
           printed under a number about one. It has its own tile under
           "This range" now. */
        meta: 'installs that opened the app that day' +
          (unattrToday ? ' · ' + fmtInt(unattrToday) + ' more named no store and are not in this slice' : ''),
        deltas: dayDeltas(ix.last, days, function (d) { return A.activeOn(ix, d); }),
        /* TWO partitions of the same day, on one row: who they were
           (returning / first run) and which store they came from. Both add up
           to the tile's own number, which is why the store half goes through
           `storeSplit` — it carries the "no store" band when there is one, and
           without it the second pair would silently fail to sum on any day
           that still has pre-marker installs in it. */
        split: [{ name: 'returning', color: PC.back, value: fmtInt(returningToday) },
                { name: 'first run', color: PC.fresh, value: fmtInt(A.newOn(ix, ix.last)) }]
          .concat(storeSplit(activeStores)),
        record: recActive
      }),
      tile({
        label: 'Installs on ' + labelDay(ix.last), color: PC.fresh,
        value: fmtInt(A.newOn(ix, ix.last)),
        meta: 'first-run pings on the newest day' + storeSplitNote(ix, freshToday),
        deltas: dayDeltas(ix.last, days, function (d) { return A.newOn(ix, d); }),
        split: storeSplit(freshToday),
        record: recFresh
      }),
      tile({
        label: 'Subscriptions reported on ' + labelDay(ix.last), color: PC.subs, value: fmtInt(A.purchasesOn(ix, ix.last)),
        meta: 'subscribe pings on the newest day, unverified' + storeSplitNote(ix, A.subPlatformsOn(ix, ix.last)) +
          subscriberNote(ix, [ix.last], A.eventsOn(ix, 'rst', ix.last), A.eventsOn(ix, 'lap', ix.last)),
        deltas: dayDeltas(ix.last, days, function (d) { return A.purchasesOn(ix, d); }),
        split: storeSplit(A.subPlatformsOn(ix, ix.last)),
        splitB: evidenceSplit(A.purchasesOn(ix, ix.last), A.saleEvidenceOn(ix, ix.last)),
        record: recBuys
      }),
      tile({
        label: 'First readings on ' + labelDay(ix.last), color: PC.activation,
        value: fmtInt(A.activationsOn(ix, ix.last)),
        meta: 'installs that activated that day' + methodSplitNote(A.methodsOn(ix, ix.last)),
        deltas: dayDeltas(ix.last, days, function (d) { return A.activationsOn(ix, d); }),
        split: methodSplit(A.methodsOn(ix, ix.last)),
        record: recAct
      }),
      /* The reading counter's own headline, beside the active one it is read
         against. Both are one-per-install-per-day, so the share underneath is a
         share of the people who were there — see measureShare. */
      tile({
        label: 'Measured on ' + labelDay(ix.last), color: PC.reading,
        value: A.hrvKnown(ix, ix.last) ? fmtInt(A.readingsOn(ix, ix.last)) : '–',
        meta: A.hrvKnown(ix, ix.last)
          ? 'installs that saved a reading' + storeSplitNote(ix, A.hrvPlatformsOn(ix, ix.last)) +
            methodSplitNote(A.hrvMethodsOn(ix, ix.last))
          : 'the reading counter was not running yet',
        /* A day before the counter shipped is not a day nobody measured, so it
           returns null and drops out of every comparison rather than dragging
           an average down — the `hrvKnown` rule, in the deltas. */
        deltas: dayDeltas(ix.last, days, function (d) {
          return A.hrvKnown(ix, d) ? A.readingsOn(ix, d) : null;
        }),
        split: A.hrvKnown(ix, ix.last) ? storeSplit(A.hrvPlatformsOn(ix, ix.last)) : null,
        /* And WITH WHAT, on its own line under the store split. The daily
           counter is capped at one per install, so this names the sensor of
           each install's FIRST reading that day and not everything it used —
           `hrvMethodKnown` keeps the line off a day whose builds predated the
           letter, where every reading would otherwise read as "no sensor". */
        splitB: A.hrvMethodKnown(ix, ix.last) ? methodSplit(A.hrvMethodsOn(ix, ix.last)) : null,
        record: recRead
      }),
      tile({
        label: 'Measured of active', color: PC.reading, smallValue: true,
        value: shareToday === null ? '–' : fmtPct(shareToday),
        meta: (shareToday === null
          ? 'no reading counter on ' + labelDay(ix.last)
          : fmtInt(A.readingsOn(ix, ix.last)) + ' of ' + fmtInt(activeToday) +
            ' who opened the app that day also measured') + measureSplitNote(shareSplit),
        /* The one split on this page that is not a partition, said in the only
           way that cannot be misread as one: both parts are PERCENTAGES, of two
           different denominators, and the counts behind them are spelled out in
           the meta above rather than sitting here looking addable. It is the
           question the pooled rate cannot answer — a day heavy with installs
           and a day heavy with regulars reach the same number for opposite
           reasons — and the gap between the two IS whether the wizard's first
           reading is landing. */
        split: measureSplit(shareSplit),
        /* The one RATE that may hold a record, and the only one whose
           comparable-day test has a second half: a day whose active count is
           below `SMALL_COHORT` is left out of the history AND cannot claim the
           badge, because the highest share this app has ever seen would
           otherwise be the day two people opened it and one of them measured. */
        record: recShare, recordFmt: fmtPct
      }),
      /* Both lifecycle counts are of installs active on the SAME newest day,
         split by where they are in their own life — a today number wearing an
         age label, which is why they sit here and not under All installs. */
      /* Both carry the same three comparisons every other today tile does.
         They are a day's count like the rest, so there was never a reason for
         them to be the two numbers on the row a reader cannot tell a strong day
         from a normal one on — and the split between the two is exactly where a
         move is worth seeing: in-trial rising while past-trial holds is
         acquisition, the other way round is the free tier filling up. The age
         bucket is recomputed per day rather than read off `live`, because an
         install's side of the boundary moves with the day being asked about. */
      tile({
        label: 'Active in trial', color: PC.trial, value: fmtInt(live.inTrial),
        meta: 'day 0–14 · ' + fmtInt(started.inTrial) + ' started a trial in that window',
        deltas: dayDeltas(ix.last, days, function (d) { return A.lifecycleActive(ix, d).inTrial; })
      }),
      tile({
        label: 'Active past the trial', color: PC.postTrial, value: fmtInt(live.postTrial),
        meta: 'day 15+: free tier, Pro features locked',
        deltas: dayDeltas(ix.last, days, function (d) { return A.lifecycleActive(ix, d).postTrial; })
      }),
      platformTile(ix)
    ].join('');

    /* Everything scoped to the date range, each one read against the range
       before it wherever that comparison is honest — see `rangeDelta`. */
    document.getElementById('pgTilesRange').innerHTML = [
      tile({
        label: 'Returning / day', color: PC.back, value: fmtInt(Math.round(avgRet)), delta: dRet,
        meta: 'the number that says the product is holding people'
      }),
      tile({
        label: 'Installs in range', color: PC.fresh, value: fmtInt(freshRange),
        delta: dFresh,
        meta: fmtInt(days.length) + ' day' + (days.length === 1 ? '' : 's') +
          ' of first runs' + storeSplitNote(ix, rangeFresh),
        split: storeSplit(rangeFresh)
      }),
      tile({
        label: 'Subscriptions reported in range', color: PC.subs, value: fmtInt(subsRange),
        delta: rangeDelta(ix, days, function (d) { return A.purchasesOn(ix, d); }),
        meta: 'reported by the app, unverified: the sales ledger is the source of truth for revenue. ' +
          'Restores are counted apart from the plan-letter release on; older builds may include them' +
          storeSplitNote(ix, rangeBuys) + subscriberNote(ix, days, rstRange, lapRange),
        split: storeSplit(rangeBuys),
        splitB: evidenceSplit(subsRange, evRange)
      }),
      tile({
        label: 'Active / day', color: PC.active, value: fmtInt(Math.round(avg)), delta: dActive,
        meta: 'installs opening the app on an average day of this range'
      }),
      tile({
        label: 'First readings in range', color: PC.activation, value: fmtInt(actRange),
        delta: rangeDelta(ix, days, function (d) { return A.activationsOn(ix, d); }),
        meta: 'installs that activated' + methodSplitNote(rangeActMethods),
        split: methodSplit(rangeActMethods)
      }),
      tile({
        /* A RATE, so its move is in POINTS. It is also the one tile here whose
           counter has a start date inside living memory, so the comparison
           drops out entirely rather than reporting the deploy as a surge —
           `rangeDelta` returns null the moment either window holds a day the
           counter was not running for. */
        label: 'Measured per active day', color: PC.reading, smallValue: true,
        value: measured.available ? fmtPct(measured.pct) : '–',
        deltaPts: measuredPrev === null || !measured.available
          ? null : measured.pct - measuredPrev,
        meta: measured.available
          ? fmtInt(measured.readings) + ' readings over ' + fmtInt(measured.active) +
            ' install-days on the app across ' + measured.days + ' day' + (measured.days === 1 ? '' : 's') +
            (measured.blind ? ' · ' + measured.blind + ' day' + (measured.blind === 1 ? '' : 's') +
              ' predate the counter and are left out' : '')
          : 'the reading counter has no days in this range'
      })
    ].join('');

    /* By install AGE, pooled over every cohort old enough to have reached the
       day being asked about. None of these move when the date range does, and
       none of them has a "previous range" to be read against — a retention
       curve is a claim about cohorts, not about a fortnight. */
    document.getElementById('pgTilesLife').innerHTML = [
      tile({ label: 'D1 retention', color: PC.fresh, smallValue: true, value: fmtRate(d1), meta: rateMeta(d1) }),
      tile({ label: 'D7 retention', color: PC.trial, smallValue: true, value: fmtRate(d7),
             meta: 'last day of the trial · ' + rateMeta(d7) }),
      tile({ label: 'D14 retention', color: PC.postTrial, smallValue: true, value: fmtRate(d14),
             meta: 'last day of full history · ' + rateMeta(d14) }),
      tile({ label: 'D30 retention', color: PC.wall, smallValue: true, value: fmtRate(d30), meta: rateMeta(d30) }),
      tile({
        label: 'Activated on day 0', color: PC.activation, smallValue: true, value: fmtRate(act0),
        meta: 'first reading on the install day · ' + rateMeta(act0)
      }),
      tile({
        label: 'Activated by D7', color: PC.activation, smallValue: true, value: fmtRate(act7),
        meta: rateMeta(act7)
      }),
      tile({
        label: 'Conversion by D7', color: PC.subs, smallValue: true, value: fmtRate(conv7),
        meta: rateMeta(conv7)
      }),
      tile({
        label: 'Conversion by D30', color: PC.subs, smallValue: true, value: fmtRate(conv30),
        meta: rateMeta(conv30)
      })
    ].join('');

    renderFilterNote(ix, days);
  }

  /**
   * What a strict slice left out.
   *
   * Picking iOS shows the pings that said iOS and nothing else, so the number
   * on the tile is true — and, right now, small. What it cannot do is leave the
   * rest unmentioned: with most of the population still on builds that predate
   * the platform marker, a slice showing 1 beside a combined 30 raises exactly
   * as much doubt as the old pooled 23 did, for the opposite reason.
   *
   * So the note states the decomposition in this view's own numbers, names the
   * total it adds up to, and gives the share of the range that cannot be
   * assigned — which is what says how much a per-store comparison is worth at
   * all today. It renders only with a filter on and unattributed pings present,
   * because that is the only case where anything was left out.
   */
  function renderFilterNote(ix, days) {
    var host = document.getElementById('pgFilterNote');
    if (!host) return;

    var unattr = A.unattributedOn(ix, ix.last);
    if (ix.platform === 'all' || !unattr) { host.innerHTML = ''; return; }

    var shown = A.activeOn(ix, ix.last);
    var split = A.platformsOn(ix, ix.last);      // always unfiltered
    var total = (split.I || 0) + (split.A || 0) + (split.U || 0);
    var other = ix.platform === 'ios' ? (split.A || 0) : (split.I || 0);
    var otherName = ix.platform === 'ios' ? 'Android' : 'iOS';
    var here = ix.platform === 'ios' ? 'iOS' : 'Android';

    /* Over the range too, since every chart below this is range-scoped and the
       newest day alone can be unrepresentative. */
    var rangeUnattr = 0, rangeShown = 0;
    (days || []).forEach(function (d) {
      rangeUnattr += A.unattributedOn(ix, d);
      rangeShown += A.activeOn(ix, d);
    });
    var pool = rangeShown + rangeUnattr;
    var share = pool ? (rangeUnattr / pool) * 100 : 0;

    host.innerHTML =
      '<div class="card warn-note" style="margin-bottom:16px">' +
      '<p><b>' + esc(here) + ' only — ' + fmtInt(unattr) + ' installs are not in this slice.</b> ' +
        'Of the ' + fmtInt(total) + ' active on ' + esc(labelDay(ix.last)) + ', ' +
        fmtInt(shown) + ' named ' + esc(here) + ', ' + fmtInt(other) + ' named ' + esc(otherName) + ', and <b>' +
        fmtInt(unattr) + '</b> named no store at all. The three add up to the combined total; this slice is the ' +
        'first of them.</p>' +
      '<p class="hint" style="margin:8px 0 0">A ping carries no store when it comes from a build that shipped ' +
        'before the platform marker existed, so it is an install whose store was never recorded rather than an ' +
        'install on a third platform. Those are only ever counted under <b>Combined</b> — putting them in both ' +
        'stores instead, which this view used to do, made iOS and Android sum to more than the total and hid the ' +
        'two real numbers behind the same shared pool. ' +
        (share >= 50
          ? '<b>' + fmtPct(share) + ' of this range names no store</b>, so a per-store comparison is barely worth ' +
            'making until those installs update: most of the population is in neither slice, and a quiet store ' +
            'here means "not measured yet" rather than "nobody there".'
          : fmtPct(share) + ' of this range names no store.') +
      '</p></div>';
  }

  /* Which store the day's pings came from.
   *
   * Deliberately unfiltered even when the filter bar is on one platform: this
   * tile is what the rest of the view is a slice OF. `unknown` is the honest
   * bucket for builds that shipped before the ping carried a platform marker,
   * so it is shown when it is non-zero rather than folded into either store.
   *
   * The iOS share is of the KNOWN pings only, which is why the meta line has to
   * say so the moment there are unknown ones: "62% iOS" computed over a day
   * that is half pre-marker is a claim about a fraction of the day, and reads
   * as a claim about all of it. With a platform filter in force those same
   * pings are also counted INTO the filtered view (see rowsToMap), so the line
   * says that too — otherwise the tile and the numbers beside it disagree with
   * no visible reason. */
  /* The two halves every store split needs, so an open tile and a purchase tile
     cannot disagree about what "no store" means. `split` is a raw `{I,A,U}` map
     and is always the UNFILTERED one — see platformsOn / subPlatformsOn. */
  function storeSplit(split) {
    var parts = [
      { name: 'iOS', color: ENTITY.ios, value: fmtInt(split.I || 0) },
      { name: 'Android', color: ENTITY.android, value: fmtInt(split.A || 0) }
    ];
    if (split.U) parts.push({ name: 'no store', color: COLOR.muted, value: fmtInt(split.U) });
    return parts;
  }
  /* Capture-method colours. Fixed, never assigned by rank — the same three
     sensors appear on a tile, in a chart and in a table on this page. */
  var METHOD_COLOR = { W: COLOR.s1, G: COLOR.s7, B: COLOR.s3, F: COLOR.s4, '?': COLOR.muted };

  /** A method split as tile parts, in the order the app offers the sensors. */
  function methodSplit(split) {
    return A.METHOD_ORDER.filter(function (k) { return split[k]; }).map(function (k) {
      return { name: A.methodName(k), color: METHOD_COLOR[k], value: fmtInt(split[k]) };
    });
  }
  /* Readings whose sensor letter we could not read: a build sending a letter
     this dashboard does not know, or — on the daily counter — a build that
     predates the letter entirely. Disclosed rather than silently pooled into
     one of the named sensors. */
  function methodSplitNote(split) {
    return split['?'] ? ' · ' + fmtInt(split['?']) + ' named no sensor' : '';
  }

  /**
   * The measuring rate cut by first run vs returning, as tile parts.
   *
   * Deliberately unlike every other split helper here: those hand back COUNTS
   * that sum to the number above them, and these are two independent rates. So
   * each part is a percentage, and each is NAMED with its denominator — "of
   * first runs", not "first run" — because a swatch, a word and a number in
   * this position is otherwise read as a share of the tile.
   *
   * A side with no population that day (no installs at all, or nobody coming
   * back) is dropped rather than drawn as 0%: there was nobody to measure, and
   * a rate over nobody is not a low rate.
   */
  function measureSplit(s) {
    if (!s || !s.available) return null;
    var parts = [];
    if (s.fresh.of) parts.push({ name: 'of first runs', color: PC.fresh, value: fmtPct(s.fresh.pct) });
    if (s.returning.of) parts.push({ name: 'of returning', color: PC.back, value: fmtPct(s.returning.pct) });
    return parts;
  }
  /** The counts behind those two rates, so the split above can stay percentages
   *  without hiding how few people either of them is a rate over. */
  function measureSplitNote(s) {
    if (!s || !s.available) return '';
    var say = function (part, name) {
      return part.of ? fmtInt(part.did) + ' of ' + fmtInt(part.of) + ' ' + name : '';
    };
    var bits = [say(s.fresh, 'first runs'), say(s.returning, 'returning')]
      .filter(function (x) { return x; });
    return bits.length ? ' · ' + bits.join(', ') : '';
  }

  /* Appended to a tile's meta only when there is something to disclose: pings
     that named no store are in NEITHER half of the split, and with a filter on
     they are also counted into the filtered number the split sits under. */
  /* " · 2 restored onto a new install · 1 lapsed", beside a subscription
     count and never inside it. `rst` and `lap` shipped with the plan letter, so
     a window the counters had not reached yet says nothing rather than "0
     restored" — before that release a restore was counted AS a subscribe. */
  function subscriberNote(ix, days, rst, lap) {
    var known = (days || []).some(function (d) { return A.kindKnown(ix, 'rst', d) || A.kindKnown(ix, 'lap', d); });
    if (!known && !rst && !lap) return '';
    return ' · ' + fmtInt(rst) + ' restored onto a new install · ' + fmtInt(lap) + ' lapsed (neither counted here)';
  }

  /* How the range's sales were known, as the tile's second row, under the
     store split. ALWAYS drawn: it used to be a clause in the fine print that
     hid itself until a build sending the evidence token had reported a sale,
     which made the split impossible to find while it was empty — and an empty
     split is itself the answer ("every sale here came from a build too old to
     say"). Verified is a buy tap the store confirmed within the hour; store
     only is the store's word with no tap; older build is the rest. Drawn on
     both the newest-day tile and the range tile, worded as what happened
     ("within 1h of tap" / "no tap") rather than as a verdict. */
  function evidenceSplit(total, ev) {
    var rest = Math.max(0, total - ev.V - ev.S);
    return [
      { name: 'Within 1h of tap', color: COLOR.s3, value: fmtInt(ev.V) },
      { name: 'No tap', color: COLOR.gold, value: fmtInt(ev.S) },
      { name: 'Older build', color: COLOR.muted, value: fmtInt(rest) }
    ];
  }

  function storeSplitNote(ix, split) {
    if (!split.U) return '';
    return ' · ' + fmtInt(split.U) +
      (ix.platform === 'all' ? ' pre-marker, store unknown' : ' pre-marker, counted into every platform view');
  }

  function platformTile(ix) {
    var split = A.platformsOn(ix, ix.last);
    var ios = split.I || 0, android = split.A || 0, unknown = split.U || 0;
    var known = ios + android;
    var parts = storeSplit(split);

    var meta = 'of everything that pinged that day';
    if (unknown) {
      meta = 'of the ' + fmtInt(known) + ' that named a store · ' + fmtInt(unknown) +
        (ix.platform === 'all'
          ? ' pre-marker, store unknown'
          : ' pre-marker, in neither store\'s slice');
    }
    return tile({
      label: 'Platform on ' + labelDay(ix.last), color: ENTITY.ios,
      value: known ? Math.round((ios / known) * 100) + '% iOS' : '--',
      smallValue: true,
      meta: meta,
      split: parts
    });
  }

  /* ---------------------------------------------------------- 2. timeline */

  function renderTimeline(ix, days, marks) {
    var x = days.map(function (d) { return bucketLabel(d, 'day'); });
    var mode = pingUI.tlMode;
    var series = [];
    var fresh = [], back = [], dls = [], pv = [], subs = [];
    days.forEach(function (d) {
      fresh.push(A.newOn(ix, d));
      back.push(A.returningOn(ix, d));
      dls.push(dayRec('all', d).downloads);
      pv.push(dayRec('all', d).pageViews);
      subs.push(A.purchasesOn(ix, d));
    });

    if (mode !== 'acquisition') {
      series.push({ key: 'back', name: 'Returning', color: PC.back, type: 'bar', values: back });
      series.push({ key: 'fresh', name: 'First run', color: PC.fresh, type: 'bar', values: fresh });
    }
    if (mode !== 'usage') {
      series.push({ key: 'dl', name: 'Store downloads', color: PC.downloads, type: 'line', dashed: true, values: dls });
      if (mode === 'acquisition') {
        series.push({ key: 'pv', name: 'Product page views', color: PC.pageViews, type: 'line', dashed: true, values: pv });
      }
    }
    /* Purchases are two or three a day against hundreds of actives, so on this
       axis they are a flat line on the floor. They get their own section; here
       they ride the tooltip instead of pretending to be a series. */

    drawChart('pgTimeline', {
      x: x, series: series, stacked: mode !== 'acquisition', height: 330, format: fmtInt, xLabel: 'Day',
      marks: marks, onMarkClick: markClickFor(),
      tooltipNote: function (i) {
        var d = days[i];
        var bits = [];
        if (A.activeOn(ix, d)) bits.push(fmtInt(A.activeOn(ix, d)) + ' active installs');
        if (subs[i]) bits.push(fmtInt(subs[i]) + ' purchase' + (subs[i] === 1 ? '' : 's'));
        // Store reporting lags a day, so the newest columns are genuinely
        // incomplete on the acquisition side rather than a drop.
        if (d > asOf()) bits.push('store reporting has not landed yet');
        return bits.join(' · ') || 'no pings';
      }
    });
  }

  /* ------------------------------------------------------------- 3. curve */

  /**
   * Where to cut a recent-vs-earlier comparison.
   *
   * The MEDIAN cohort was the obvious choice and it expires. It answers "is it
   * better than it was" only until the change being asked about has aged past
   * the midpoint — after that the same installs sit on both sides, the two
   * lines converge, and the card renders a finding of "no difference" that is
   * really a question nobody is asking any more.
   *
   * The most recent RELEASE that still leaves cohorts on both sides does not
   * move, so the comparison it draws in November is the comparison it drew the
   * week it shipped, and the card names the version so what is being compared
   * is never in doubt. The median stays as the fallback for a range with no
   * release in it, which is the only case where an arbitrary cut beats none.
   */
  var SPLIT_MIN_COHORTS = 2;
  /* Half-width (percentage points) past which a weekly point's interval is
     wider than the thing it would measure, and the note says so rather than
     printing a noise threshold nobody can use. */
  var NOISE_UNUSABLE = 15;
  function splitFor(ix) {
    var rels = releaseEvents().slice().sort(function (a, b) { return a.date.localeCompare(b.date); });
    for (var i = rels.length - 1; i >= 0; i--) {
      var s = A.splitCohortsAt(ix.cohorts, rels[i].date);
      if (s.earlier.length >= SPLIT_MIN_COHORTS && s.recent.length >= SPLIT_MIN_COHORTS) {
        return { earlier: s.earlier, recent: s.recent, at: rels[i].date, label: rels[i].title };
      }
    }
    var half = Math.ceil(ix.cohorts.length / 2);
    return {
      earlier: ix.cohorts.slice(0, half), recent: ix.cohorts.slice(half),
      at: ix.cohorts[half] || null, label: null
    };
  }

  function renderCurve(ix) {
    var B = A.BOUNDARIES;
    var maxN = 60;
    var series = [];
    var len = 0;

    function toValues(curve) { return curve.map(function (p) { return p.pct; }); }

    if (pingUI.curveMode === 'split' && ix.cohorts.length >= 4) {
      // Cut at the newest release rather than the median, so the comparison
      // stays the same comparison as the cohorts age past it — see splitFor.
      var sp = splitFor(ix);
      var cE = A.curve(ix, sp.earlier, maxN), cR = A.curve(ix, sp.recent, maxN);
      len = Math.max(cE.length, cR.length);
      var beforeName = sp.label ? 'Before ' + sp.label : 'Earlier cohorts';
      var afterName = sp.label ? sp.label + ' onward' : 'Recent cohorts';
      series.push({ key: 'earlier', name: beforeName, color: COLOR.muted, type: 'line', dashed: true, values: toValues(cE) });
      series.push({ key: 'recent', name: afterName, color: PC.fresh, type: 'line', values: toValues(cR) });
    } else {
      var c = A.curve(ix, ix.cohorts, maxN);
      len = c.length;
      series.push({ key: 'all', name: 'All mature cohorts', color: PC.fresh, type: 'area', values: toValues(c) });
    }

    var x = [];
    for (var i = 0; i < len; i++) x.push({ label: 'D' + i, full: 'Day ' + i });

    drawChart('pgCurve', {
      x: x, series: series, height: 300, format: fmtPct, xLabel: 'Days since install',
      emptyText: 'No cohort has reached its second day yet.',
      guides: [
        { index: B.trialLastDay, label: 'trial ends', color: PC.trial }
      ],
      tooltipNote: function (i) {
        var p = A.retentionAt(ix, ix.cohorts, i);
        var note = p.available ? 'over ' + p.cohorts + ' cohort' + (p.cohorts === 1 ? '' : 's') +
          ' · ' + fmtInt(p.kept) + ' of ' + fmtInt(p.of) : 'not yet available';
        if (i === B.firstPostTrial) note += ' · first day outside the trial';
        return note;
      }
    });
  }

  /* -------------------------------------------- 3c. attendance vs survival
   *
   * Two questions the retention curve above cannot tell apart, drawn so the
   * difference between them is the thing you see first.
   *
   * ATTENDANCE (what that curve reports): opened on exactly day N. It falls
   * when people leave AND when people simply skip a day, and it rises again
   * when a skipper comes back — which is where the curve's "smile" comes from
   * and why one cohort's row reads 0, 2, 0, 0, 2.
   *
   * SURVIVAL (this one): opened at least once in the week from day N, taken as
   * the cohort's busiest single day in that week. A FLOOR — anyone who only
   * opened on a day that was not the busiest is missed, and nobody is invented.
   *
   * The gap is the reason to draw both. It is not error; it is the share of
   * still-present installs who did not open on the day the other chart asked
   * about, and on this product it is most of the difference between a D3 that
   * reads 12% and a userbase that is actually there.
   */
  function renderPresence(ix) {
    var B = A.BOUNDARIES;
    var W = A.PRESENCE_WINDOW;
    var maxN = 45;
    var series = [], len = 0, split = false;

    if (pingUI.presenceMode === 'split' && ix.cohorts.length >= 4) {
      // The same cut the retention curve uses, so the two cards compare
      // identical groups of installs and cannot disagree about who is recent.
      split = true;
      var sp = splitFor(ix);
      var pE = A.presenceCurve(ix, sp.earlier, maxN);
      var pR = A.presenceCurve(ix, sp.recent, maxN);
      len = Math.max(pE.length, pR.length);
      series.push({ key: 'e', name: (sp.label ? 'Before ' + sp.label : 'Earlier') + ' · alive',
        color: COLOR.muted, type: 'line', dashed: true,
        values: pE.map(function (p) { return p.alivePct; }) });
      series.push({ key: 'r', name: (sp.label ? sp.label + ' onward' : 'Recent') + ' · alive',
        color: PC.fresh, type: 'line',
        values: pR.map(function (p) { return p.alivePct; }) });
    } else {
      var pres = A.presenceCurve(ix, ix.cohorts, maxN);
      len = pres.length;
      /* Attendance is drawn over the SAME ages the window curve covers, not its
         own longer reach — two lines that stop in different places read as one
         of them falling off, and the comparison is the whole point of the card. */
      series.push({ key: 'alive', name: 'Still alive (opened that week)', color: PC.fresh, type: 'area',
        values: pres.map(function (p) { return p.alivePct; }) });
      /* Day N read off the SAME sweep, not from `retentionAt` — that one counts
         cohorts merely old enough for day N, this one needs the whole window, so
         the two have different denominators and the dashed line could plot
         ABOVE the solid one. `dayOnePct` cannot: the window's max includes its
         own first day. */
      series.push({ key: 'day', name: 'Opened on exactly that day', color: COLOR.muted, type: 'line', dashed: true,
        values: pres.map(function (p) { return p.dayOnePct; }) });
    }

    var x = [];
    for (var i = 0; i < len; i++) x.push({ label: 'D' + i, full: 'Day ' + i });

    drawChart('pgPresence', {
      x: x, series: series, height: 300, format: fmtPct, xLabel: 'Days since install',
      emptyText: 'No cohort has lived through a whole ' + W + '-day window yet.',
      guides: [{ index: B.trialLastDay, label: 'trial ends', color: PC.trial }],
      tooltipNote: function (i) {
        var p = A.presenceAt(ix, ix.cohorts, i);
        if (!p.available) return 'no cohort has a whole week at that age yet';
        var bits = [fmtInt(p.alive) + ' of ' + fmtInt(p.of) + ' still here',
                    'over ' + p.cohorts + ' cohort' + (p.cohorts === 1 ? '' : 's')];
        if (p.intensity != null) bits.push('each opening ~' + (p.intensity * W).toFixed(1) + ' of ' + W + ' days');
        if (p.immature) bits.push(p.immature + ' too young for the whole window');
        return bits.join(' · ');
      }
    });

    /* The sentence the card exists to make sayable: how much of the drop in the
       dashed line is people leaving, and how much is people skipping a day. */
    var host = document.getElementById('pgPresenceNote');
    var at3 = A.presenceAt(ix, ix.cohorts, 3);
    if (!at3.available || at3.dayOnePct === null) {
      host.innerHTML = '<p class="note" style="margin-top:10px">Not enough aged cohorts yet to compare the two. ' +
        'Each point needs a cohort that has lived a full ' + W + ' days past it.</p>';
    } else {
      host.innerHTML = '<p class="note" style="margin-top:10px">At <b>D3</b>, ' +
        fmtPct(at3.dayOnePct) + ' opened the app that exact day — but <b>' + fmtPct(at3.alivePct) +
        '</b> opened at least once that week' +
        (at3.alivePct && at3.dayOnePct ? ' (' + (at3.alivePct / at3.dayOnePct).toFixed(1) + '× as many)' : '') +
        '. The difference is not churn, it is a day off.</p>' +
        '<p class="hint" style="margin:8px 0 0">The alive line is a <b>floor</b>: it counts each cohort\'s busiest ' +
        'single day in the window, so anyone who opened only on a quieter day is missed. True survival sits ' +
        'somewhere at or above it, never below.</p>';
    }

    /* ---- the decomposition. A release that RETAINS more people moves the
       alive line above; one that makes the same people open MORE OFTEN moves
       this. Both are wins and they are different wins, and the day-N curve
       reports either as the other — which is the trap this whole card is for. */
    var bands = [[1, 'D1-D7'], [8, 'D8-D14'], [15, 'D15-D21'], [22, 'D22-D28']];
    var rows = bands.map(function (b) {
      var p = A.presenceAt(ix, ix.cohorts, b[0]);
      if (!p.available || p.intensity == null) {
        return '<div><span>' + b[1] + '</span><b>–</b><span class="note">not enough aged cohorts</span></div>';
      }
      return '<div><span>' + b[1] + '</span><b>' + (p.intensity * W).toFixed(1) + ' / ' + W + ' days</b>' +
        '<span class="note">' + fmtInt(p.alive) + ' still here, ' + fmtInt(p.dayCount) + ' opens between them</span></div>';
    }).join('');
    document.getElementById('pgIntensity').innerHTML =
      '<p class="hint" style="margin:14px 0 6px"><b>How often an install that is still here actually opens.</b> ' +
      'This is the other half: a change that makes the same people open more often moves this row, and a change ' +
      'that keeps more people moves the chart above. The day-N curve adds them together and calls the total ' +
      'retention.</p><div class="mini-rows">' + rows + '</div>';
  }

  /* ------------------------------------------------- 3d. is it improving?
   *
   * The one shape on this page that answers the question over TIME, and the
   * reason it has to exist separately from everything above it:
   *
   * A POOLED curve averages every mature cohort, so history drowns the present.
   * A genuine 12% -> 20% at D3 across 250 recent installs reads 15% against 400
   * older ones — and reads WORSE the more installs accumulate, because the
   * denominator it is diluted by only grows.
   *
   * A RECENT-VS-EARLIER split answers it until the change is old enough to sit
   * on both sides of the split, at which point the two lines converge and the
   * card goes on rendering a finding of "no difference" that is really a
   * question that expired.
   *
   * One age, every weekly cohort, in birth order: a point that never moves and
   * never pools, with the releases drawn over it.
   */
  function renderTrend(ix) {
    var n = parseInt(pingUI.trendAge, 10);
    if (!(n >= 0)) n = 3;
    var weeks = A.presenceByWeek(ix, ix.cohorts, n);

    /* Weeks stay on the axis even when they cannot answer yet — a null is a gap
       in the line, and dropping the column instead would quietly redraw the time
       axis so that two points a month apart sat next to each other. */
    var x = weeks.map(function (w) {
      return { label: labelDay(w.key), full: 'Week of ' + labelFull(w.key) };
    });

    /* Releases that land inside the plotted weeks, collapsed per week: two
       versions cut three days apart are one rule, or the labels overprint and
       neither is readable. */
    var byWeek = {};
    releaseEvents().forEach(function (r) {
      var k = A.weekStart(r.date);
      (byWeek[k] = byWeek[k] || []).push(r.title);
    });
    var guides = [];
    weeks.forEach(function (w, i) {
      if (!byWeek[w.key]) return;
      var names = byWeek[w.key];
      guides.push({
        index: i, color: A.eventColor ? A.eventColor({ category: 'RELEASE' }) : PC.trial,
        label: names.length > 2 ? names[0] + ' +' + (names.length - 1) : names.join(' · ')
      });
    });

    drawChart('pgTrend', {
      x: x, height: 300, format: fmtPct, xLabel: 'Week the cohort installed',
      series: [{
        key: 'alive', name: 'Still alive at D' + n, color: PC.fresh, type: 'line',
        values: weeks.map(function (w) { return w.available ? w.alivePct : null; })
      }],
      guides: guides,
      emptyText: 'No weekly cohort has lived through a whole window at D' + n + ' yet.',
      tooltipNote: function (i) {
        var w = weeks[i];
        if (!w.available) return 'no cohort in this week has reached D' + n + ' plus its window yet';
        var bits = [fmtInt(w.alive) + ' of ' + fmtInt(w.of) + ' still here'];
        if (w.partial) bits.push('PARTIAL — ' + w.immature + ' of its days are still too young');
        if (w.small) bits.push('small cohort');
        return bits.join(' · ');
      }
    });

    /* The note's job is to stop a two-point wiggle being read as a trend. At
       ~100 installs a week a D3 rate carries roughly ±7 points of sampling
       noise, so adjacent weeks bounce around by more than most real changes are
       worth — the interval is printed rather than described, and the pooling
       rule beside it says what it would take to see a move at all. */
    var done = weeks.filter(function (w) { return w.available && !w.partial; });
    var host = document.getElementById('pgTrendNote');
    if (!done.length) {
      host.innerHTML = '<p class="note" style="margin-top:10px">No week has fully lived through D' + n +
        ' plus its ' + A.PRESENCE_WINDOW + '-day window yet. The first complete point appears ' +
        (n + A.PRESENCE_WINDOW) + ' days after a week\'s last install.</p>';
      return;
    }
    var last = done[done.length - 1];
    var p = last.alivePct / 100, half = 1.96 * Math.sqrt(Math.max(p * (1 - p), 0.0001) / last.of) * 100;
    var partials = weeks.filter(function (w) { return w.partial; }).length;
    host.innerHTML = '<p class="note" style="margin-top:10px">Newest complete week (' +
      esc(labelFull(last.key)) + '): <b>' + fmtPct(last.alivePct) + '</b> at D' + n +
      ', ± ' + half.toFixed(1) + ' points over ' + fmtInt(last.of) + ' installs.' +
      (partials ? ' ' + partials + ' later week' + (partials === 1 ? ' is' : 's are') +
        ' still partial and will move as their newest days mature.' : '') + '</p>' +
      /* Past a certain width the interval stops being a caution and becomes the
         whole answer: a "moves under 40 points are noise" line on a chart whose
         axis is 0-100 tells the reader nothing except that the number is
         unusable, so say THAT instead of dressing it as a threshold. */
      (half > NOISE_UNUSABLE
        ? '<p class="hint" style="margin:8px 0 0">At ' + fmtInt(last.of) + ' installs that interval is wider than ' +
          'anything it could be used to measure — this week can be read as "somebody came back", and not as a rate. ' +
          'A weekly cohort needs to be several times this size before its point is worth comparing to its neighbour\'s.</p>'
        : '<p class="hint" style="margin:8px 0 0">That interval is the reason to read the <b>slope</b> and not the ' +
          'last two points: at this cohort size a week-to-week move smaller than roughly ' +
          (half * 1.4).toFixed(0) + ' points is sampling noise. A change worth acting on shows up as several ' +
          'weeks leaning the same way, or by pooling a fortnight either side of a release rule.</p>');
  }

  /* ---------------------------------------------------------- 3b. survival */

  function renderSurvival(ix) {
    var s = A.survival(ix, ix.cohorts);
    var labels = { 0: 'Install', 1: 'D1', 7: 'D7 (first week)', 14: 'D14 (last trial day)', 15: 'D15 (post-trial)', 30: 'D30' };
    var steps = s.steps.filter(function (p) { return p.available; });

    drawChart('pgSurvival', {
      x: steps.map(function (p) { return { label: 'D' + p.day, full: labels[p.day] || ('Day ' + p.day) }; }),
      series: [{ key: 'ret', name: 'Still active', color: PC.trial, type: 'bar', values: steps.map(function (p) { return p.pct; }) }],
      height: 220, format: fmtPct, legend: false,
      emptyText: 'No cohort has reached day 1 yet.',
      tooltipNote: function (i) {
        var p = steps[i];
        return fmtInt(p.kept) + ' of ' + fmtInt(p.of) + ' · ' + p.cohorts + ' cohort' + (p.cohorts === 1 ? '' : 's');
      }
    });

    function transitionHTML(t, title, why) {
      if (!t) {
        return '<div class="transition"><div class="t-title">' + esc(title) + '</div>' +
          '<div class="t-value na">Not yet measurable</div>' +
          '<div class="t-note">No cohort has reached the later day.</div></div>';
      }
      var cls = t.points < -1 ? 'down' : t.points > 1 ? 'up' : 'flat';
      var sign = t.points > 0 ? '+' : '';
      return '<div class="transition"><div class="t-title">' + esc(title) + '</div>' +
        '<div class="t-value ' + cls + '">' + sign + t.points.toFixed(1) + ' pts</div>' +
        '<div class="t-note">' + fmtPct(t.before.pct) + ' → ' + fmtPct(t.after.pct) +
        ' over ' + t.cohorts + ' cohort' + (t.cohorts === 1 ? '' : 's') + ' (' + fmtInt(t.after.of) + ' installs). ' +
        esc(why) + '</div></div>';
    }

    document.getElementById('pgTransitions').innerHTML =
      '<div class="transitions">' +
      transitionHTML(s.trialEnd,
        'Trial ends: D' + A.BOUNDARIES.trialLastDay + ' → D' + A.BOUNDARIES.firstPostTrial,
        'How many keep opening the app the day their trial runs out.') +
      '</div>';
  }

  /* ------------------------------------------------------------- 4. heatmap */

  function renderHeat(ix) {
    var byWeek = pingUI.heatGrain === 'week';
    var rows;
    if (byWeek) {
      rows = A.weeklyCohorts(ix, ix.cohorts).map(function (w) {
        return { key: w.key, label: 'Week of ' + labelDay(w.key), size: w.size, days: w.days,
                 cells: A.weekMilestones(ix, w, A.MILESTONES) };
      });
    } else {
      rows = ix.cohorts.map(function (c) {
        return { key: c, label: labelDay(c), size: A.cohortSize(ix, c), days: [c],
                 cells: A.milestoneRow(ix, c, A.MILESTONES) };
      });
    }
    rows.reverse();

    if (!rows.length) {
      document.getElementById('pgHeat').innerHTML = '<div class="empty">No cohort has a measurable day 0 yet.</div>';
      return;
    }

    var head = '<tr><th>Cohort</th><th>Installs</th>' + A.MILESTONES.map(function (n) {
      var cls = n === A.BOUNDARIES.firstPostTrial ? ' class="boundary"' : '';
      return '<th' + cls + '>D' + n + '</th>';
    }).join('') + '</tr>';

    var body = rows.map(function (row) {
      var small = row.size < A.SMALL_COHORT;
      var cells = row.cells.map(function (cell) {
        if (!cell.available) {
          return '<td class="heat immature" title="This cohort has not lived ' + cell.day + ' days yet — not zero, unknown"></td>';
        }
        var a = Math.min(1, Math.sqrt(Math.max(0, cell.pct) / 100)) * 0.85;
        var boundary = cell.day === A.BOUNDARIES.firstPostTrial;
        return '<td class="heat' + (boundary ? ' boundary' : '') + '" style="background:rgba(0,160,143,' + a.toFixed(3) + ')"' +
          ' title="' + fmtInt(cell.kept) + ' of ' + fmtInt(cell.of) + ' still active on day ' + cell.day +
          (cell.partial ? ' — some days of this week are still too young' : '') + '">' +
          (cell.pct >= 0.5 ? Math.round(cell.pct) + '%' : '·') + '</td>';
      }).join('');
      return '<tr data-cohort="' + esc(row.key) + '" class="heat-row' + (pingUI.cohort === row.key ? ' selected' : '') + '">' +
        '<td>' + esc(row.label) + '</td>' +
        '<td>' + fmtInt(row.size) + (small ? ' <span class="warn-small" title="Percentages over a handful of installs are noise">small</span>' : '') + '</td>' +
        cells + '</tr>';
    }).join('');

    document.getElementById('pgHeat').innerHTML =
      '<div class="table-scroll"><table class="grid-heat"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';

    document.getElementById('pgHeat').querySelectorAll('.heat-row').forEach(function (tr) {
      tr.addEventListener('click', function () {
        pingUI.cohort = pingUI.cohort === tr.dataset.cohort ? null : tr.dataset.cohort;
        renderHeat(ix);
        renderCohortDetail(ix, rows);
      });
    });
    renderCohortDetail(ix, rows);
  }

  function renderCohortDetail(ix, rows) {
    var host = document.getElementById('pgCohortDetail');
    if (!pingUI.cohort) { host.innerHTML = ''; return; }
    var row = rows.filter(function (r) { return r.key === pingUI.cohort; })[0];
    if (!row) { host.innerHTML = ''; return; }

    var conv = A.conversion(ix, row.days, undefined);
    var d7 = A.retentionAt(ix, row.days, 7);
    var d15 = A.retentionAt(ix, row.days, 15);
    var age = A.maturity(ix, row.days[row.days.length - 1]);

    host.innerHTML = '<div class="cohort-detail">' +
      '<div class="cd-head"><b>' + esc(row.label) + '</b>' +
      '<span class="note">' + fmtInt(row.size) + ' installs · oldest member is ' + age + ' days old</span></div>' +
      '<div class="cd-grid">' +
      '<div><span class="cd-label">D7 retention</span><span class="cd-value">' + fmtRate(d7) + '</span><span class="cd-note">' + rateMeta(d7) + '</span></div>' +
      '<div><span class="cd-label">D15 retention</span><span class="cd-value">' + fmtRate(d15) + '</span><span class="cd-note">' + rateMeta(d15) + '</span></div>' +
      '<div><span class="cd-label">Purchases</span><span class="cd-value">' + fmtInt(conv.kept) + '</span><span class="cd-note">' + fmtRate(conv) + ' of this cohort, all time</span></div>' +
      '</div></div>';
  }

  /* -------------------------------------------------- 5. active by cohort */

  /**
   * The bar tooltip's building blocks.
   *
   * A bar on this card is one cohort on one day, and it has TWO normals, which
   * is why the tooltip is in two blocks rather than one list. Down the cohort's
   * own life: is this cohort fading, and how much of what installed is left.
   * Across cohorts at the same AGE: is a day-2 bar this tall usually. Neither
   * answers the other — a cohort holding half its installs at D2 is doing well
   * or badly entirely depending on what every other D2 did — and the chart's
   * shape invites the second comparison while none of its numbers made it.
   *
   * `ttLine` is the row: a label, and the numbers right-aligned in tabular
   * figures so a column of them can be read down.
   */
  function ttGroup(title) { return '<div class="tt-grp">' + esc(title) + '</div>'; }

  function ttLine(label, value, note) {
    if (value === null || value === undefined || value === '') return '';
    return '<div class="tt-line">' + esc(label) +
      '<span class="n">' + value + (note ? ' <span class="note">' + esc(note) + '</span>' : '') +
      '</span></div>';
  }

  /**
   * One "was → is" comparison.
   *
   * It prints the BASE and the value, and only then a percentage — and on this
   * card the percentage is usually absent on purpose. A cohort is a handful of
   * installs, so its day-over-day base is almost always under `DELTA_MIN_BASE`,
   * where `pctChange` refuses to divide: one person to two is not "+100%", it
   * is one person to two, and the tiles above already decline that number for
   * the same reason on a smaller base than this. What the reader asked for is
   * "is this a strong day for these people", and "1.4 → 4" answers it exactly
   * where a percentage would only dress it up. The percentage appears the
   * moment the base is big enough to carry one.
   */
  function ttMove(label, now, before, note) {
    if (before === null || before === undefined || !isFinite(before)) return '';
    var pct = pctChange(now, before);
    var was = before >= 10 || before === Math.round(before) ? fmtInt(before) : before.toFixed(1);
    return ttLine(label, was + ' \u2192 ' + fmtInt(now) + (pct === null ? '' : ' ' + deltaSpan(pct)), note);
  }

  /** A share, said the way this card says shares: whole percent, no decimals
   *  on numbers whose denominator is a dozen people. */
  function ttPct(n) {
    return (n === null || n === undefined || !isFinite(n)) ? null : Math.round(n) + '%';
  }

  function cohortBarNote(ix, row, day, rangeDays, total) {
    var norm = A.cohortNorm(ix, row.cohort, day, rangeDays || []);
    var ages = A.ageNorm(ix, row.age, day, row.cohort);
    var D = 'D' + row.age;
    var sameDays = norm.range && norm.all && norm.range.days === norm.all.days;

    var head = '<div class="tt-line">' + fmtInt(row.count) + ' of ' + fmtInt(total) +
      ' active installs on ' + esc(labelDay(day)) + '</div>';

    /* Down its own life. */
    var mine = ttGroup('This cohort' + (norm.size ? ' \u00b7 ' + fmtInt(norm.size) + ' installed' : '')) +
      (norm.size
        ? ttLine('Still here', fmtInt(norm.now) + ' of ' + fmtInt(norm.size) + ' \u00b7 ' + ttPct(norm.retained))
        /* Its size was never observed, so there is no share to report — and a
           blank is the honest row, not a zero. */
        : ttLine('Still here', fmtInt(norm.now), 'installed before the counter')) +
      ttMove('vs the day before', norm.now, norm.prev) +
      ttMove('vs its own average', norm.now, norm.all && norm.all.avg,
        norm.all && ('over ' + fmtInt(norm.all.days) + ' days')) +
      (sameDays ? '' : ttMove('vs its average in range', norm.now, norm.range && norm.range.avg,
        norm.range && ('over ' + fmtInt(norm.range.days) + ' days'))) +
      (norm.peak ? ttLine('Its best day', fmtInt(norm.peak.count), 'on D' + norm.peak.age) : '');

    /* Across cohorts, at this age. */
    var theirs = ttGroup(D + ' across cohorts') +
      ttMove('The ' + D + ' bar yesterday', norm.now, ages.yesterday) +
      ttMove('The usual ' + D + ' bar', norm.now, ages.median,
        ages.cohorts ? 'median of ' + fmtInt(ages.cohorts) : null) +
      /* The rate is what makes two cohorts comparable at all: four of twelve
         and four of forty are the same bar and nothing like the same day. It
         is also the only row here a pre-counter cohort cannot join, since it
         has no denominator — it gets the typical figure alone rather than a
         comparison with a number nobody has. */
      (ages.retention && ages.retention.available
        ? ttLine(D + ' retention',
            norm.retained === null ? ttPct(ages.retention.pct)
              : ttPct(norm.retained) + ' vs ' + ttPct(ages.retention.pct),
            norm.retained === null
              ? 'typical \u00b7 this one never counted'
              : 'typical, over ' + fmtInt(ages.retention.cohorts) + ' cohorts')
        : '');

    /* A cohort with no comparable cohorts behind it is a real state — it is
       the app's first week, or a platform slice holding one — and saying so
       beats an empty block that looks like a rendering fault. */
    if (!ages.cohorts && ages.yesterday === null) {
      theirs = ttGroup(D + ' across cohorts') +
        ttLine('No other cohort', 'has reached ' + D + ' yet');
    }

    return head + mine + theirs;
  }

  function renderActiveByCohort(ix, r) {
    /* "Who is using it today" means the latest day IN THE RANGE. On the default
       window that is simply the newest day the counter holds; on a custom range
       ending last month it is that range's last day, which is the only reading
       of "today" a date filter can honestly have. */
    var day = (r && r.to && ix.last && r.to < ix.last) ? r.to : ix.last;
    /* Bound before the tooltip closure, because inside it `r` is the ROW. */
    var rangeDays = (r && r.from && r.to) ? A.range(r.from, r.to) : (ix.days || []);
    var abc = A.activeByCohort(ix, day);
    /* EVERY active cohort is charted, however old. This used to keep the 24
       youngest, which is the one truncation this card cannot afford: rows run
       youngest first, so the bars it dropped were the app's most established
       users — exactly the install an activity toast names, and the reader then
       watches the chart not move. A chart of "who is using it today" that
       leaves people out is answering a different question, and there was
       nothing on screen saying it had. The x axis thins its own labels, so the
       cost of a long tail is narrower bars and not a broken chart; the date
       behind each bar rides in its tooltip title and in the Table view. */
    var rows = abc.rows;
    var B = A.BOUNDARIES;

    /* The boundary rules sit at an AGE, and a row is a cohort that happened to
       be active — with gaps, row index is not age. Find the first row at or
       past each boundary instead of assuming the two line up. */
    function guideAt(age, label, color) {
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].age >= age) return { index: i, label: label, color: color, atBandStart: true };
      }
      return null;
    }

    drawChart('pgActiveCohort', {
      x: rows.map(function (r) {
        return {
          label: 'D' + r.age,
          full: labelFull(r.cohort) + ' · ' + r.age + (r.age === 1 ? ' day old' : ' days old')
        };
      }),
      series: [{
        key: 'n', name: 'Active today', type: 'bar',
        color: PC.back,
        values: rows.map(function (r) { return r.count; })
      }],
      height: 240, format: fmtInt, legend: false, xLabel: 'Install age',
      emptyText: 'Nobody has pinged on the latest day yet.',
      guides: [guideAt(B.firstPostTrial, 'post-trial', PC.trial)].filter(Boolean),
      tooltipNote: function (i) {
        return cohortBarNote(ix, rows[i], day, rangeDays, abc.total);
      }
    });

    /* The pre-counter installs used to be listed in a table under this chart,
       because the chart had no room for them: it kept the 24 youngest cohorts
       and they were always the ones cut. They are ordinary bars now, at their
       true age, and the tooltip says what is withheld about them — their
       cohort size was never observed, so they carry no retention percentage.
       A second listing of rows already on the chart is not a disclosure, it is
       a duplicate. `A.preTrackingCohorts` stays: `activeByCohort` still needs
       to know which cohorts are unmeasurable. */
  }

  /* ----------------------------------------------------- 6. purchase timing */

  /* Below this many purchases the list is open on arrival; above it the
     histogram beside it is the better read and the list collapses behind a
     press. The number is "how many rows can be taken in at a glance", not a
     performance limit. */
  var PURCHASE_ROWS_OPEN_MAX = 12;

  /* Remembered for the session only, and deliberately not in `state`: which
     way a disclosure is currently facing is not worth syncing to another
     device, the same call the Edit data accordions make. */
  var purchaseRowsOpen = null;

  var STORE_LABEL = { I: 'iOS', A: 'Android', U: 'no store' };

  /**
   * Every subscribe ping, one row each.
   *
   * The histogram above needs a population to mean anything; this is what a
   * new app actually has. Three columns carry the whole of what a purchase
   * ping knows — when it arrived, when that install first ran, and which store
   * it was on — and the fourth, age, is the subtraction people actually want.
   *
   * The two annotations are the point of building it:
   *
   *   **the store**, because with the App Store still on a build that predates
   *   the platform marker, "no store" is a real and common answer here and it
   *   must not read as a third platform;
   *
   *   **"seen twice?"**, which flags a cohort key appearing on two adjacent
   *   days. That is the fingerprint of a ping the server counted and whose
   *   response was lost, re-sent on the next foreground — the one way this
   *   counter can overstate a purchase, and completely invisible in every
   *   aggregate on this page. It is worded as a question and changes no
   *   number: nothing here is authorised to decide that a purchase did not
   *   happen.
   */
  /* A purchase row's evidence: `Verified` a buy tap the store confirmed,
     `Store only` the store's word with no tap, a dash for a build too old to
     say. A row holding several sales can hold both. */
  function evidenceCell(x) {
    var bits = [];
    if (x.verified) bits.push((x.count > 1 ? fmtInt(x.verified) + ' ' : '') + 'Verified');
    if (x.storeOnly) bits.push((x.count > 1 ? fmtInt(x.storeOnly) + ' ' : '') + 'Store only');
    if (!bits.length) return '<span class="na" title="A build too old to say how the sale was known">–</span>';
    return esc(bits.join(' · '));
  }

  function renderPurchaseRows(ix) {
    var host = document.getElementById('pgPurchaseRows');
    if (!host) return;

    var rows = A.purchaseRows(ix);
    if (!rows.length) { host.innerHTML = ''; return; }

    var open = purchaseRowsOpen === null ? rows.length <= PURCHASE_ROWS_OPEN_MAX : purchaseRowsOpen;
    var flagged = A.suspectRetries(rows);
    var total = rows.reduce(function (a, x) { return a + x.count; }, 0);

    var body = rows.map(function (x) {
      var suspect = flagged[x.day + '|' + x.key];
      return '<tr' + (suspect ? ' class="warn-row"' : '') + '>' +
        '<td>' + esc(labelFull(x.day)) + '</td>' +
        '<td>' + esc(x.cohort ? labelFull(x.cohort) : '–') + '</td>' +
        '<td>' + (x.age === null ? '–' : 'D' + fmtInt(x.age)) + '</td>' +
        '<td>' + esc(STORE_LABEL[x.platform] || STORE_LABEL.U) + '</td>' +
        '<td>' + (x.plan ? esc(A.planName(x.plan)) : '<span class="na" title="A build older than the plan letter, whose ping meant any subscription found">older build</span>') + '</td>' +
        '<td>' + fmtInt(x.count) + '</td>' +
        '<td>' + evidenceCell(x) + '</td>' +
        '<td>' + (suspect ? '<span class="warn-small">seen twice?</span>' : '') + '</td>' +
        '</tr>';
    }).join('');

    host.innerHTML =
      '<div class="rows-head">' +
        '<button class="btn sm" id="pgPurchaseRowsToggle">' + (open ? 'Hide' : 'Show') + ' all ' +
          fmtInt(total) + ' ' + (total === 1 ? 'purchase' : 'purchases') + '</button>' +
      '</div>' +
      '<div id="pgPurchaseRowsTable" class="' + (open ? '' : 'hidden') + '" style="margin-top:10px">' +
        '<div class="table-scroll"><table><thead><tr>' +
          '<th>Paid</th><th>Installed</th><th>Age</th><th>Store</th><th>Plan</th><th>Count</th><th>Known by</th><th></th>' +
        '</tr></thead><tbody>' + body + '</tbody></table></div>' +
        (Object.keys(flagged).length
          ? '<p class="note" style="margin-top:8px">A row marked <b>seen twice?</b> shares its install day with a purchase one day either side of it. ' +
            'That is what a ping looks like when the server counted it and the reply was lost on the way back, so the app sent it again — ' +
            'the one way this counter can overstate a sale. It is a suspicion, not a correction: nothing above has been adjusted.</p>'
          : '') +
        '<p class="note" style="margin-top:8px">Subscribe pings, not store receipts: the sales ledger is the source of truth. ' +
          '<b>Plan</b> matches a row to a store order; <b>older build</b> is a ping from before the plan letter, when this ' +
          'counter also caught reinstalls and restores (counted separately now, as restore pings). <b>Store</b> comes off the ping\'s own cohort key, so ' +
          '"no store" means a build that shipped before the platform marker rather than a third platform. This list is never filtered by ' +
          'the platform selector — the store is one of its columns. <b>Known by</b>: <b>Verified</b> is a buy tap that the store ' +
          'confirmed for the same plan within the hour, the one sequence nothing but a purchase produces; <b>Store only</b> is a purchase ' +
          'the store marked as never processed with no tap behind it, such as a payment that cleared after its sheet closed. ' +
          'A dash is a build too old to say.</p>' +
      '</div>';

    var btn = document.getElementById('pgPurchaseRowsToggle');
    if (btn) {
      btn.addEventListener('click', function () {
        purchaseRowsOpen = document.getElementById('pgPurchaseRowsTable').classList.contains('hidden');
        renderPurchaseRows(ix);
      });
    }
  }

  function renderPurchases(ix, r) {
    var ages = A.purchaseAges(ix);
    drawChart('pgPurchaseAge', {
      x: ages.buckets.map(function (b) { return { label: b.label, full: b.label + (b.note ? ' — ' + b.note : '') }; }),
      series: [{
        key: 'n', name: 'Purchases', color: PC.subs, type: 'bar',
        values: ages.buckets.map(function (b) { return b.count; })
      }],
      height: 220, format: fmtInt, legend: false, xLabel: 'Install age at purchase',
      emptyText: 'No purchases have been recorded yet.',
      guides: [{ index: 2, label: 'wall', color: PC.wall }],
      tooltipNote: function (i) {
        var b = ages.buckets[i];
        return ages.total ? pctOf(b.count, ages.total) + ' of all purchases' : '';
      }
    });

    renderPurchaseRows(ix);

    var conv7 = A.conversion(ix, ix.cohorts, 7);
    var conv30 = A.conversion(ix, ix.cohorts, 30);
    document.getElementById('pgConversion').innerHTML =
      '<div class="mini-rows">' +
      '<div><span>Bought by D7</span><b>' + fmtRate(conv7) + '</b><span class="note">' + rateMeta(conv7) + '</span></div>' +
      '<div><span>Bought by D30</span><b>' + fmtRate(conv30) + '</b><span class="note">' + rateMeta(conv30) + '</span></div>' +
      '</div>';
  }

  /* ------------------------------------------------------ 5c. activation

     The step between downloading and retaining. Two questions, one card each:
     WHEN a first reading happens (the wizard's own number is day 0; anything
     later is a recovery), and WITH WHAT.

     Both read the filtered index, unlike the platform chart below: "how do iOS
     users activate" is a question about the slice. Apple Watch is iOS-only, so
     its share of a combined view is a share of a population half of which was
     never offered it — which is exactly why the platform filter matters here
     and is said out loud under the chart. */
  function renderActivation(ix, days) {
    var ages = A.activationAges(ix);
    drawChart('pgActivationAge', {
      x: ages.buckets.map(function (b) { return { label: b.label, full: b.label }; }),
      series: [{
        key: 'n', name: 'First readings', color: PC.activation, type: 'bar',
        values: ages.buckets.map(function (b) { return b.count; })
      }],
      height: 220, format: fmtInt, legend: false, xLabel: 'Install age at first reading',
      emptyText: 'No first readings have been recorded yet.',
      tooltipNote: function (i) {
        var b = ages.buckets[i];
        return ages.total ? pctOf(b.count, ages.total) + ' of all activations' : '';
      }
    });

    var act0 = A.activation(ix, ix.cohorts, 0);
    var act1 = A.activation(ix, ix.cohorts, 1);
    var act7 = A.activation(ix, ix.cohorts, 7);
    document.getElementById('pgActivationRates').innerHTML =
      '<div class="mini-rows">' +
      '<div><span>Activated on day 0</span><b>' + fmtRate(act0) + '</b><span class="note">' + rateMeta(act0) + '</span></div>' +
      '<div><span>Activated by D1</span><b>' + fmtRate(act1) + '</b><span class="note">' + rateMeta(act1) + '</span></div>' +
      '<div><span>Activated by D7</span><b>' + fmtRate(act7) + '</b><span class="note">' + rateMeta(act7) + '</span></div>' +
      '</div>';

    /* Per day and stacked, the same shape the store split below uses: one band
       per sensor, so a shift between them is visible rather than only a total.
       A method with nothing in the whole range gets no band at all — an empty
       legend entry reads as "zero today" when it means "never". */
    var perDay = days.map(function (d) { return A.methodsOn(ix, d); });
    var split = A.methodsOver(ix, days);
    var keys = A.METHOD_ORDER.filter(function (k) { return split[k]; });
    var total = keys.reduce(function (a, k) { return a + split[k]; }, 0);
    drawChart('pgMethods', {
      x: days.map(dayX), stacked: true, height: 220, format: fmtInt, xLabel: 'Day',
      series: keys.map(function (k) {
        return {
          key: k, name: A.methodName(k), color: METHOD_COLOR[k], type: 'area',
          values: perDay.map(function (m) { return m[k] || 0; })
        };
      }),
      emptyText: 'No first readings in this range.'
    });
    document.getElementById('pgMethodNote').innerHTML = !total ? '' :
      '<p class="note" style="margin-top:10px">' + fmtInt(total) + ' first reading' + (total === 1 ? '' : 's') +
      ' across this range' +
      rangeTrendNote(ix, days, function (d) { return A.activationsOn(ix, d); }) +
      methodSplitNote(split) +
      (ix.platform === 'all'
        ? ' · combined, so the Apple Watch share is a share of everyone including Android, which is never offered it'
        : ' · ' + (ix.platform === 'ios' ? 'iOS' : 'Android') + ' only') +
      '.</p>';
  }

  /* ------------------------------------------- 5d. which sensor, ongoing
   *
   * The first-reading split (5c) says how people START. These two say what they
   * KEEP using, and the pair is the only way this endpoint can be asked whether
   * a sensor holds anybody: there is no identifier, so the activation route and
   * the reading route cannot be joined per person, and the comparison left is
   * between their two MIXES.
   *
   * Both are silent before `hrvMethodFirst`. A reading row from before the
   * letter shipped names no sensor, and drawing those as an unknown band would
   * be a claim about the data ("we could not tell") standing in for a fact
   * about the instrument ("we were not asking"). Same rule as `hrvKnown`, one
   * level down. */
  function renderReadingMethods(ix, days) {
    var keysOf = function (split) {
      return A.METHOD_ORDER.filter(function (k) { return split[k]; });
    };
    /* The sensors we can actually name. '?' is a real bucket and is disclosed
       in the note, but it can never be the subject of a sentence about which
       sensor people use. */
    var named = function (keys) {
      return keys.filter(function (k) { return k !== '?'; });
    };

    /* ---- by date. Null (not 0) before the letter, so the stack breaks into a
       gap rather than drawing a floor of zeroes nobody measured on. */
    var pooled = A.hrvMethodsOver(ix, days);
    var keys = keysOf(pooled);
    var total = keys.reduce(function (a, k) { return a + pooled[k]; }, 0);

    drawChart('pgReadMethods', {
      x: days.map(dayX), stacked: true, height: 220, format: fmtInt, xLabel: 'Day',
      series: keys.map(function (k) {
        return {
          key: k, name: A.methodName(k), color: METHOD_COLOR[k], type: 'area',
          values: days.map(function (d) {
            return A.hrvMethodKnown(ix, d) ? (A.hrvMethodsOn(ix, d)[k] || 0) : null;
          })
        };
      }),
      emptyText: 'No readings have named a sensor yet.',
      tooltipNote: function (i) {
        return A.hrvMethodKnown(ix, days[i]) ? '' : 'before the reading counter named its sensor';
      }
    });

    document.getElementById('pgReadMethodNote').innerHTML = !total
      ? '<p class="note" style="margin-top:10px">' +
        (ix.hrvMethodFirst
          ? 'No reading in this range named a sensor.'
          : 'Readings have not started naming their sensor yet. This fills from the first ' +
            'reading saved by a build that sends the letter.') + '</p>'
      : '<p class="note" style="margin-top:10px">' + fmtInt(total) + ' install-day' +
        (total === 1 ? '' : 's') + ' carried a reading in this range' +
        rangeTrendNote(ix, days, function (d) {
          return A.hrvKnown(ix, d) ? A.readingsOn(ix, d) : null;
        }) +
        methodSplitNote(pooled) +
        /* Named sensors only, and the segment drops out entirely when there are
           none — every reading in range naming no sensor is a real state (a
           build sending a letter this dashboard does not know), and it is
           already disclosed by methodSplitNote above. */
        named(keys).map(function (k) {
          return ' · ' + A.methodName(k) + ' ' + pctOf(pooled[k], total);
        }).join('') +
        (ix.hrvMethodFirst ? ' · counted from ' + esc(labelFull(ix.hrvMethodFirst)) : '') + '.</p>';

    /* ---- by install age, as SHARES. Counts would just redraw the retention
       curve — every sensor's line falling together says nothing about the mix,
       which is the whole question. Shares sum to 100% at every age, so a band
       that narrows as the ages rise is a sensor losing its place. */
    var curve = A.hrvMethodCurve(ix, ix.cohorts, 30);
    var ageKeys = keysOf(curve.reduce(function (acc, p) {
      Object.keys(p.methods).forEach(function (k) { acc[k] = (acc[k] || 0) + p.methods[k]; });
      return acc;
    }, {}));

    drawChart('pgReadMethodAge', {
      x: curve.map(function (p) { return { label: 'D' + p.day, full: 'Day ' + p.day }; }),
      stacked: true, height: 220, format: fmtPct, xLabel: 'Days since install',
      series: ageKeys.map(function (k) {
        return {
          key: k, name: A.methodName(k), color: METHOD_COLOR[k], type: 'area',
          values: curve.map(function (p) {
            return p.total ? ((p.methods[k] || 0) / p.total) * 100 : null;
          })
        };
      }),
      emptyText: 'No cohort has a reading with a sensor on it yet.',
      tooltipNote: function (i) {
        var p = curve[i];
        if (!p || !p.total) return 'no readings from these cohorts at that age';
        return fmtInt(p.total) + ' reading-day' + (p.total === 1 ? '' : 's') +
          ' from ' + fmtInt(p.cohorts) + ' cohort' + (p.cohorts === 1 ? '' : 's') +
          (p.blind ? ' · ' + p.blind + ' left out, before the sensor letter' : '');
      }
    });

    /* The one sentence worth drawing out: how each sensor's share at day 0
       compares with its share across the oldest ages that have data. Stated in
       percentage POINTS, and hedged, because a share of a handful of
       reading-days is not a trend and the leaving/upgrading ambiguity is real. */
    var first = curve[0];
    var tail = curve.filter(function (p) { return p.total && p.day >= 7; });
    var tailTotal = tail.reduce(function (a, p) { return a + p.total; }, 0);
    var note = document.getElementById('pgReadMethodAgeNote');
    if (!first || !first.total || !tailTotal || !named(ageKeys).length) {
      note.innerHTML = '<p class="note" style="margin-top:10px">' +
        'Not enough aged reading-days yet to compare the day-0 mix against a later one. ' +
        'This needs cohorts born after the sensor letter shipped to reach a week old.</p>';
    } else {
      var moves = named(ageKeys).map(function (k) {
        var d0 = ((first.methods[k] || 0) / first.total) * 100;
        var later = tail.reduce(function (a, p) { return a + (p.methods[k] || 0); }, 0) / tailTotal * 100;
        return { name: A.methodName(k), move: later - d0, d0: d0, later: later };
      });
      note.innerHTML = '<p class="note" style="margin-top:10px">' +
        'Day 0 against day 7+ (' + fmtInt(first.total) + ' reading-day' + (first.total === 1 ? '' : 's') +
        ' vs ' + fmtInt(tailTotal) + '): ' +
        moves.map(function (m) {
          return '<b>' + esc(m.name) + '</b> ' + fmtPct(m.d0) + ' → ' + fmtPct(m.later) +
            ' (' + (m.move >= 0 ? '+' : '') + m.move.toFixed(1) + ' pts)';
        }).join(' · ') + '.</p>' +
        '<p class="hint" style="margin:8px 0 0">A share that falls with age means that sensor is behind ' +
        'a smaller slice of later reading-days. It does <b>not</b> say those people left — they may have ' +
        'bought a strap — and nothing on this endpoint can separate the two.</p>';
    }
  }

  /* ------------------------------------------------------ 5e. measuring

     The counter's fourth route, and the one that answers the question every
     other card here can only circle: are the people who open the app actually
     using it?

     Retention says somebody launched. A journal app can be launched every
     morning to look at yesterday's number and never gain a new one, and that
     install is on its way out while drawing a perfect retention curve. The
     reading counter is capped at one per install per Eastern day by the same
     client rule the open counter runs, and bucketed on the same boundary, so
     the two are directly comparable and their ratio is a share of PEOPLE.

     Everything here is null before `hrvFirst` — the route shipped in a build of
     its own, and a day the counter was not running is unknown, not zero. */
  function renderMeasuring(ix, days) {
    var known = days.filter(function (d) { return A.hrvKnown(ix, d); });

    /* Actives and readings on one axis, and the share as its own line on the
       right of the tooltip rather than a second y-axis — the two counts are the
       same kind of thing (people that day) and the share is a reading OF them,
       not a third series to be compared against them by height. */
    var active = days.map(function (d) { return A.activeOn(ix, d); });
    var read = days.map(function (d) { return A.hrvKnown(ix, d) ? A.readingsOn(ix, d) : null; });

    drawChart('pgMeasureDaily', {
      x: days.map(dayX), height: 280, format: fmtInt, xLabel: 'Day',
      series: [
        { key: 'active', name: 'Opened the app', color: PC.active, type: 'area', values: active },
        { key: 'read', name: 'Took a reading', color: PC.reading, type: 'line', values: read }
      ],
      emptyText: 'No pings in this range.',
      tooltipNote: function (i) {
        var share = A.measureShare(ix, days[i]);
        if (share === null) {
          return A.hrvKnown(ix, days[i]) ? 'nobody opened the app' : 'before the reading counter shipped';
        }
        return fmtPct(share) + ' of the day\'s installs measured';
      }
    });

    /* Over the WHOLE range, not over `known`: measureRate does its own
       filtering and it is the one that knows how many days it had to leave out.
       Handing it the pre-filtered list would report `blind: 0` and quietly drop
       the sentence that says the window straddles the counter's release. */
    var rate = A.measureRate(ix, days);
    var host = document.getElementById('pgMeasureNote');
    if (!rate.available) {
      host.innerHTML = '<p class="note" style="margin-top:10px">' +
        (ix.hrvFirst
          ? 'No day in this range is covered by the reading counter, which started on ' +
            esc(labelFull(ix.hrvFirst)) + '.'
          : 'The reading counter has not been heard from yet. It starts filling the first time a build ' +
            'carrying it saves a reading.') + '</p>';
    } else {
      /* The comparison that makes the rate mean something: the second half of
         the window against the first. Both are pooled install-days, so this is
         "is the habit spreading or thinning", and it is stated in percentage
         POINTS because a ratio of two ratios is not a thing anybody can read. */
      var half = Math.ceil(known.length / 2);
      var early = A.measureRate(ix, known.slice(0, half));
      var late = A.measureRate(ix, known.slice(half));
      var move = (early.available && late.available && known.length >= 6)
        ? late.pct - early.pct : null;

      host.innerHTML = '<p class="note" style="margin-top:10px">' +
        '<b>' + fmtPct(rate.pct) + '</b> of install-days on the app carried a reading — ' +
        fmtInt(rate.readings) + ' of ' + fmtInt(rate.active) + ' across ' + rate.days +
        ' counted day' + (rate.days === 1 ? '' : 's') +
        (rate.blind ? ', with ' + rate.blind + ' earlier day' + (rate.blind === 1 ? '' : 's') +
          ' left out because the counter was not running yet' : '') + '. ' +
        (move === null ? ''
          : 'Second half of the window against the first: <b>' +
            (move >= 0 ? '+' : '') + move.toFixed(1) + ' points</b> (' +
            fmtPct(early.pct) + ' → ' + fmtPct(late.pct) + ').') +
        '</p>' +
        '<p class="hint" style="margin:8px 0 0">Both counters are one per install per Eastern day, so this is a ' +
        'share of the people who were there and not of the pings. It can read above 100% on a day when a ' +
        'reading landed without its open ping — a launch made offline, or a reading saved either side of ' +
        'midnight Eastern — and it is shown as it comes out rather than clamped, because that gap is the only ' +
        'thing that says the two counters have drifted.</p>';
    }

    /* The habit curve: retention and measuring on one axis, by install age.
       The gap between them IS the finding — every point of it is an install
       that opened the app that day and did not measure. */
    var maxN = 60;
    var open = A.curve(ix, ix.cohorts, maxN);
    var meas = A.measuringCurve(ix, ix.cohorts, maxN);
    var len = Math.max(open.length, meas.length);
    var x = [];
    for (var i = 0; i < len; i++) x.push({ label: 'D' + i, full: 'Day ' + i });

    drawChart('pgMeasureCurve', {
      x: x, height: 280, format: fmtPct, xLabel: 'Days since install',
      series: [
        { key: 'open', name: 'Opened', color: PC.active, type: 'line',
          values: open.map(function (p) { return p.pct; }) },
        { key: 'meas', name: 'Measured', color: PC.reading, type: 'area',
          values: meas.map(function (p) { return p.pct; }) }
      ],
      emptyText: 'No cohort has a measurable day yet.',
      guides: [{ index: A.BOUNDARIES.trialLastDay, label: 'trial ends', color: PC.trial }],
      tooltipNote: function (i) {
        var m = A.measuringAt(ix, ix.cohorts, i);
        if (!m.available) {
          return m.blind ? 'the reading counter had not shipped by day ' + i + ' for these cohorts'
            : 'not yet available';
        }
        return fmtInt(m.kept) + ' of ' + fmtInt(m.of) + ' over ' + m.cohorts +
          ' cohort' + (m.cohorts === 1 ? '' : 's') +
          (m.blind ? ' · ' + m.blind + ' outside the counter' : '');
      }
    });

    document.getElementById('pgMeasureRates').innerHTML =
      '<div class="mini-rows">' +
      [0, 1, 7, 14, 30].map(function (n) {
        var m = A.measuringAt(ix, ix.cohorts, n);
        return '<div><span>Measured on D' + n + '</span><b>' + fmtRate(m) + '</b>' +
          '<span class="note">' + measureMeta(m) + '</span></div>';
      }).join('') +
      '</div>';

    renderReadingMethods(ix, days);
  }

  /* ------------------------------------------------ 5d2. the capture funnel

     The pair that makes abandonment visible. Everything here obeys the rule the
     two counters were built on: they fire at the START and the COMPLETION of a
     reading and never at the save, so "completed" means a measurement exists,
     whether or not the user then filed it.

     The per-sensor rows are the point of the card. A pooled completion rate is
     a number to worry about; "camera readings finish 61% of the time and strap
     readings 92%" is a decision about which sensor to put in front of a new
     user. */
  function renderCaptureFunnel(ix, days) {
    var started = days.map(function (d) { return A.kindKnown(ix, 'cap', d) ? A.eventsOn(ix, 'cap', d) : null; });
    var done = days.map(function (d) { return A.kindKnown(ix, 'hrv', d) ? A.eventsOn(ix, 'hrv', d) : null; });

    drawChart('pgFunnel', {
      x: days.map(dayX), height: 280, format: fmtInt, xLabel: 'Day',
      series: [
        { key: 'start', name: 'Started a reading', color: PC.active, type: 'area', values: started },
        { key: 'done', name: 'Finished one', color: PC.reading, type: 'line', values: done }
      ],
      emptyText: 'No captures in this range.',
      tooltipNote: function (i) {
        var f = A.captureFunnel(ix, [days[i]]);
        if (!f.available) {
          return f.blind ? 'before the capture counters shipped' : 'nobody started a reading';
        }
        return fmtPct(f.pct) + ' finished · ' + fmtInt(f.abandoned) + ' walked away';
      }
    });

    var all = A.captureFunnel(ix, days);
    var host = document.getElementById('pgFunnelNote');
    if (!all.available) {
      host.innerHTML = '<p class="note" style="margin-top:10px">' +
        (ix.firstDay && ix.firstDay.cap
          ? 'No reading was started in this range.'
          : 'The capture counters have not been heard from yet. They start filling the first time a ' +
            'build carrying them runs a reading.') + '</p>';
      return;
    }

    /* Per sensor, ranked by how much of the total it is — the biggest source
       first, because that is the one whose completion rate matters most. A
       sensor nobody used in the range gets no row at all: an empty rate reads
       as a bad one. */
    var rows = A.METHOD_ORDER.map(function (k) {
      return { k: k, f: A.captureFunnel(ix, days, k) };
    }).filter(function (r) { return r.f.started > 0; })
      .sort(function (a, b) { return b.f.started - a.f.started; })
      .map(function (r) {
        return '<div><span>' + esc(A.methodName(r.k)) + '</span><b>' + fmtPct(r.f.pct) + '</b>' +
          '<span class="note">' + fmtInt(r.f.completed) + ' of ' + fmtInt(r.f.started) +
          ' finished' + (r.f.abandoned ? ' · ' + fmtInt(r.f.abandoned) + ' walked away' : '') +
          '</span></div>';
      }).join('');

    host.innerHTML = '<p class="note" style="margin-top:10px">' +
      '<b>' + fmtPct(all.pct) + '</b> of started readings were finished — ' +
      fmtInt(all.completed) + ' of ' + fmtInt(all.started) + ' across ' + all.days +
      ' counted day' + (all.days === 1 ? '' : 's') +
      (all.blind ? ', with ' + all.blind + ' earlier day' + (all.blind === 1 ? '' : 's') +
        ' left out because the counters were not running yet' : '') + '. ' +
      fmtInt(all.abandoned) + ' reading' + (all.abandoned === 1 ? ' was' : 's were') +
      ' begun and walked away from.</p>' +
      (rows ? '<div class="mini-rows">' + rows + '</div>' : '') +
      '<p class="hint" style="margin:8px 0 0">Both counters are one per install per Eastern day, so this is a ' +
      'rate over install-days: of the days somebody began a reading, the share on which they finished one. It ' +
      'can read above 100% on a day when a reading begun before midnight Eastern finished after it, and it is ' +
      'shown as it comes out rather than clamped.</p>';
  }

  /* ------------------------------------------------------ 5f. the paywall

     The counter's fifth route. Everything here obeys the same two rules the
     reading counter taught: a day before the route shipped is a GAP and not a
     zero, and a once-a-day cap means these are people, not events.

     The rule this card adds is the one about what a surface split can claim.
     The cap names the FIRST wall of the day, so this is a ranking of front
     doors and not of lock frequency: a surface people always meet second is
     invisible here however often it fires. The hint on the card says so, and
     nothing in this function may be written as though it were a count of how
     often each feature is locked. */
  var SURFACE_COLOR = {
    R: COLOR.s1, I: COLOR.s7, P: COLOR.s3, O: COLOR.s4,
    M: COLOR.s2, N: COLOR.s5, T: COLOR.s6, S: COLOR.muted, '?': COLOR.muted
  };

  function renderPaywall(ix, days) {
    var active = days.map(function (d) { return A.activeOn(ix, d); });
    var walls = days.map(function (d) { return A.payKnown(ix, d) ? A.paywallsOn(ix, d) : null; });

    drawChart('pgPayDaily', {
      x: days.map(dayX), height: 280, format: fmtInt, xLabel: 'Day',
      series: [
        { key: 'active', name: 'Opened the app', color: PC.active, type: 'area', values: active },
        { key: 'wall', name: 'Met the paywall', color: PC.wall, type: 'line', values: walls }
      ],
      emptyText: 'No pings in this range.',
      tooltipNote: function (i) {
        var share = A.paywallShare(ix, days[i]);
        if (share === null) {
          return A.payKnown(ix, days[i]) ? 'nobody opened the app' : 'before the paywall counter shipped';
        }
        return fmtPct(share) + ' of the day\'s installs met a wall';
      }
    });

    /* Pooled as install-DAYS, the same way `measureRate` pools, and stated
       beside the purchases in the same window — the pair is the point. A wall
       share that climbs while purchases sit still is not a funnel. */
    var known = days.filter(function (d) { return A.payKnown(ix, d); });
    var host = document.getElementById('pgPayNote');
    if (!known.length) {
      host.innerHTML = '<p class="note" style="margin-top:10px">' +
        (ix.payFirst
          ? 'No day in this range is covered by the paywall counter, which started on ' +
            esc(labelFull(ix.payFirst)) + '.'
          : 'The paywall counter has not been heard from yet. It starts filling the first time a build ' +
            'carrying it raises the card.') + '</p>';
    } else {
      var wallDays = known.reduce(function (a, d) { return a + A.paywallsOn(ix, d); }, 0);
      var openDays = known.reduce(function (a, d) { return a + A.activeOn(ix, d); }, 0);
      var bought = known.reduce(function (a, d) { return a + A.purchasesOn(ix, d); }, 0);
      var blind = days.length - known.length;
      host.innerHTML = '<p class="note" style="margin-top:10px">' +
        '<b>' + (openDays ? fmtPct((wallDays / openDays) * 100) : '—') +
        '</b> of install-days on the app met the paywall — ' + fmtInt(wallDays) + ' of ' +
        fmtInt(openDays) + ' across ' + known.length + ' counted day' + (known.length === 1 ? '' : 's') +
        (blind ? ', with ' + blind + ' earlier day' + (blind === 1 ? '' : 's') +
          ' left out because the counter was not running yet' : '') +
        /* Walls met, this range against the one before it. Null — and so
           absent — whenever either window holds a day the counter was not
           running for, which is most ranges while this counter is young. */
        rangeTrendNote(ix, days, function (d) {
          return A.payKnown(ix, d) ? A.paywallsOn(ix, d) : null;
        }) + '. ' +
        fmtInt(bought) + ' purchase' + (bought === 1 ? '' : 's') + ' landed in the same window.</p>' +
        '<p class="hint" style="margin:8px 0 0">One ping per install per Eastern day, so this is the share of the ' +
        'people who were there and not the number of times a lock fired. The two numbers are worth reading ' +
        'together and not as a rate: the walls are people who were asked, the purchases are people who said yes, ' +
        'and they are rarely the same people in the same window.</p>';
    }

    renderSurfaces(ix, days);
  }

  /* WHICH wall — the activation card's twin over the paywall counter.

     `S` (the Upgrade button in Settings) is split out of the ranking rather
     than listed in it. It is the one entry that is not a lock somebody walked
     into, and a "top wall" list with a deliberate tap sitting in it answers
     neither question it looks like it answers. */
  function renderSurfaces(ix, days) {
    var perDay = days.map(function (d) { return A.payKnown(ix, d) ? A.surfacesOn(ix, d) : {}; });
    var split = A.surfacesOver(ix, days);
    var keys = A.SURFACE_ORDER.filter(function (k) { return split[k]; });
    var total = keys.reduce(function (a, k) { return a + split[k]; }, 0);
    var sought = split.S || 0;
    var walls = total - sought;

    drawChart('pgSurfaces', {
      x: days.map(dayX), stacked: true, height: 280, format: fmtInt, xLabel: 'Day',
      series: keys.map(function (k) {
        return {
          key: k, name: A.surfaceName(k), color: SURFACE_COLOR[k], type: 'area',
          values: perDay.map(function (m) { return m[k] || 0; })
        };
      }),
      emptyText: 'No paywalls in this range.',
      tooltipNote: function (i) {
        return A.payKnown(ix, days[i]) ? '' : 'before the paywall counter shipped';
      }
    });

    var ranked = A.WALL_ORDER.filter(function (k) { return k !== '?' && split[k]; })
      .sort(function (a, b) { return split[b] - split[a]; });
    document.getElementById('pgSurfaceNote').innerHTML = !total ? '' :
      '<p class="note" style="margin-top:10px">' +
      (ranked.length
        ? 'The app\'s front door to Pro is <b>' + esc(A.surfaceName(ranked[0])) + '</b>' +
          (walls ? ', ' + fmtPct((split[ranked[0]] / walls) * 100) + ' of the walls met' : '') + '.'
        : 'No wall in this range named a surface.') +
      (sought ? ' A further ' + fmtInt(sought) + ' went looking for it in Settings, which is not a wall ' +
        'and is kept out of that ranking.' : '') +
      '</p>';
  }

  /* --------------------------------------------- 5h. offers and events

     Everything on the per-letter routes. The cap there is per LETTER, not per
     route, which is what makes each line below a headcount for its own thing —
     and what makes the route TOTAL meaningless, so nothing here divides by one.

     The offer funnel's one rule: `accepted` is a tap on the card's buy button
     and not a purchase. `sub` is where money is counted, and the gap between the
     two is the store sheet — abandoned, or declined. Naming this "converted"
     would quietly close that gap. */
  var OFFER_COLOR = { A: ENTITY.sales, F: COLOR.gold, H: COLOR.s1, '?': COLOR.muted };

  /* The three OUTCOMES, which are what the chart is now about. Fixed colours,
     never assigned by rank, and read the same way on the chart as in the table
     under it: green is the only good one, orange is a gesture that said no, and
     grey is no gesture at all. Ignored is grey for the same reason "not stated"
     is grey everywhere else on this page — it is an absence, and colouring an
     absence like a decision would make the commonest outcome the loudest. */
  var OUTCOME = [
    { key: 'accepted', name: 'Accepted', color: COLOR.green },
    { key: 'dismissed', name: 'Dismissed', color: COLOR.s2 },
    { key: 'ignored', name: 'Ignored', color: COLOR.muted }
  ];

  /**
   * The two headline numbers of the offers card: how many were RAISED, and how
   * many were TAKEN.
   *
   * Two tiles rather than one with a rate on it, because they answer different
   * questions and the second is not a property of the first. How many offers
   * the app put in front of people is a fact about the app's own pacing — the
   * shared 7-day cool-down, the annual milestones, the founding-member card's
   * single day — and how many were accepted is a fact about the people. The
   * rate between them is in the funnel rows below, per offer, where it is over
   * enough cards to carry a decimal point.
   *
   * Each tile's splits are the ones its own number divides by:
   *
   *   RAISED  splits by OUTCOME, which is what became of these very cards, and
   *           by PLATFORM, which is who they were raised in front of. Two rows,
   *           because they are two partitions of one count and run together
   *           they read as one list of six things that sums to nothing.
   *
   *   TAKEN   splits by OFFER TYPE, and only that. The two cards are aimed at
   *           different people — one whose access lapsed months ago, one who
   *           has just been convinced — so which of them is actually being
   *           bought is the whole question, and a platform row underneath would
   *           be answering a quieter one at the same volume.
   */
  function renderOfferTiles(ix, days) {
    var host = document.getElementById('pgOfferTiles');
    if (!host) return;
    var all = A.offerFunnel(ix, days, null);
    if (!all.shown && !all.accepted) { host.innerHTML = ''; return; }

    /* The outcomes as tile parts. They are a partition of `shown` — unless the
       range caught a card raised on its last evening and answered after
       midnight, which `settled` is the check for; the note says so rather than
       letting three numbers quietly overrun the one above them. */
    var outcomeSplit = OUTCOME.map(function (o) {
      return { name: o.name.toLowerCase(), color: o.color, value: fmtInt(all[o.key]) };
    });
    var shownStores = A.kindPlatformsOver(ix, 'osh', days);
    var takenStores = A.kindPlatformsOver(ix, 'oac', days);

    /* Which offer was taken. Ordered by the route's own alphabet rather than by
       size, the same rule every split on this page follows — a colour that
       moves with rank is a colour that means nothing. */
    var typeSplit = A.slotOrder('oac').filter(function (k) {
      return A.slotOver(ix, 'oac', days, k) > 0;
    }).map(function (k) {
      return {
        name: A.slotName('oac', k), color: OFFER_COLOR[k],
        value: fmtInt(A.slotOver(ix, 'oac', days, k))
      };
    });

    host.innerHTML = [
      tile({
        label: 'Offers raised', color: ENTITY.sales, value: fmtInt(all.shown),
        meta: 'cards put in front of somebody, across ' + fmtInt(days.length) + ' day' +
          (days.length === 1 ? '' : 's') +
          rangeTrendNote(ix, days, function (d) {
            return A.kindKnown(ix, 'osh', d) ? A.eventsOn(ix, 'osh', d) : null;
          }) +
          storeSplitNote(ix, shownStores) +
          (all.settled ? ''
            : ' · more were answered than raised in this window, so ignored is a floor rather ' +
              'than a count — a card raised the evening before the range began, answered inside it'),
        split: outcomeSplit,
        splitB: storeSplit(shownStores)
      }),
      tile({
        label: 'Offers accepted', color: COLOR.green, value: fmtInt(all.accepted),
        /* The one line this tile must never lose: an accept is a tap on the
           card's buy button and not a purchase. The subscribe counter is where
           money is counted and the gap between them is the store sheet. */
        meta: 'buy button tapped — not a completed purchase, which is the subscribe counter' +
          rangeTrendNote(ix, days, function (d) {
            return A.kindKnown(ix, 'oac', d) ? A.eventsOn(ix, 'oac', d) : null;
          }) +
          storeSplitNote(ix, takenStores),
        split: typeSplit
      })
    ].join('');
  }

  /**
   * Purchases that did not complete, per door and per outcome (POST /ping/ofl).
   *
   * The five outcomes are never pooled into one "incomplete": a cancel is the
   * person closing the store sheet, a failure is the store saying no (with its
   * code), and pending / unstarted / timeout are three different silences. The
   * paywall (`P`) is a door with no `oac` behind it, so it has no rate here,
   * only counts; its denominator is the paywall counter above.
   */
  function renderOfferFailures(days) {
    var host = document.getElementById('pgOfferFails');
    if (!host) return;
    var from = days.length ? days[0] : null, to = days.length ? days[days.length - 1] : null;
    var groups = A.offerFailureBreakdown(pings.report, pingPlatform(), from, to);
    var cov = (pings.report && pings.report.offerFailureCoverage) || null;
    var covNote = !cov ? ''
      : cov.failed ? '<p class="note warn-small">The server\'s read of these rows failed, so this list is unknown, not empty.</p>'
      : cov.truncated && cov.oldestDay && from && from < cov.oldestDay
        ? '<p class="note warn-small">Rows before ' + esc(labelDay(cov.oldestDay)) + ' were not loaded (the server\'s read limit). Unknown, not zero.</p>'
        : '';
    var head = '<div class="sub-head" style="margin-top:16px"><h3>Purchases that did not complete</h3></div>';
    var hint = '<p class="hint" style="margin:8px 0 0">Every buy tap, on an offer card or the paywall, that did not become a ' +
      'subscription, by what happened. <b>Cancelled</b> is the person closing the store sheet, not a failure; ' +
      '<b>failed</b> is the store saying no, with its error code; <b>pending</b> may still clear; <b>unstarted</b> never ' +
      'reached the store; <b>timeout</b> got no answer in two minutes. Counts are buy taps. The paywall has no offer ' +
      'accept to divide by, and its failures were refused by the server until the fix that started storing them, so ' +
      'it has no rows before that.</p>';
    if (!groups.length) {
      host.innerHTML = head + '<p class="note">No incomplete purchases reported in this range.</p>' + covNote + hint;
      return;
    }
    host.innerHTML = head + '<div class="mini-rows">' + groups.map(function (g) {
      var parts = A.OFFER_FAIL_OUTCOMES.filter(function (o) { return g.outcomes[o]; }).map(function (o) {
        return fmtInt(g.outcomes[o]) + ' ' + o;
      });
      var codes = g.codes.slice(0, 3).map(function (c) { return esc(c.code) + ' ' + fmtInt(c.attempts); });
      return '<div><span>' + esc(g.name) + '</span><b>' + fmtInt(g.attempts) + '</b>' +
        '<span class="note">' + parts.join(' · ') +
        (g.installs !== null ? ' · ' + fmtInt(g.installs) + ' install-day' + (g.installs === 1 ? '' : 's') : '') +
        (codes.length ? '<br>top errors: ' + codes.join(', ') : '') + '</span></div>';
    }).join('') + '</div>' + covNote + hint;
  }

  function renderOffers(ix, days) {
    var letters = ['A', 'F', 'H'].filter(function (k) { return A.slotOver(ix, 'osh', days, k) > 0; });
    renderOfferTiles(ix, days);
    renderOfferFailures(days);

    /* WHAT HAPPENED, per day, rather than how many cards were raised. The three
       bands sum to the day's shows, so the stack's height is still the old
       chart's number and the split inside it is the answer — which is the whole
       trade: the offer TYPE moves to the table below, where it can be read
       beside its own outcomes instead of competing with them for the same axis.

       BARS, not the areas this page uses elsewhere. An area says a quantity was
       continuous between two days; offers are a handful of discrete cards on a
       handful of days, and a filled slope between one Tuesday's two and one
       Friday's three draws four days of offers that never existed. */
    var perDay = days.map(function (d) { return A.offerDay(ix, d); });
    drawChart('pgOffers', {
      x: days.map(dayX), stacked: true, height: 240, format: fmtInt, xLabel: 'Day',
      series: OUTCOME.map(function (o) {
        return {
          key: o.key, name: o.name, color: o.color, type: 'bar',
          values: perDay.map(function (r) { return r[o.key]; })
        };
      }),
      emptyText: 'No offers shown in this range.',
      tooltipNote: function (i) {
        if (!perDay[i].known) return 'before the offer counters shipped';
        /* The one caveat this chart cannot draw: an offer raised in the evening
           can be answered after midnight, and that answer lands on the next
           day's bar. Where a day's responses outnumber its shows that has
           demonstrably happened, and its `ignored` is a clamp rather than a
           count — said on the day it applies to rather than buried in the hint,
           since it is the only place the reader would otherwise be misled. */
        return perDay[i].settled ? ''
          : 'more answers than offers on this day — a card raised the evening before, answered after midnight';
      }
    });

    var host = document.getElementById('pgOfferNote');
    var dayHost = document.getElementById('pgOfferDays');
    if (!letters.length) {
      host.innerHTML = '<p class="note" style="margin-top:10px">' +
        (ix.firstDay && ix.firstDay.osh
          ? 'No offer was shown in this range. Both are paced — the annual window opens at 30, 90, 180 and ' +
            '365 days since install, and the founding-member card lives for a single day.'
          : 'The offer counters have not been heard from yet.') + '</p>';
      if (dayHost) dayHost.innerHTML = '';
      return;
    }
    renderOfferDays(dayHost, ix, days);

    host.innerHTML = '<div class="mini-rows">' + letters.map(function (k) {
      var f = A.offerFunnel(ix, days, k);
      /* How many of this offer were RAISED, this range against the one before
         it. On the count, never on the accept rate: an offer shown three times
         and taken once is 33%, and a percentage over three events moves in
         thirty-point jumps that mean nothing. */
      var trend = rangeTrendNote(ix, days, function (d) {
        return A.kindKnown(ix, 'osh', d) ? A.slotOn(ix, 'osh', d, k) : null;
      });
      return '<div><span>' + esc(A.slotName('osh', k)) + '</span><b>' + fmtPct(f.acceptPct) + '</b>' +
        '<span class="note">' + fmtInt(f.accepted) + ' accepted of ' + fmtInt(f.shown) + ' shown' +
        trend + ' · ' + fmtInt(f.dismissed) + ' dismissed · ' + fmtInt(f.ignored) + ' ignored</span></div>';
    }).join('') + '</div>' +
      '<p class="hint" style="margin:8px 0 0"><b>Accepted</b> is a tap on the card\'s buy button, not a ' +
      'completed purchase — compare it with the subscribe counter, and the difference is the store sheet. ' +
      'Ignored is the outcome with no gesture attached to it, and usually the largest.</p>';
  }

  /**
   * One row per day per offer: how many were raised, and what became of them.
   *
   * The chart above pools the two offers so the outcomes have the axis to
   * themselves; this is where the pooling is undone, because the annual card
   * and the founding-member card are aimed at two different people — one whose
   * access lapsed months ago and one who has just been convinced — and a
   * combined accept rate is an average over that gap rather than a fact about
   * either.
   *
   * NO PER-DAY ACCEPT RATE, deliberately, and for the reason the range trend
   * above is on the count: an offer shown three times and taken once is 33%,
   * and a percentage over three events moves in thirty-point jumps that mean
   * nothing. The rates live in the range rows above, over enough cards to be
   * worth a decimal point. This table is counts.
   *
   * Newest day first: the range can be ninety rows long and the day being asked
   * about is almost always the last one.
   *
   * It arrives COLLAPSED, whatever its length. Two offers over a ninety-day
   * range is a couple of hundred rows of mostly ones and zeroes sitting
   * between the reader and the next card, and everything it says in aggregate
   * is already said above it — this is the evidence behind those rows, opened
   * when a number up there needs checking. That is the one difference from the
   * purchase list, which opens on arrival while it is short: a purchase is
   * rare enough that every one of them is worth reading, and an offer shown is
   * not.
   *
   * Its letters are its OWN, not the funnel rows' above: those are the two
   * offers the app raises, and this walks the whole alphabet the route can
   * speak so that a card from a build sending a letter this dashboard does not
   * know still gets a row. Otherwise the rows would silently fail to add up to
   * the chart's bars, which pool every letter.
   */
  /* Which way the disclosure is facing, for this session only — the same call
     `purchaseRowsOpen` makes, and deliberately not in `state`. */
  var offerDaysOpen = false;

  function renderOfferDays(host, ix, days) {
    if (!host) return;
    var letters = A.slotOrder('osh').filter(function (k) {
      return ['osh', 'oac', 'odm'].some(function (kind) { return A.slotOver(ix, kind, days, k) > 0; });
    });
    var rows = [];
    var unsettled = 0;
    days.slice().reverse().forEach(function (d) {
      letters.forEach(function (k) {
        var r = A.offerDay(ix, d, k);
        if (!r.any) return;
        if (!r.settled) unsettled += 1;
        rows.push('<tr><td>' + esc(labelDay(d)) + '</td>' +
          '<td><span class="swatch" style="background:' + OFFER_COLOR[k] + '"></span> ' +
          esc(A.slotName('osh', k)) + '</td>' +
          '<td>' + fmtInt(r.shown) + '</td>' +
          '<td>' + fmtInt(r.accepted) + '</td>' +
          '<td>' + fmtInt(r.dismissed) + '</td>' +
          /* A clamped `ignored` is marked rather than printed flat: on a day
             whose answers outnumbered its shows the subtraction is not a count
             of anything, and 0 there would read as "everybody responded". */
          '<td>' + (r.settled ? fmtInt(r.ignored) : '<span class="na">–</span>') + '</td></tr>');
      });
    });
    if (!rows.length) { host.innerHTML = ''; return; }
    host.innerHTML =
      '<div class="sub-head with-action" style="margin-top:16px"><h3>Day by day, per offer</h3>' +
        '<button class="btn sm" id="pgOfferDaysToggle">' + (offerDaysOpen ? 'Hide' : 'Show') + ' all ' +
          fmtInt(rows.length) + ' ' + (rows.length === 1 ? 'row' : 'rows') + '</button>' +
      '</div>' +
      '<div id="pgOfferDaysTable" class="' + (offerDaysOpen ? '' : 'hidden') + '">' +
      '<div class="table-scroll"><table><thead><tr><th>Day</th><th>Offer</th><th>Shown</th>' +
      '<th>Accepted</th><th>Dismissed</th><th>Ignored</th></tr></thead><tbody>' +
      rows.join('') + '</tbody></table></div>' +
      '<p class="hint" style="margin:8px 0 0">Each row is one offer on one day. <b>Shown</b> is the ' +
      'card being raised; the three columns beside it are what happened to it, and they add back up to ' +
      'it. An outcome is counted on the day the <b>gesture</b> landed, not the day the card was raised — ' +
      'the annual window is 24 hours and the founding-member card lives for a calendar day, so an offer ' +
      'seen in the evening can be answered after midnight and answered on the next row.' +
      (unsettled
        ? ' <b>' + fmtInt(unsettled) + '</b> row' + (unsettled === 1 ? '' : 's') + ' here answered more ' +
          'offers than were raised on the day, which is that crossing happening: ignored is not a count ' +
          'on those and is left blank rather than shown as zero.'
        : '') +
      ' Range totals are above, where the crossings cancel out.</p>' +
      '</div>';

    var btn = document.getElementById('pgOfferDaysToggle');
    if (btn) {
      btn.addEventListener('click', function () {
        offerDaysOpen = document.getElementById('pgOfferDaysTable').classList.contains('hidden');
        renderOfferDays(host, ix, days);
      });
    }
  }

  /* The remaining per-letter routes on one axis. They are drawn together
     because they are all "somebody did a thing today" and are read for shape
     rather than against each other — and separately from the funnels above,
     which ARE read against each other and would be misleading stacked. */
  var EVENT_LINES = [
    { kind: 'see', slot: 'I', name: 'Opened Insights', color: COLOR.s7 },
    { kind: 'see', slot: 'P', name: 'Opened Progress', color: COLOR.s1 },
    /* The locked half of a pacing tap. Its unlocked half is on the usage card
       next door as "Opened the pacing budget", and the two are deliberately not
       on one line: together they are just "somebody tapped the strip", which is
       the one thing about the pacing wall that was never in question. */
    { kind: 'see', slot: 'B', name: 'Pacing budget, locked', color: COLOR.s5 },
    { kind: 'see', slot: 'R', name: 'Opened Report tab', color: COLOR.s6 },
    { kind: 'pot', slot: 'T', name: 'Stand test', color: COLOR.s3 },
    { kind: 'pot', slot: 'E', name: 'POTS episode', color: COLOR.s8 },
    { kind: 'not', slot: 'M', name: 'Reminder on', color: COLOR.s4 },
    { kind: 'not', slot: 'C', name: 'Crash warning on', color: COLOR.s2 },
    { kind: 'not', slot: 'P', name: 'Pacing alerts on', color: COLOR.s6 },
    /* No slot: `rvw` carries no letter, so the line is the route's own daily
       total (a headcount — whole-route cap). It counts the prompt being
       REQUESTED; neither store says whether it was shown, and iOS drops every
       ask past three a year, so this is a ceiling on prompts seen. */
    { kind: 'rvw', slot: null, name: 'Store review asked', color: COLOR.green }
  ];

  /* A line's count on one day: its letter's, or the whole route's for a
     letterless line. */
  function eventLineOn(ix, L, d) {
    return L.slot ? A.slotOn(ix, L.kind, d, L.slot) : A.eventsOn(ix, L.kind, d);
  }

  function renderEvents(ix, days) {
    var lines = EVENT_LINES.map(function (L) {
      return {
        L: L,
        values: days.map(function (d) {
          return A.kindKnown(ix, L.kind, d) ? eventLineOn(ix, L, d) : null;
        }),
        total: days.reduce(function (a, d) {
          return a + (A.kindKnown(ix, L.kind, d) ? eventLineOn(ix, L, d) : 0);
        }, 0)
      };
    });
    /* A line that is flat zero across the whole range is dropped rather than
       drawn: an empty band in a legend reads as "none today" when it means
       "never", and six of them make the two that moved unreadable. */
    var live = lines.filter(function (l) { return l.total > 0; });

    drawChart('pgEvents', {
      x: days.map(dayX), height: 240, format: fmtInt, xLabel: 'Day',
      series: live.map(function (l) {
        return { key: l.L.kind + (l.L.slot || ''), name: l.L.name, color: l.L.color, type: 'line', values: l.values };
      }),
      emptyText: 'No product events in this range.'
    });

    /* Views get a share of actives beside them, because "how many people opened
       Insights" only means something against how many were in the app at all.
       The others are counts: a stand test is an event, not a rate. */
    var last = days[days.length - 1];
    var rows = live.map(function (l) {
      var share = l.L.kind === 'see' ? A.slotShare(ix, 'see', last, l.L.slot) : null;
      return '<div><span>' + esc(l.L.name) + '</span><b>' + fmtInt(l.total) + '</b>' +
        '<span class="note">' +
        (share === null ? 'over ' + days.length + ' day' + (days.length === 1 ? '' : 's')
          : fmtPct(share) + ' of the last day\'s actives') +
        '</span></div>';
    }).join('');

    /* And the error counter, which is not a daily event at all: it fires once
       per install ever, so this is a population and the running total IS the
       number of phones whose FIRST failure landed in this range. It says
       nothing about WHAT — there is no tag in the ping, by design — and that
       is exactly the wall the Failures view exists on the other side of. Kept
       here rather than retired: this is the clean headcount, and the fault log
       next door is grouped by failure, so summing that would count a phone
       once per bug it hit. */
    var err = A.errorInstalls(ix, days);
    var errRow = !err.available ? '' :
      '<div><span>Installs reporting a first failure</span><b>' + fmtInt(err.installs) + '</b>' +
      '<span class="note">once per install, ever · not crashes · what broke is in <b>Failures</b></span></div>';

    document.getElementById('pgEventNote').innerHTML =
      (rows || errRow ? '<div class="mini-rows">' + rows + errRow + '</div>' : '') +
      '<p class="hint" style="margin:8px 0 0">These routes are capped per install per day <b>per line</b>, so ' +
      'each number is a headcount for that one thing and the lines must not be added together. The failure ' +
      'row is different again: once per install <b>ever</b>, so it is a running population of phones that ' +
      'have had a bad time — and because it fires only once, it goes quiet on an install that hiccuped ' +
      'months ago and can never say what broke. <b>What</b> broke is the Failures tab, which is fed by a ' +
      'separate route carrying a tag and a redacted message.</p>';
    loadReviewNotes(false);
  }

  /* ------------------------------------------------ review card, the notes

     What people wrote on the review card when they chose "Send me a note"
     instead of a review (REVIEW_NOTES, POST /ping/rvt). Free text, so it is
     read only through the authenticated API, fetched once on its own and
     listed in full, newest first, under the review-card lines above. Never
     clipped to the range: there are few, and each is worth reading. */
  var reviewNotes = { data: null, status: 'idle' };

  function loadReviewNotes(force) {
    if (reviewNotes.status === 'loading') return;
    if (reviewNotes.data && !force) { renderReviewNotes(); return; }
    reviewNotes.status = 'loading';
    window.Api.call('REVIEW_NOTES').then(function (res) {
      reviewNotes.data = (res && res.rows) || [];
      reviewNotes.status = 'ready';
    }).catch(function () {
      reviewNotes.status = 'error';
    }).then(renderReviewNotes);
  }

  function renderReviewNotes() {
    var host = document.getElementById('pgReviewNotes');
    if (!host) return;
    var head = '<h3 style="margin:16px 0 4px;font-size:13px">Notes instead of a review</h3>';
    if (reviewNotes.status === 'error') {
      host.innerHTML = head + '<p class="note">Could not load the notes.</p>';
      return;
    }
    var rows = (reviewNotes.data || []).filter(function (r) { return !r.dev; });
    if (!rows.length) {
      host.innerHTML = reviewNotes.data ? head + '<p class="note">No typed notes yet. Until the in-app note box, "Send me a note" opened email, so the review card\'s note taps went to your inbox and their text was never stored here.</p>' : '';
      return;
    }
    host.innerHTML = head + '<div class="mini-rows">' + rows.slice(0, 100).map(function (r) {
      var meta = [
        r.at ? labelFull(easternDay(Date.parse(r.at))) : null,
        r.platform === 'I' ? 'iOS' : r.platform === 'A' ? 'Android' : null,
        r.version ? 'v' + r.version : null
      ].filter(Boolean).join(' · ');
      return '<div style="display:block"><span style="white-space:pre-wrap">\u201c' + esc(r.text) + '\u201d</span>' +
        (meta ? '<br><span class="note">' + esc(meta) + '</span>' : '') + '</div>';
    }).join('') + '</div>';
  }

  /* ------------------------------------------------- journal and feature use

     The four routes that say what people DO once they are in: what they log by
     hand (`log`), and what they dig into — Milestones and the protocol (`use`),
     an Insights finding's deep dive (`fnd`), which AI report (`rpt`), plus the
     KIND of HRV reading taken (`rdg`, on the log card) and what the morning
     baseline card got (`mbp`, on the dig card). Two cards,
     because seventeen lines on one axis is a legend, not a chart.

     All four are capped per LETTER, so each line is a headcount for that one
     thing. The number beside each is a share of ACTIVE INSTALL-DAYS over the
     days the route was running: summed letter counts over summed opens. That is
     the right ratio for a per-letter route over a range — "of the days somebody
     was in the app, on how many did they log sleep" — where the last day's share
     alone would be read off a day that is usually still in progress. Days before
     a build carrying the route are unknown and left out of both sums. */
  var LOG_LINES = [
    { kind: 'log', slot: 'S', name: 'Logged sleep', color: COLOR.s1 },
    { kind: 'log', slot: 'A', name: 'Added an activity', color: COLOR.s3 },
    { kind: 'log', slot: 'M', name: 'Logged a med or supplement', color: COLOR.s7 },
    { kind: 'log', slot: 'Y', name: 'Logged a symptom', color: COLOR.s8 },
    { kind: 'log', slot: 'W', name: 'Logged water', color: COLOR.s4 },
    { kind: 'log', slot: 'B', name: 'Logged a bowel movement', color: COLOR.s5 },
    { kind: 'log', slot: 'P', name: 'Logged blood pressure', color: COLOR.s2 },
    { kind: 'log', slot: 'R', name: 'Logged resting heart rate', color: COLOR.s6 },
    { kind: 'rdg', slot: 'M', name: 'Took a morning baseline', color: COLOR.green },
    { kind: 'rdg', slot: 'B', name: 'Took a later baseline', color: COLOR.muted },
    { kind: 'rdg', slot: 'T', name: 'Took a training reading', color: COLOR.red }
  ];
  var DIG_LINES = [
    { kind: 'use', slot: 'M', name: 'Opened Milestones', color: COLOR.s1 },
    { kind: 'use', slot: 'P', name: 'Saved their protocol', color: COLOR.s3 },
    { kind: 'use', slot: 'B', name: 'Opened the pacing budget', color: COLOR.s5 },
    { kind: 'fnd', slot: 'E', name: 'Opened an early signal', color: COLOR.s7 },
    { kind: 'fnd', slot: 'U', name: 'Opened an unconfirmed pattern', color: COLOR.s8 },
    { kind: 'fnd', slot: 'C', name: 'Opened the biggest change', color: COLOR.s5 },
    { kind: 'fnd', slot: 'R', name: 'Opened a correlation', color: COLOR.s6 },
    { kind: 'rpt', slot: 'D', name: 'AI: data for prompt', color: COLOR.s4 },
    { kind: 'rpt', slot: 'H', name: 'AI: full health report', color: COLOR.s2 },
    { kind: 'rpt', slot: 'C', name: 'AI: medical summary for doctor', color: COLOR.green },
    { kind: 'rpt', slot: 'X', name: 'Report tab AI: data for prompt', color: COLOR.s7 },
    { kind: 'rpt', slot: 'F', name: 'Report tab AI: full health report', color: COLOR.s5 },
    { kind: 'rpt', slot: 'M', name: 'Report tab AI: medical summary', color: COLOR.s1 },
    { kind: 'rpt', slot: 'P', name: 'AI: appointment prep', color: COLOR.s3 },
    { kind: 'rpt', slot: 'K', name: 'AI: crash analysis', color: COLOR.s8 },
    { kind: 'rpt', slot: 'I', name: 'AI: impact statement', color: COLOR.s6 },
    { kind: 'rpt', slot: 'Q', name: 'Report tab AI: appointment prep', color: COLOR.s3 },
    { kind: 'rpt', slot: 'L', name: 'Report tab AI: crash analysis', color: COLOR.s8 },
    { kind: 'rpt', slot: 'J', name: 'Report tab AI: impact statement', color: COLOR.s6 },
    { kind: 'rpt', slot: 'A', name: 'PDF made: Autonomic Report', color: COLOR.green },
    { kind: 'rpt', slot: 'S', name: 'PDF made: Stand Test Report', color: COLOR.s2 },
    { kind: 'rpt', slot: 'E', name: 'PDF made: Meds & Activities', color: COLOR.s4 },
    { kind: 'rpt', slot: 'Y', name: 'PDF made: Symptom Report', color: COLOR.s7 },
    { kind: 'mbp', slot: 'S', name: 'Morning card: shown', color: COLOR.muted },
    { kind: 'mbp', slot: 'T', name: 'Morning card: took the reading', color: COLOR.green },
    { kind: 'mbp', slot: 'X', name: 'Morning card: closed', color: COLOR.red },
    { kind: 'stp', slot: 'C', name: 'Strap card: shown (camera)', color: COLOR.muted },
    { kind: 'stp', slot: 'G', name: 'Strap card: shown (Garmin)', color: COLOR.s4 },
    { kind: 'stp', slot: 'T', name: 'Strap card: Amazon tapped', color: COLOR.green },
    /* The review request card. `S` is the denominator the other three are read
       against, and the people who are shown it and do NOTHING are the gap. */
    { kind: 'rvc', slot: 'S', name: 'Review card: shown', color: COLOR.muted },
    { kind: 'rvc', slot: 'R', name: 'Review card: left a review', color: COLOR.green },
    { kind: 'rvc', slot: 'N', name: 'Review card: sent a note', color: COLOR.s3 },
    { kind: 'rvc', slot: 'X', name: 'Review card: dismissed', color: COLOR.red },
    /* "How did you hear about Autonomic?", asked once per install. `S` is the
       denominator; each answer's cohort key (install day + platform) is in the
       raw Pings tab. */
    { kind: 'hdy', slot: 'S', name: 'Heard from: asked', color: COLOR.muted },
    { kind: 'hdy', slot: 'F', name: 'Heard from: Facebook', color: COLOR.s1 },
    { kind: 'hdy', slot: 'A', name: 'Heard from: App Store / Google Play', color: COLOR.s2 },
    { kind: 'hdy', slot: 'G', name: 'Heard from: Google Search', color: COLOR.s3 },
    { kind: 'hdy', slot: 'T', name: 'Heard from: TikTok', color: COLOR.s7 },
    { kind: 'hdy', slot: 'I', name: 'Heard from: Instagram', color: COLOR.s6 },
    { kind: 'hdy', slot: 'E', name: 'Heard from: Reddit', color: COLOR.s8 },
    { kind: 'hdy', slot: 'D', name: 'Heard from: doctor or clinic', color: COLOR.s5 },
    { kind: 'hdy', slot: 'R', name: 'Heard from: a friend', color: COLOR.green },
    { kind: 'hdy', slot: 'O', name: 'Heard from: other', color: COLOR.s4 },
    { kind: 'hdy', slot: 'X', name: 'Heard from: closed', color: COLOR.red },
    /* The cancellation survey: S opened, a reason letter, then what the
       follow-up got them to do. The typed words and device reports are only
       on the authenticated CANCELS action (the phone dashboard lists them). */
    { kind: 'cxl', slot: 'S', name: 'Cancel survey: opened', color: COLOR.muted },
    { kind: 'cxl', slot: 'E', name: 'Cancel: too expensive', color: COLOR.s1 },
    { kind: 'cxl', slot: 'N', name: 'Cancel: not using it', color: COLOR.s2 },
    { kind: 'cxl', slot: 'T', name: 'Cancel: technical issues', color: COLOR.red },
    { kind: 'cxl', slot: 'A', name: 'Cancel: readings not accurate', color: COLOR.s3 },
    { kind: 'cxl', slot: 'M', name: 'Cancel: missing a feature', color: COLOR.s4 },
    { kind: 'cxl', slot: 'O', name: 'Cancel: using another app', color: COLOR.s5 },
    { kind: 'cxl', slot: 'B', name: 'Cancel: feeling better', color: COLOR.green },
    { kind: 'cxl', slot: 'R', name: 'Cancel: other', color: COLOR.s6 },
    { kind: 'cxl', slot: 'W', name: 'Cancel: rather not say', color: COLOR.s7 },
    { kind: 'cxl', slot: 'P', name: 'Cancel survey: promo year tapped', color: COLOR.s8 }
  ];

  function renderSlotLines(ix, days, lines, chartId, noteId, emptyText) {
    var built = lines.map(function (L) {
      var known = days.filter(function (d) { return A.kindKnown(ix, L.kind, d); });
      var active = known.reduce(function (a, d) { return a + A.activeOn(ix, d); }, 0);
      var total = A.slotOver(ix, L.kind, days, L.slot);
      return {
        L: L,
        total: total,
        known: known.length,
        share: active ? (total / active) * 100 : null,
        values: days.map(function (d) {
          return A.kindKnown(ix, L.kind, d) ? A.slotOn(ix, L.kind, d, L.slot) : null;
        })
      };
    });
    /* Flat-zero lines are dropped, the rule `renderEvents` follows: an empty
       band in a legend reads as "none today" when it means "never". */
    var live = built.filter(function (l) { return l.total > 0; });

    drawChart(chartId, {
      x: days.map(dayX), height: 240, format: fmtInt, xLabel: 'Day',
      series: live.map(function (l) {
        return { key: l.L.kind + l.L.slot, name: l.L.name, color: l.L.color, type: 'line', values: l.values };
      }),
      emptyText: emptyText
    });

    var running = built.some(function (l) { return l.known > 0; });
    var rows = live.map(function (l) {
      return '<div><span>' + esc(l.L.name) + '</span><b>' + fmtInt(l.total) + '</b>' +
        '<span class="note">' +
        (l.share === null ? 'over ' + l.known + ' day' + (l.known === 1 ? '' : 's')
          : fmtPct(l.share) + ' of active install-days') +
        '</span></div>';
    }).join('');

    document.getElementById(noteId).innerHTML = rows
      ? '<div class="mini-rows">' + rows + '</div>'
      : '<p class="hint" style="margin:8px 0 0">' +
        (running
          ? 'Nothing counted in this range.'
          : 'No build carrying these counters has pinged in this range yet. Days before one did are unknown, not zero.') +
        '</p>';
  }

  function renderUsage(ix, days) {
    renderSlotLines(ix, days, LOG_LINES, 'pgLogs', 'pgLogNote', 'Nothing logged by hand in this range.');
    renderSlotLines(ix, days, DIG_LINES, 'pgDig', 'pgDigNote', 'Nothing opened in this range.');
  }

  /* ------------------------------------------- 5f. crashes and failures

     The fault reporter, read as a daily count rather than as a crash list.

     WHAT broke is the Failures tab and stays there — this is whether it is
     getting better or worse, which is a question about DAYS, and the reason
     the three baselines live here: a raw "4 crashes" says nothing at all, and
     the same 4 against yesterday's 1, against last Tuesday's 9 and against the
     range's own 2.3 a day is three different stories depending which one you
     read. The weekday baseline is not a nicety here either — the population
     that could crash is the population that opened the app, and that swings by
     a third across the week on its own.

     Both numbers are INSTALL-DAYS, the same unit the Failures tab ranks by: a
     signature is reported at most once per install per Eastern day, so a phone
     in a retry loop is 1 here and its real volume is the occurrences figure in
     the meta line. Mixing the two would let one looping device read as an
     outage. And a crash is counted SEPARATELY rather than inferred from the
     total: it reached the global handler instead of a catch block, so the app
     went down in front of somebody, which is a different severity from a
     health import that quietly did not run. */

  function renderFaultUsage(ix, days, r) {
    var day = ix.last;
    /* A day the fault read never returned is UNKNOWN: `null` drops it from
       every delta and chart rather than counting it as a perfect day. */
    var cov = A.faultCoverage(pings.report, days.length ? days[days.length - 1] : day);
    var gap = faultGap(cov, days);
    var known = function (d) { return A.faultDayKnown(cov, d); };
    var crashOn = function (d) { return known(d) ? A.crashesOn(pings.report, pingPlatform(), d) : null; };
    var faultOn = function (d) { return known(d) ? A.faultsOn(pings.report, pingPlatform(), d) : null; };
    var today = A.faultDay(pings.report, pingPlatform(), day);
    var over = A.faultDaysOver(pings.report, pingPlatform(), days.filter(known));
    var actives = A.activeOn(ix, day);
    var dayKnown = known(day);
    var partial = faultPartialNote(cov, gap);
    var unread = 'not loaded — unknown, not zero';

    /* The store split, always drawn from the day's or range's own map so a
       platform filter narrows it rather than leaving a total under one store's
       name. `U` is only shown when there is one — a build too old to name its
       store is a real population and never folded into either side. */
    function split(map) {
      var out = [
        { name: 'iOS', color: ENTITY.ios, value: fmtInt(map.I || 0) },
        { name: 'Android', color: ENTITY.android, value: fmtInt(map.A || 0) }
      ];
      if (map.U) out.push({ name: 'No store', color: COLOR.muted, value: fmtInt(map.U) });
      return out;
    }

    function timesNote(n, occ) {
      if (!n) return '';
      return fmtInt(occ) + ' time' + (occ === 1 ? '' : 's') + ' · install-days, not phones';
    }

    document.getElementById('pgFaultTiles').innerHTML = [
      !dayKnown ? tile({ label: 'Crashes on ' + labelDay(day), value: NOT_LOADED, meta: unread }) : tile({
        label: 'Crashes on ' + labelDay(day),
        value: fmtInt(today.crashInstalls),
        color: today.crashInstalls ? COLOR.red : COLOR.muted,
        meta: today.crashInstalls
          ? timesNote(today.crashInstalls, today.crashOccurrences) +
            (actives ? ' · ' + fmtPct((today.crashInstalls / actives) * 100) + ' of the ' +
              fmtInt(actives) + ' in the app' : '')
          : 'the app went down for nobody that day',
        split: split(today.crashPlatforms),
        /* More is worse, so the arrow's colour is flipped: a rise here is red
           however green an upward move is everywhere else on this page. */
        invertDelta: true,
        deltas: dayDeltas(day, days, crashOn)
      }),
      !dayKnown ? tile({ label: 'Failures on ' + labelDay(day), value: NOT_LOADED, meta: unread }) : tile({
        label: 'Failures on ' + labelDay(day),
        value: fmtInt(today.installs),
        color: today.installs ? COLOR.gold : COLOR.muted,
        meta: today.installs
          ? timesNote(today.installs, today.occurrences) + ' · ' +
            fmtInt(today.signatures) + ' distinct'
          : 'nothing reported that day',
        split: split(today.platforms),
        invertDelta: true,
        deltas: dayDeltas(day, days, faultOn)
      }),
      gap.all ? tile({ label: 'Crashes in range', value: NOT_LOADED, meta: unread }) : tile({
        label: 'Crashes in range',
        value: fmtInt(over.crashInstalls),
        color: over.crashInstalls ? COLOR.red : COLOR.muted,
        meta: partial + (over.crashInstalls
          ? fmtInt(over.crashOccurrences) + ' time' + (over.crashOccurrences === 1 ? '' : 's') +
            ' over ' + fmtInt(days.length) + ' day' + (days.length === 1 ? '' : 's')
          : 'no uncaught failure in this range'),
        split: split(over.crashPlatforms),
        invertDelta: true,
        delta: rangeDelta(ix, days, crashOn)
      }),
      gap.all ? tile({ label: 'Failures in range', value: NOT_LOADED, meta: unread }) : tile({
        label: 'Failures in range',
        value: fmtInt(over.installs),
        color: over.installs ? COLOR.gold : COLOR.muted,
        meta: partial + (over.installs
          ? fmtInt(over.occurrences) + ' time' + (over.occurrences === 1 ? '' : 's') +
            ' over ' + fmtInt(days.length) + ' day' + (days.length === 1 ? '' : 's')
          : 'nothing reported in this range'),
        split: split(over.platforms),
        invertDelta: true,
        delta: rangeDelta(ix, days, faultOn)
      })
    ].join('');

    var headNote = document.getElementById('pgFaultHeadNote');
    if (headNote) {
      headNote.textContent = gap.some
        ? faultGapText(cov, gap)
        : over.installs
          ? 'Install-days, not phones · what broke is in Failures'
          : 'Nothing reported in this range';
    }

    /* Stacked by store, because a failure on one platform and not the other is
       usually a platform bug and the split is the first thing that says so. A
       day the counter was not running is not drawn as a quiet day: the fault
       table simply has no row for it, which is the same shape as zero here and
       is why the note below states the range it covers. */
    function daily(hostId, pick, empty) {
      var per = days.map(function (d) {
        return known(d) ? A.faultDay(pings.report, pingPlatform(), d)[pick] : null;
      });
      var totals = { I: 0, A: 0, U: 0 };
      per.forEach(function (m) {
        if (!m) return;
        totals.I += m.I || 0; totals.A += m.A || 0; totals.U += m.U || 0;
      });
      var val = function (k) { return function (m) { return m ? m[k] || 0 : null; }; };
      var series = [
        { key: 'I', name: 'iOS', color: ENTITY.ios, type: 'area', values: per.map(val('I')) },
        { key: 'A', name: 'Android', color: ENTITY.android, type: 'area', values: per.map(val('A')) }
      ];
      if (totals.U) {
        series.push({ key: 'U', name: 'No store recorded', color: COLOR.muted, type: 'area',
          values: per.map(val('U')) });
      }
      drawChart(hostId, {
        x: days.map(dayX), stacked: true, height: 240, format: fmtInt, xLabel: 'Day',
        series: series, emptyText: empty,
        /* Against the people who were in the app, because a count of failures
           is not a rate: ten on a day with ten actives is a broken release and
           ten on a day with a thousand is background. */
        tooltipNote: function (i) {
          if (!per[i]) return 'fault data not loaded for this day';
          var act = A.activeOn(ix, days[i]);
          var n = (per[i].I || 0) + (per[i].A || 0) + (per[i].U || 0);
          return act ? fmtPct((n / act) * 100) + ' of the ' + fmtInt(act) + ' in the app'
            : 'nobody opened the app that day';
        }
      });
    }

    daily('pgCrashDaily', 'crashPlatforms', gap.all ? 'Fault data not loaded for this range.' : 'No crashes in this range.');
    daily('pgFaultDaily', 'platforms', gap.all ? 'Fault data not loaded for this range.' : 'No failures reported in this range.');

    /* The one sentence each chart cannot draw: how much of it is one store.
       A split that is 90% Android on an even userbase is the finding, and it
       is stated rather than left to be eyeballed off two bands. */
    function storeNote(hostId, map, noun) {
      var host = document.getElementById(hostId);
      if (!host) return;
      var known = (map.I || 0) + (map.A || 0);
      if (!known) { host.innerHTML = ''; return; }
      var top = (map.I || 0) >= (map.A || 0) ? 'I' : 'A';
      var share = (map[top] / known) * 100;
      host.innerHTML = '<p class="note" style="margin-top:10px">' +
        (share >= 80
          ? '<b>' + fmtPct(share) + '</b> of these ' + noun + ' are on ' +
            (top === 'I' ? 'iOS' : 'Android') + ' alone — worth reading as a platform bug until ' +
            'the store split of the userbase above says otherwise.'
          : 'Split ' + fmtPct(share) + ' / ' + fmtPct(100 - share) + ' between the two stores.') +
        (map.U ? ' ' + fmtInt(map.U) + ' came from builds too old to name a store.' : '') +
        '</p>';
    }

    storeNote('pgCrashNote', over.crashPlatforms, 'crashes');
    storeNote('pgFaultNote', over.platforms, 'failures');
  }

  /* ------------------------------------------------- 5g. tier and build

     Two fields every route carries, so both of these can be read off any
     counter. `kind` is always named at the call site for that reason: a tier
     split off the wrong counter is the easiest mistake here to make and the
     hardest to notice afterwards.

     `?` is drawn, never dropped and never folded into Free. Every ping sent
     before these fields shipped lands there, and a build that could not say
     what it was is not a free user — an adoption or a Pro share computed
     without that band is a share of the builds that can talk. */
  var TIER_COLOR = { P: ENTITY.sales, T: COLOR.gold, F: COLOR.s1, '?': COLOR.muted };

  function renderTierBuild(ix, days) {
    var perDay = days.map(function (d) { return A.tiersOn(ix, d, 'open'); });
    var split = A.tiersOver(ix, days, 'open');
    var keys = A.TIER_ORDER.filter(function (k) { return split[k]; });

    drawChart('pgTiers', {
      x: days.map(dayX), stacked: true, height: 260, format: fmtInt, xLabel: 'Day',
      series: keys.map(function (k) {
        return {
          key: k, name: A.tierName(k), color: TIER_COLOR[k], type: 'area',
          values: perDay.map(function (m) { return m[k] || 0; })
        };
      }),
      emptyText: 'No pings in this range.',
      tooltipNote: function (i) {
        var pro = A.proShare(ix, days[i], 'open');
        return pro === null ? 'no ping that day named a tier' : fmtPct(pro) + ' of the day\'s actives were paid';
      }
    });

    /* The comparison the card exists for: the same split read off three
       different counters. Opens is the population, readings is who measures,
       paywalls is who is being asked — and a Pro share on the paywall row is
       not a curiosity, it is the paywall coming up for somebody who has
       already paid. */
    var last = days[days.length - 1];
    var rows = [
      { label: 'Pro share of actives', kind: 'open' },
      { label: 'Pro share of the people measuring', kind: 'hrv' },
      { label: 'Pro share of the people meeting walls', kind: 'pay' }
    ].map(function (r) {
      var t = A.tiersOver(ix, days, r.kind);
      var named = A.TIER_ORDER.reduce(function (a, k) { return k === '?' ? a : a + (t[k] || 0); }, 0);
      var meta = named
        ? fmtInt(t.P || 0) + ' of ' + fmtInt(named) + ' ping' + (named === 1 ? '' : 's') + ' naming a tier'
        : 'no ping in this range named a tier';
      return '<div><span>' + r.label + '</span><b>' +
        (named ? fmtPct(((t.P || 0) / named) * 100) : '—') + '</b>' +
        '<span class="note">' + meta + '</span></div>';
    }).join('');
    document.getElementById('pgTierNote').innerHTML =
      '<div class="mini-rows">' + rows + '</div>' +
      (A.tierKnown(ix, last, 'open') ? '' :
        '<p class="note" style="margin-top:10px">Nothing in this range names a tier yet. The field ships with a ' +
        'build, so every ping before it says <b>not stated</b> — which is not the same as Free.</p>');

    renderBuilds(ix, days);
  }

  /* Newest build first, so the release being watched keeps the same colour as
     long as it is the newest thing out there. `?` is always muted. */
  var BUILD_RING = [COLOR.s3, COLOR.s1, COLOR.s7, COLOR.s4, COLOR.s2, COLOR.s5, COLOR.s8];

  /* Version adoption. Deliberately a share of EVERY ping including the ones
     that could not name a build: a release that has reached a fifth of the
     userbase reads as a fifth, not as "100% of the builds new enough to say". */
  function renderBuilds(ix, days) {
    var versions = A.versionsOver(ix, days, 'open');
    var perDay = days.map(function (d) { return A.buildsOn(ix, d, 'open'); });
    var pooled = A.buildsOver(ix, days, 'open');
    var total = versions.reduce(function (a, v) { return a + pooled[v].total; }, 0);

    drawChart('pgBuilds', {
      x: days.map(dayX), stacked: true, height: 260, format: fmtInt, xLabel: 'Day',
      series: versions.map(function (v, i) {
        return {
          key: v, name: v === '?' ? 'Not stated' : v,
          color: v === '?' ? COLOR.muted : BUILD_RING[i % BUILD_RING.length], type: 'area',
          values: perDay.map(function (m) { return (m[v] && m[v].total) || 0; })
        };
      }),
      emptyText: 'No pings in this range.'
    });

    /* The same bands as SHARES of each day's own total. Counts alone cannot
       answer "is the release spreading": the stack's height is the day's active
       count, so a new build can be reaching more phones every day and still
       draw a narrower band across a quiet weekend. Shares sum to 100% at every
       day, which makes the climb the only thing moving.

       A day with no ping at all is NULL, not 0 — a gap in the line rather than
       a day on which nobody ran the new build. */
    var dayTotals = perDay.map(function (m) {
      return Object.keys(m).reduce(function (a, v) { return a + (m[v].total || 0); }, 0);
    });
    drawChart('pgBuildShare', {
      x: days.map(dayX), stacked: true, height: 260, format: fmtPct, xLabel: 'Day',
      series: versions.map(function (v, i) {
        return {
          key: v, name: v === '?' ? 'Not stated' : v,
          color: v === '?' ? COLOR.muted : BUILD_RING[i % BUILD_RING.length], type: 'area',
          values: perDay.map(function (m, j) {
            return dayTotals[j] ? (((m[v] && m[v].total) || 0) / dayTotals[j]) * 100 : null;
          })
        };
      }),
      emptyText: 'No pings in this range.',
      tooltipNote: function (i) {
        return dayTotals[i] ? fmtInt(dayTotals[i]) + ' active' : 'no pings this day';
      }
    });

    /* How long the newest build took to get where it is — the one number the
       share chart is read for, stated rather than eyeballed off the curve.
       Measured from the first day it appeared at all, and it says "so far"
       because a release still climbing has no final figure. */
    var newest = versions.filter(function (v) { return v !== '?'; })[0];
    var firstSeen = null, latestShare = null;
    if (newest) {
      perDay.forEach(function (m, j) {
        if (firstSeen === null && m[newest] && m[newest].total > 0) firstSeen = j;
      });
      for (var j = perDay.length - 1; j >= 0; j -= 1) {
        if (dayTotals[j]) {
          latestShare = (((perDay[j][newest] && perDay[j][newest].total) || 0) / dayTotals[j]) * 100;
          break;
        }
      }
    }
    document.getElementById('pgBuildShareNote').innerHTML = !total || !newest ? '' :
      '<p class="note" style="margin-top:10px"><b>' + esc(newest) + '</b> is on ' +
      (latestShare === null ? '—' : fmtPct(latestShare)) + ' of the latest day with pings' +
      (firstSeen === null ? '' :
        ' · first seen ' + esc(labelFull(days[firstSeen])) + ', ' +
        (days.length - firstSeen) + ' day' + (days.length - firstSeen === 1 ? '' : 's') +
        ' ago so far') +
      '.</p>';

    document.getElementById('pgBuildNote').innerHTML = !total ? '' :
      '<p class="note" style="margin-top:10px">' +
      (newest
        ? '<b>' + esc(newest) + '</b> is on ' + fmtPct((pooled[newest].total / total) * 100) +
          ' of the pings in this range'
        : 'No ping in this range named a build') +
      (pooled['?'] ? ' · ' + fmtPct((pooled['?'].total / total) * 100) +
        ' came from builds too old to say' : '') +
      '.</p>';
  }

  /* `rateMeta`'s twin, plus the one thing a reading rate can be short of that a
     retention rate cannot: cohorts whose day N fell before the counter existed.
     They are neither churned nor too young, and calling them either would be a
     claim about people made out of a deploy date. */
  function measureMeta(m) {
    if (!m.available) {
      if (m.blind) return m.blind + ' cohort' + (m.blind === 1 ? '' : 's') + ' predate the reading counter';
      return m.immature ? m.immature + ' cohort' + (m.immature === 1 ? '' : 's') + ' still too young'
        : 'not enough history yet';
    }
    return fmtInt(m.kept) + ' of ' + fmtInt(m.of) + ' installs' +
      (m.immature ? ' · ' + m.immature + ' too young' : '') +
      (m.blind ? ' · ' + m.blind + ' before the counter' : '') +
      (m.small ? ' · <span class="warn-small">small sample</span>' : '');
  }

  /* ------------------------------------------------------ 6b. platforms

     The split the filter bar can only ever show you one side of.

     Deliberately drawn from the UNFILTERED split (`platformsOn`, which counts
     before the filter is applied), because this chart is what the rest of the
     view is a slice of: filtering it would leave one band and nothing to
     compare it against.

     The third band is the one worth understanding. Builds that shipped before
     the ping carried a platform marker send a bare cohort with no letter, and
     they read back as U. Those are real installs whose STORE we failed to
     record — not installs on some third platform — so they are shown as their
     own band here, counted into BOTH platform views everywhere else, and never
     folded into either store. Excluding them instead is what made a dashboard
     whose history predates the marker read as "no pings at all" the moment a
     platform filter was switched on. */
  function renderPingPlatforms(ix, days) {
    var split = days.map(function (d) { return A.platformsOn(ix, d); });
    var totals = { I: 0, A: 0, U: 0 };
    split.forEach(function (p) {
      totals.I += p.I || 0; totals.A += p.A || 0; totals.U += p.U || 0;
    });

    var series = [
      { key: 'I', name: 'iOS', color: ENTITY.ios, type: 'area', values: split.map(function (p) { return p.I || 0; }) },
      { key: 'A', name: 'Android', color: ENTITY.android, type: 'area', values: split.map(function (p) { return p.A || 0; }) }
    ];
    if (totals.U) {
      series.push({ key: 'U', name: 'No store recorded', color: COLOR.muted, type: 'area',
        values: split.map(function (p) { return p.U || 0; }) });
    }

    drawChart('pgPlatforms', {
      x: days.map(dayX), stacked: true, height: 260, format: fmtInt, xLabel: 'Day',
      series: series,
      emptyText: 'No pings in this range.'
    });

    var known = totals.I + totals.A;
    var all = known + totals.U;

    /* How much of the picture can be split at all.
    *
    * This is the number that answers "why is there no Android?", and it has to
    * be stated outright rather than left to be inferred from a grey band. The
    * platform letter arrived in a specific release, so an install that has not
    * updated yet keeps sending pings with no store on them — which means a
    * newly-shipped marker reads exactly like an empty Android userbase, and the
    * two are indistinguishable from the chart alone. Coverage climbing over the
    * following weeks is what tells them apart. */
    var coverage = all ? (known / all) * 100 : null;
    var verdict = coverage === null
      ? 'No pings in this range.'
      : coverage >= 99
        ? 'Effectively every ping in this range names its store, so the split above is the whole picture.'
        : '<b>' + fmtPct(coverage) + ' of pings in this range name a store.</b> The rest come from builds ' +
          'that shipped before the platform marker existed, and they will keep arriving until those installs ' +
          'update. Until this figure climbs, a quiet store here means "not measured yet" rather than ' +
          '"nobody is there" — the two look identical from the chart alone, and only coverage tells them apart.';

    document.getElementById('pgPlatformNote').innerHTML =
      '<div class="mini-rows" style="margin-top:12px">' +
      '<div><span>iOS</span><b>' + fmtInt(totals.I) + '</b><span class="note">' +
        (known ? fmtPct((totals.I / known) * 100) + ' of the pings that named a store' : 'nothing named a store yet') + '</span></div>' +
      '<div><span>Android</span><b>' + fmtInt(totals.A) + '</b><span class="note">' +
        (known ? fmtPct((totals.A / known) * 100) + ' of the pings that named a store' : '') + '</span></div>' +
      (totals.U
        ? '<div><span>No store</span><b>' + fmtInt(totals.U) + '</b><span class="note">pre-marker builds' +
          (ix.platform === 'all' ? ' — store unknown' : ' — counted under Combined only, not in either store\'s slice') +
          '</span></div>'
        : '') +
      '<div><span>Coverage</span><b>' + (coverage === null ? '–' : fmtPct(coverage)) +
        '</b><span class="note">of pings can be attributed to a store</span></div>' +
      '</div>' +
      '<p class="hint" style="margin:10px 0 0">' + verdict + '</p>';
  }

  /* --------------------------------------------------------- 7. weekday */

  function renderPingWeekday(ix, days) {
    var plat = pingPlatform();
    var dl = A.byWeekday(days, function (d) { return dayRec('all', d).downloads; });
    var fresh = A.byWeekday(days, function (d) { return A.newOn(ix, d); });
    var ret = A.byWeekday(days, function (d) { return A.returningOn(ix, d); });
    /* The two purchase measures, side by side on purpose. `buys` is the sales
       ledger — what actually happened, as recorded from the store report — and
       `subs` is the app's own subscribe ping, which fires on the launch AFTER
       the subscription starts. They count the same event at different moments,
       so they should track and never match; charting only one of them is how a
       weekday pattern in the LAG gets read as a weekday pattern in buying.
       The ledger is sliced by the same platform filter the ping index is, or
       the two bars would be answering about different populations. */
    var salesDaily = Sales.dailyTotals(salesList());
    var buys = A.byWeekday(days, function (d) {
      var rec = salesDaily[plat === 'all' ? 'all' : plat][d];
      return rec ? rec.sales : 0;
    });
    var subs = A.byWeekday(days, function (d) { return A.purchasesOn(ix, d); });
    /* Readings alongside first runs and returning, because "which day do people
       measure on" is a different question from "which day do they open the app
       on" and the answer moves the morning-reminder time. Days the counter was
       not running contribute nothing rather than a zero, which is what handing
       `byWeekday` a null does — it skips them and divides by the days it saw. */
    var reads = A.byWeekday(days, function (d) {
      return A.hrvKnown(ix, d) ? A.readingsOn(ix, d) : null;
    });

    drawChart('pgWeekday', {
      x: WD.map(function (w) { return { label: w, full: WD_LONG[WD.indexOf(w)] }; }),
      /* Grouped bars, never a line. On a 7-point axis a line degenerates into
         disconnected dots that are trivial to miss, and every quantity here is
         a count of people — the same kind of thing, so the same kind of mark. */
      series: [
        { key: 'dl', name: 'Store downloads', color: PC.downloads, type: 'bar', values: dl.map(function (s) { return s.avg; }) },
        { key: 'fresh', name: 'First runs', color: PC.fresh, type: 'bar', values: fresh.map(function (s) { return s.avg; }) },
        { key: 'ret', name: 'Returning', color: PC.back, type: 'bar', values: ret.map(function (s) { return s.avg; }) },
        { key: 'reads', name: 'Readings', color: PC.reading, type: 'bar', values: reads.map(function (s) { return s.avg; }) },
        { key: 'buys', name: 'Purchases (ledger)', color: PC.subs, type: 'bar', values: buys.map(function (s) { return s.avg; }) },
        { key: 'subs', name: 'Subscribe pings', color: COLOR.s4, type: 'bar', values: subs.map(function (s) { return s.avg; }) }
      ],
      height: 260, format: function (v) { return v === null ? '–' : v.toFixed(1); }, xLabel: 'Weekday',
      tooltipNote: function (i) { return 'average per ' + WD_LONG[i] + ' over ' + dl[i].days + ' of them'; }
    });

    // The harder question: are midweek installs actually better?
    var d7 = A.retentionByInstallWeekday(ix, ix.cohorts, 7);
    var any = d7.some(function (s) { return s.available; });
    document.getElementById('pgWeekdayRetention').innerHTML = !any
      ? '<p class="hint" style="margin:10px 0 0">No cohort has reached D7 yet, so there is nothing to say about whether install weekday predicts retention.</p>'
      : '<div class="table-scroll" style="margin-top:12px"><table><thead><tr><th>Install weekday</th><th>Installs</th><th>D7 retention</th><th>Cohorts</th></tr></thead><tbody>' +
        d7.map(function (s) {
          return '<tr><td>' + WD_LONG[s.weekday] + '</td><td>' + fmtInt(s.installs) + '</td>' +
            '<td>' + fmtRate(s) + (s.small ? ' <span class="warn-small">small</span>' : '') + '</td>' +
            '<td>' + s.cohorts + (s.immature ? ' <span class="note">(' + s.immature + ' too young)</span>' : '') + '</td></tr>';
        }).join('') + '</tbody></table></div>';
  }

  /* ---------------------------------------------------------- 8. events */

  /**
   * The events editor, which lives under Edit data.
   *
   * Events are RECORDED here and READ on the Timeline — the same split every
   * other collection on this dashboard has, and the reason the list moved off
   * the Timeline: that view is for reading a metric against the flags under it,
   * and a form to fill in is not a thing you read. The analysis half
   * (`renderEventAnalysis`) stayed behind, because comparing the fortnights
   * either side of an event is a reading question.
   */
  function renderEventList() {
    var list = events().slice().reverse();
    var host = document.getElementById('pgEventList');
    if (!host) return;
    host.innerHTML = list.length
      ? '<div class="event-list">' + list.map(function (ev) {
          var cat = A.EVENT_CATEGORIES[ev.category] || {};
          return '<div class="event-row' + (pingUI.event === ev.id ? ' selected' : '') + '" data-id="' + esc(ev.id) + '">' +
            '<span class="event-dot" style="background:' + A.eventColor(ev) + '"></span>' +
            '<span class="event-date">' + esc(labelFull(ev.date)) + '</span>' +
            '<span class="event-title">' + esc(ev.title) + '</span>' +
            '<span class="event-type">' + esc((cat.label || '') + (ev.type ? ' · ' + ev.type : '')) + '</span>' +
            '<span class="event-amount">' + (ev.amount !== undefined ? fmtMoney(ev.amount) : '') + '</span>' +
            '<button class="btn sm" data-edit="' + esc(ev.id) + '">Edit</button>' +
            '</div>';
        }).join('') + '</div>'
      : '<div class="empty">No events recorded yet. Add a store change, a press mention or anything else that might move the numbers, and it is drawn on every calendar chart in the dashboard.</div>';

    /* A row here opens the editor rather than selecting the event for
       comparison: the comparison is drawn on the Timeline, and a selection made
       on a tab that cannot show it would look like nothing happened. */
    host.querySelectorAll('.event-row').forEach(function (row) {
      row.addEventListener('click', function () { openEventForm(row.dataset.id); });
    });
    host.querySelectorAll('[data-edit]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        openEventForm(btn.dataset.edit);
      });
    });
  }

  function openEventForm(id) {
    var ev = id ? eventById(id) : null;
    // Releases come from the app's own log; this dashboard does not own them.
    if (ev && ev.derived) { toast('Releases come from the app\'s release log and are not edited here.'); return; }
    pingUI.editing = id || 'new';
    var host = revealCard(document.getElementById('pgEventForm'));
    host.classList.remove('hidden');

    var catOptions = Object.keys(A.EVENT_CATEGORIES).map(function (k) {
      return '<option value="' + k + '"' + (ev && ev.category === k ? ' selected' : '') + '>' +
        esc(A.EVENT_CATEGORIES[k].label) + '</option>';
    }).join('');

    host.innerHTML =
      '<div class="event-form">' +
      '<div class="field"><label for="evDate">Date</label><input type="date" id="evDate" value="' + esc(ev ? ev.date : asOf()) + '"></div>' +
      '<div class="field"><label for="evCategory">Category</label><select id="evCategory">' + catOptions + '</select></div>' +
      '<div class="field"><label for="evType">Type</label><select id="evType"></select></div>' +
      '<div class="field grow"><label for="evTitle">Title</label><input type="text" id="evTitle" maxlength="200" placeholder="v1.24 — new paywall copy" value="' + esc(ev ? ev.title : '') + '"></div>' +
      '<div class="field"><label for="evAmount">Spend (optional)</label><input type="number" id="evAmount" step="0.01" min="0" value="' + (ev && ev.amount !== undefined ? ev.amount : '') + '"></div>' +
      '<div class="field grow"><label for="evUrl">Link (optional)</label><input type="text" id="evUrl" placeholder="https://" value="' + esc(ev && ev.url ? ev.url : '') + '"></div>' +
      '<div class="field full"><label for="evNote">Notes</label><textarea id="evNote" rows="2" maxlength="2000">' + esc(ev && ev.note ? ev.note : '') + '</textarea></div>' +
      '<div class="event-form-actions">' +
      '<button class="btn primary" id="evSave">' + (ev ? 'Save event' : 'Add event') + '</button>' +
      '<button class="btn" id="evCancel">Cancel</button>' +
      (ev ? '<span class="spacer"></span><button class="btn danger" id="evDelete">Delete</button>' : '') +
      '</div></div>';

    function fillTypes() {
      var cat = A.EVENT_CATEGORIES[document.getElementById('evCategory').value];
      var sel = document.getElementById('evType');
      sel.innerHTML = (cat ? cat.types : []).map(function (t) {
        return '<option value="' + esc(t) + '"' + (ev && ev.type === t ? ' selected' : '') + '>' + esc(t) + '</option>';
      }).join('');
    }
    fillTypes();
    document.getElementById('evCategory').addEventListener('change', fillTypes);

    document.getElementById('evCancel').addEventListener('click', closeEventForm);
    if (ev) {
      document.getElementById('evDelete').addEventListener('click', function () {
        removeEvent(ev.id);
        closeEventForm();
        /* renderAll, not renderTimelineView: the editor lives on Edit data now,
           and drawing a chart into a hidden view measures it at zero width. */
        renderAll();
      });
    }
    document.getElementById('evSave').addEventListener('click', function () {
      var title = document.getElementById('evTitle').value.trim();
      var date = document.getElementById('evDate').value;
      if (!date) { toast('An event needs a date.'); return; }
      if (!title) { toast('An event needs a title.'); return; }
      var amount = document.getElementById('evAmount').value;
      putEvent({
        id: ev ? ev.id : newEventId(),
        date: date,
        category: document.getElementById('evCategory').value,
        type: document.getElementById('evType').value,
        title: title,
        note: document.getElementById('evNote').value.trim(),
        url: document.getElementById('evUrl').value.trim(),
        amount: amount === '' ? undefined : Number(amount)
      });
      closeEventForm();
      renderAll();
    });
    document.getElementById('evTitle').focus();
  }

  function closeEventForm() {
    pingUI.editing = null;
    var host = document.getElementById('pgEventForm');
    host.classList.add('hidden');
    host.innerHTML = '';
  }

  /* ------------------------------------------------- 9. before / after */

  function renderEventAnalysis(ix) {
    var host = document.getElementById('pgEventAnalysis');
    if (!pingUI.event) { host.innerHTML = ''; return; }
    var ev = eventById(pingUI.event);
    if (!ev) { host.innerHTML = ''; return; }

    /* The purchase and money rows read the LEDGER, sliced to the same platform
       the ping index is, so the table cannot compare an iOS release against
       both stores' money. */
    var ba = A.beforeAfter(ix, db.entries, ev, 14,
      Sales.dailyTotals(salesList())[pingPlatform()]);
    var rows = ba.metrics.map(function (m) {
      if (!m.available) {
        return '<tr><td>' + esc(m.label) + '</td><td class="na">–</td><td class="na">–</td>' +
          '<td class="na" colspan="2">not enough mature data on both sides</td></tr>';
      }
      var fmt = m.kind === 'pct' ? fmtPct
        : m.kind === 'money' ? fmtMoney
        : function (v) { return fmtInt(Math.round(v * 10) / 10); };
      var cls = m.delta > 0 ? 'up' : m.delta < 0 ? 'down' : 'flat';
      var deltaTxt = m.kind === 'pct'
        ? (m.delta > 0 ? '+' : '') + m.delta.toFixed(1) + ' pts'
        : m.kind === 'money'
          ? (m.delta > 0 ? '+' : '') + fmtMoney(m.delta)
          : (m.delta > 0 ? '+' : '') + fmtInt(Math.round(m.delta * 10) / 10);
      return '<tr><td>' + esc(m.label) + '</td>' +
        '<td>' + fmt(m.before) + '</td><td>' + fmt(m.after) + '</td>' +
        '<td class="delta ' + cls + '">' + deltaTxt + '</td>' +
        '<td class="' + cls + '">' + (m.relative === null ? '–' : (m.relative > 0 ? '+' : '') + m.relative.toFixed(0) + '%') + '</td></tr>';
    }).join('');

    host.innerHTML =
      '<div class="event-analysis">' +
      '<div class="ea-head"><b>' + esc(ev.title) + '</b> <span class="note">' + esc(labelFull(ev.date)) +
      ' · 14 days either side</span>' +
      '<span class="spacer"></span><button class="btn sm" id="eaClose">Close</button></div>' +
      (ev.note ? '<p class="hint">' + esc(ev.note) + '</p>' : '') +
      '<div class="table-scroll"><table><thead><tr><th>Metric</th><th>Before</th><th>After</th><th>Change</th><th>Relative</th></tr></thead><tbody>' +
      rows + '</tbody></table></div>' +
      '<p class="hint warn-observational">This is a comparison of two windows, not evidence that the event caused anything. ' +
      'Other things moved in the same fortnight. Retention rows only count cohorts old enough for the milestone on both sides, ' +
      'so a recent event will honestly report D14 as unavailable rather than guess.</p>' +
      '</div>';

    document.getElementById('eaClose').addEventListener('click', function () {
      pingUI.event = null;
      renderTimelineView();
    });
  }

  /* ---------------------------------------------------------------- wiring */

  function wirePingView() {
    function segment(id, key, after) {
      var host = document.getElementById(id);
      if (!host) return;
      host.querySelectorAll('button').forEach(function (b) {
        b.addEventListener('click', function () {
          pingUI[key] = b.dataset.v;
          host.querySelectorAll('button').forEach(function (o) {
            o.setAttribute('aria-pressed', o === b ? 'true' : 'false');
          });
          if (after) after();
        });
      });
    }
    segment('pgTlMode', 'tlMode', renderPing);
    segment('pgCurveMode', 'curveMode', renderPing);
    segment('pgPresenceMode', 'presenceMode', renderPing);
    segment('pgTrendAge', 'trendAge', renderPing);
    segment('pgHeatGrain', 'heatGrain', function () { pingUI.cohort = null; renderPing(); });
    segment('tlMetric', 'tlMetric', renderTimelineView);
    segment('pgRawKind', 'rawKind', renderPings);
    segment('fltSort', 'fltSort', renderFaults);

    /* The whole filtered set, never the capped rows the table draws — the cap
       is a rendering budget, and an export that inherited it would be the same
       lie the table's footnote exists to avoid. */
    var slLedgerExport = document.getElementById('slLedgerExport');
    if (slLedgerExport) slLedgerExport.addEventListener('click', function () {
      var ix = salesIndex();
      var r = activeRange();
      var rows = ledgerRows(ix, r);
      if (!rows.length) { toast('Nothing to export yet.'); return; }
      var cols = ['date', 'platform', 'plan', 'price', 'qty', 'bookings', 'mrr',
        'cohort', 'days_to_buy', 'cancelled', 'refunded', 'note'];
      var out = [cols.join(',')];
      rows.forEach(function (s) {
        var age = Sales.cohortDayOf(s);
        out.push(csvLine(cols, {
          date: s.date, platform: s.platform, plan: s.plan,
          price: s.price, qty: s.qty,
          bookings: Sales.bookingsOf(s),
          mrr: Sales.isRecurring(s.plan) && !s.refunded ? Sales.mrrOf(s) * s.qty : '',
          cohort: s.cohort || '', days_to_buy: age === null ? '' : age,
          cancelled: s.cancelled || '', refunded: s.refunded ? 'yes' : '',
          note: s.note || ''
        }));
      });
      download('autonomic-purchases-' + r.from + '-to-' + r.to + '.csv', out.join('\n'), 'text/csv');
    });

    var fltExport = document.getElementById('fltExport');
    if (fltExport) fltExport.addEventListener('click', function () {
      var ix = A.index(pings.report, pingPlatform());
      var rows = faultRows(ix.days && ix.days.length ? pingRange(ix) : null);
      if (!rows.length) { toast('Nothing to export yet.'); return; }
      /* The whole filtered set, never the capped rows the table draws — the cap
         is a rendering budget, and an export that inherited it would be the
         same lie the table's footnote exists to avoid. The message is quoted
         because it is free text; nothing else here can contain a comma. */
      var out = ['message,tag,fatal,install_days,occurrences,days,first_day,last_day,'
        + 'top_build,top_build_share,build_unknown,platforms,tiers'];
      rows.forEach(function (g) {
        var v = A.faultTopVersion(g);
        var split = function (m) {
          return Object.keys(m).sort().map(function (k) { return k + ':' + m[k]; }).join(' ');
        };
        out.push([
          '"' + String(g.msg).replace(/"/g, '""') + '"',
          g.tag, g.fatal ? 'yes' : '', g.installDays, g.occurrences, g.days,
          g.firstDay, g.lastDay,
          v.version || '', v.share === null ? '' : v.share.toFixed(1), v.unknown,
          '"' + split(g.platforms) + '"', '"' + split(g.tiers) + '"'
        ].join(','));
      });
      download('autonomic-failures.csv', out.join('\n'), 'text/csv');
    });

    var rawExport = document.getElementById('pgRawExport');
    if (rawExport) rawExport.addEventListener('click', function () {
      var ix = A.index(pings.report, pingPlatform());
      var rows = rawPingRows(ix.days && ix.days.length ? pingRange(ix) : null);
      if (!rows.length) { toast('Nothing to export yet.'); return; }
      /* The CSV is the WHOLE filtered set, never the capped 500 the table
         draws — the cap is a rendering budget, and an export that silently
         inherited it would be the same lie the table's footnote exists to
         avoid. */
      var out = ['route,arrived,cohort,age_days,platform,sensor,surface,label,tier,key,count'];
      /* `label` carries the plan on the subscription routes (see slotLabel). */
      rows.forEach(function (x) {
        out.push([
          x.kind, x.arrived, x.cohort, x.age,
          A.platformName(x.platform),
          x.method ? A.methodName(x.method) : '',
          x.surface ? A.surfaceName(x.surface) : '',
          x.label || '',
          x.tier ? A.tierName(x.tier) : '',
          x.key, x.count
        ].join(','));
      });
      download('autonomic-pings.csv', out.join('\n'), 'text/csv');
    });

    document.getElementById('pgEventAdd').addEventListener('click', function () {
      if (pingUI.editing) closeEventForm(); else openEventForm(null);
    });

    document.getElementById('pgHeatExport').addEventListener('click', function () {
      var ix = A.index(pings.report, pingPlatform());
      if (!ix.cohorts.length) { toast('Nothing to export yet.'); return; }
      var out = ['cohort,installs,' + A.MILESTONES.map(function (n) { return 'D' + n; }).join(',')];
      var rows = pingUI.heatGrain === 'week'
        ? A.weeklyCohorts(ix, ix.cohorts).map(function (w) { return { key: w.key, size: w.size, cells: A.weekMilestones(ix, w, A.MILESTONES) }; })
        : ix.cohorts.map(function (c) { return { key: c, size: A.cohortSize(ix, c), cells: A.milestoneRow(ix, c, A.MILESTONES) }; });
      rows.forEach(function (row) {
        out.push([row.key, row.size].concat(row.cells.map(function (c) {
          // an immature cell exports as empty, never as 0 — the distinction has
          // to survive leaving the dashboard
          return c.available ? c.pct.toFixed(1) : '';
        })).join(','));
      });
      download('autonomic-cohort-retention.csv', out.join('\n'), 'text/csv');
    });
  }
  /* ----------------------------------------------------- view: timeline */

  /* What we changed, against what happened.
   *
   * Events are recorded here and annotated everywhere; releases are read from
   * the app's own log rather than entered. The metric on the chart is one at a
   * time on purpose — the point is to read a single line against the flags
   * underneath it, not to build a comparison surface. */

  var TL_METRICS = {
    active: { label: 'Daily active', color: PC.active, type: 'bar', fmt: fmtInt,
              of: function (ix, d) { return A.activeOn(ix, d); } },
    returning: { label: 'Returning', color: PC.back, type: 'bar', fmt: fmtInt,
                 of: function (ix, d) { return A.returningOn(ix, d); } },
    fresh: { label: 'First runs', color: PC.fresh, type: 'bar', fmt: fmtInt,
             of: function (ix, d) { return A.newOn(ix, d); } },
    downloads: { label: 'Store downloads', color: PC.downloads, type: 'bar', fmt: fmtInt, store: true,
                 of: function (ix, d) { return dayRec('all', d).downloads; } },
    pageViews: { label: 'Product page views', color: PC.pageViews, type: 'bar', fmt: fmtInt, store: true,
                 of: function (ix, d) { return dayRec('all', d).pageViews; } },
    /* Store sales, not subscribe pings. The ping fires when the app next
       notices an entitlement, which can be a launch or two after the purchase;
       the store's number is the transaction itself, and it is the one to read
       against an ad spot or a release. The ping-derived view lives on App usage,
       where it is being used for a different question (purchase age by cohort). */
    purchases: { label: 'Purchases', color: PC.subs, type: 'bar', fmt: fmtInt, store: true,
                 of: function (ix, d) { return dayRec('all', d).sales; } },
    revenue: { label: 'Revenue', color: ENTITY.revenue, type: 'bar', fmt: fmtMoney, store: true,
               of: function (ix, d) { return dayRec('all', d).revenue; } },
    /* Not a store metric: spend is entered by hand on the Costs tab, so it is
       complete for today in a way downloads never are. */
    spend: { label: 'Spend', color: CS.CATEGORIES.ADS.color, type: 'bar', fmt: fmtMoney,
             of: function (ix, d) { return spendOnDay(d); } }
  };

  /* One expansion of every recurring cost per render, cached on the day set the
     chart asked for — recomputing it inside `of()` would re-expand the whole
     cost list 400 times for one chart. */
  var spendDayCache = { key: '', byDay: {} };
  function primeSpendDays(from, to) {
    var key = from + '|' + to + '|' + revision;
    if (spendDayCache.key === key) return;
    spendDayCache = { key: key, byDay: CS.daily(spendList(), from, to).byDay };
  }
  function spendOnDay(d) { return spendDayCache.byDay[d] || 0; }

  function renderTimelineView() {
    var ix = A.index(pings.report, pingPlatform());
    var m = TL_METRICS[pingUI.tlMetric] || TL_METRICS.active;

    /* The counter and the store cover different spans, so the axis is the union
       of the selected range and whatever data exists, clamped to the store's
       start when the metric is a store one. */
    var sel = activeRange();
    var to = sel.to;
    if (ix.last && ix.last > to) to = ix.last;
    var from = sel.from;
    if (state.range !== 'custom' && state.range !== 'all') {
      from = addDays(to, -((parseInt(state.range, 10) || 30) - 1));
    }
    var days = A.range(from, to);
    primeSpendDays(from, to);
    var marks = marksFor(days);

    drawChart('tlChart', {
      x: days.map(function (d) { return bucketLabel(d, 'day'); }),
      series: [{ key: 'v', name: m.label, color: m.color, type: m.type,
                 values: days.map(function (d) { return m.of(ix, d); }) }],
      height: 340, format: m.fmt, legend: false, xLabel: 'Day',
      marks: marks, onMarkClick: markClickFor(),
      emptyText: 'Nothing recorded in this range yet.',
      tooltipNote: function (i) {
        var d = days[i];
        // Store reporting lands a day late, so the newest columns of a
        // store-sourced metric are incomplete rather than a collapse.
        if (m.store && d > asOf()) return 'store reporting has not landed for this day yet';
        var here = A.eventsBetween(timelineItems(), d, d);
        return here.length ? here.map(function (e) { return e.title; }).join(' · ') : '';
      }
    });

    renderEventAnalysis(ix);
    renderStoreVersions();
    renderReleases();
  }

  /* ------------------------------------------------- what is live in the stores

     Read by the Lambda, not by this page: Apple's lookup endpoint sends no CORS
     headers and Google's listing is an HTML page. `sls/lambdas/api/storeVersions.js`
     holds both, and the whole of the reasoning about how far each can be
     trusted.

     The rule that shapes everything below: **an unreadable version is reported
     as unreadable.** The Android side is a scrape of a page Google never
     promised us, so it will break; the failure mode has to be a sentence
     saying so, never a number left over from the last time it worked. That is
     the one thing this card exists to get right — it is read to answer "did
     the release I cut actually go live", and a stale number answers that
     question incorrectly and with total confidence. */

  var STORE_KEY = KEY + '.stores';
  var stores = { status: 'idle', data: null, error: '' };

  function loadStoreCache() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      var p = JSON.parse(raw);
      if (p && (p.ios || p.android)) { stores.data = p; stores.status = 'ready'; }
    } catch (e) { /* unreadable cache is no cache */ }
  }

  function storeLoad(force) {
    if (stores.status === 'loading') return Promise.resolve();
    /* Once per session unless forced. The cached copy from localStorage does
       NOT count as fetched, so arriving on the Timeline always goes and looks —
       cheaply, since the Lambda answers from its own cache. */
    if (stores.fetched && !force) return Promise.resolve();
    stores.status = 'loading';
    /* `force` is only ever passed by the button on the card. The five-minute
       auto-refresh does not: the Lambda caches for half an hour, and a store
       that publishes a new build a few times a month does not need asking
       every five minutes from every open device. */
    return window.Api.call('STORE_VERSIONS', force ? { force: true } : {}).then(function (res) {
      stores.data = res || null;
      stores.status = 'ready';
      stores.fetched = true;
      stores.error = '';
      try { localStorage.setItem(STORE_KEY, JSON.stringify(res)); } catch (e) { /* ignore */ }
      if (state.view === 'timeline') renderStoreVersions();
    }).catch(function (err) {
      stores.status = 'error';
      stores.error = (err && err.message) || 'Could not reach the stores.';
      if (state.view === 'timeline') renderStoreVersions();
    });
  }

  /** The newest version the app's own release log knows about. */
  function newestRelease() {
    var list = (window.RELEASES || []).slice().sort(function (a, b) {
      return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    });
    return list[list.length - 1] || null;
  }

  /* Version strings compared as numbers, segment by segment, so 1.24.1 is
     newer than 1.9 — which a string comparison gets backwards, and which is
     exactly the pair this app is at. */
  function cmpVersion(a, b) {
    var pa = String(a || '').split('.').map(Number);
    var pb = String(b || '').split('.').map(Number);
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = pa[i] || 0, y = pb[i] || 0;
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }

  /* The release log carries `1.24` where a build carries `1.24.1`, so the
     comparison is "is the store at or past the newest logged version" rather
     than string equality. */
  var STORE_ERRORS = {
    'not-listed': 'Not listed in this store yet.',
    ambiguous: 'The listing page no longer says which value is the version.',
    'not-found': 'Google has changed the listing page — no version could be read from it.',
    unreachable: 'Could not reach the store.',
    unreadable: 'The store answered with something unreadable.',
    http: 'The store refused the request.'
  };

  function storeRowHTML(o) {
    var newest = newestRelease();
    var body;

    if (!o.info) {
      body = '<span class="store-miss">Not checked yet.</span>';
    } else if (o.info.error) {
      body = '<span class="store-miss">' + esc(STORE_ERRORS[o.info.error] || 'Could not read a version.') +
        (o.info.detail ? ' <span class="store-why">' + esc(o.info.detail) + '</span>' : '') + '</span>';
    } else {
      var v = o.info.version;
      var cmp = newest ? cmpVersion(v, newest.version) : 0;
      /* Three states worth telling apart, and the middle one is the reason to
         look: a version BEHIND the log is a release that has not gone live
         (or a rollout still in progress), which is not visible anywhere else
         on this dashboard. */
      var against = !newest ? ''
        : cmp >= 0 ? '<span class="store-ok">current</span>'
        : '<span class="store-behind">v' + esc(newest.version) + ' shipped ' + esc(labelDay(newest.date)) +
          ' and is not live here yet</span>';
      body = '<span class="store-version">v' + esc(v) + '</span>' +
        (o.info.released ? '<span class="store-when">' + esc(labelFull(o.info.released)) + '</span>' : '') +
        against;
    }

    return '<div class="store-row">' +
      '<span class="store-name">' + esc(o.name) + '</span>' +
      body +
      /* The destination is carried as data and applied to `.href` after the
         markup lands, rather than being concatenated into an href attribute.
         Two reasons, and the second is the load-bearing one: the URL comes
         from an external API, so it is checked for an https scheme before it
         becomes a link; and the built page is scanned for RELATIVE src/href
         attributes (tests/master-gate.test.mjs), a rule that exists because a
         relative URL here breaks /master when it is reached without a trailing
         slash — and an href attribute opened in source and closed by a
         concatenation is indistinguishable from a relative one to that
         scanner, which reads the shipped text rather than the rendered DOM. */
      (o.info && o.info.url ? '<a class="store-link" data-url="' + esc(o.info.url) + '" target="_blank" rel="noopener">Open</a>' : '') +
      '</div>';
  }

  function renderStoreVersions() {
    var host = document.getElementById('tlStores');
    if (!host) return;

    var age = document.getElementById('tlStoreAge');
    if (age) {
      age.textContent = !stores.data || !stores.data.at ? ''
        : 'checked ' + relTime(stores.data.at);
    }

    if (!stores.data && stores.status === 'loading') {
      host.innerHTML = '<div class="skel-bar title" style="width:60%"></div>';
      return;
    }
    if (!stores.data && stores.status === 'error') {
      host.innerHTML = '<div class="empty">' + esc(stores.error) + '</div>';
      return;
    }

    var d = stores.data || {};
    host.innerHTML =
      storeRowHTML({ name: 'App Store', info: d.ios }) +
      storeRowHTML({ name: 'Google Play', info: d.android }) +
      /* Said once, under the rows, rather than repeated in the Android row on
         every render: the asymmetry is a property of the two stores, not of
         today's answer. */
      '<p class="note" style="margin:10px 0 0">Apple\'s figure comes from its public lookup API. Google publishes none, so the Play row is read off the listing page — ' +
      '<a href="https://play.google.com/console" target="_blank" rel="noopener">Play Console</a> is the authority when the two disagree.</p>';

    host.querySelectorAll('.store-link[data-url]').forEach(function (a) {
      var url = a.dataset.url || '';
      // Only an absolute https link, because this came off a store's API.
      if (/^https:\/\//.test(url)) a.href = url;
      else a.remove();
    });
  }

  /** "4 minutes ago" — only ever used for how old a store check is. */
  function relTime(ms) {
    var s = Math.max(0, Math.round((Date.now() - Number(ms)) / 1000));
    if (s < 90) return 'just now';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' minute' + (m === 1 ? '' : 's') + ' ago';
    var h = Math.round(m / 60);
    if (h < 36) return h + ' hour' + (h === 1 ? '' : 's') + ' ago';
    return Math.round(h / 24) + ' days ago';
  }

  function renderReleases() {
    var list = releaseEvents().slice().reverse();
    var host = document.getElementById('tlReleases');
    if (!host) return;
    host.innerHTML = list.length
      ? '<div class="event-list">' + list.map(function (r) {
          return '<div class="event-row' + (pingUI.event === r.id ? ' selected' : '') + '" data-id="' + esc(r.id) + '">' +
            '<span class="event-dot" style="background:' + A.eventColor(r) + '"></span>' +
            '<span class="event-date">' + esc(labelFull(r.date)) + '</span>' +
            '<span class="event-title">' + esc(r.title) + '</span>' +
            '<span class="event-type">' + esc((r.note || '').slice(0, 110)) + '</span>' +
            '</div>';
        }).join('') + '</div>'
      : '<div class="empty">No releases found. Run <code>npm run releases</code> in landing/ to read them from the app\'s release log.</div>';

    host.querySelectorAll('.event-row').forEach(function (row) {
      row.addEventListener('click', function () {
        pingUI.event = pingUI.event === row.dataset.id ? null : row.dataset.id;
        renderTimelineView();
      });
    });
  }

  /* ---------------------------------------------------- view: platforms */

  function renderPlatforms() {
    var r = activeRange();
    var ios = summarize('ios', r.from, r.to), and = summarize('android', r.from, r.to);
    var metrics = [
      ['First-time downloads (range)', 'downloads', fmtInt],
      ['Impressions (range)', 'impressions', fmtInt],
      ['Product page views (range)', 'pageViews', fmtInt],
      ['Updates (range)', 'updates', fmtInt],
      ['Store conversion', 'storeConv', fmtPct],
      ['Page-view conversion', 'ppvConv', fmtPct],
      ['Installs (all time)', 'totalInstalls', fmtInt],
      ['Out of trial (all time)', 'outOfTrial', fmtInt],
      ['Paid conversions (all time)', 'totalSales', fmtInt],
      ['Convert rate — past trial', 'convOfOutOfTrial', fmtPct],
      ['Revenue (range)', 'revenue', fmtMoney],
      ['Revenue (all time)', 'totalRevenue', fmtMoney],
      ['Revenue per paying user', 'arppu', fmtMoney],
      ['Revenue per install', 'rpi', fmtMoney]
    ];
    var html = '<table><thead><tr><th>Metric</th>' +
      '<th><span class="swatch" style="background:' + ENTITY.ios + '"></span> iOS</th>' +
      '<th><span class="swatch" style="background:' + ENTITY.android + '"></span> Android</th>' +
      '<th>Combined</th><th>iOS share</th></tr></thead><tbody>';
    metrics.forEach(function (m) {
      var a = ios[m[1]], b = and[m[1]], f = m[2];
      var isRate = f === fmtPct || f === fmtMoney && /per /.test(m[0]);
      var comb = isRate ? null : num(a) + num(b);
      var share = (!isRate && (num(a) + num(b))) ? pctOf(num(a), num(a) + num(b)) : '–';
      html += '<tr><td>' + esc(m[0]) + '</td><td>' + f(a) + '</td><td>' + f(b) + '</td><td>' +
        (comb === null ? '–' : f(comb)) + '</td><td>' + share + '</td></tr>';
    });
    html += '</tbody></table>';
    document.getElementById('pfTable').innerHTML = html;

    var iosRows = buildBuckets('ios', r.from, r.to);
    var andRows = buildBuckets('android', r.from, r.to);
    var x = xAxis(iosRows);
    var specs = [
      { id: 'pfDownloads', title: 'First-time downloads', field: 'downloads', fmt: fmtInt, type: 'line' },
      { id: 'pfWall', title: 'Users finishing the ' + trialDays() + '-day trial', field: 'trialEnd', fmt: fmtInt, type: 'line' },
      { id: 'pfSales', title: 'Paid conversions', field: 'sales', fmt: fmtInt, type: 'bar' },
      { id: 'pfConv', title: 'Cumulative convert rate past the trial', field: 'paidOfTrial', fmt: fmtPct, type: 'line' },
      { id: 'pfRevenue', title: 'Revenue', field: 'revenue', fmt: fmtMoney, type: 'line' },
      { id: 'pfImpr', title: 'Impressions', field: 'impressions', fmt: fmtInt, type: 'line' }
    ];
    var host = document.getElementById('pfCharts');
    host.innerHTML = specs.map(function (sp) {
      return '<div class="card"><header><h2>' + esc(sp.title) + '</h2><span class="spacer"></span>' +
        '<button class="btn sm" data-table-toggle="' + sp.id + '">Table</button></header>' +
        '<div id="' + sp.id + '"></div><div id="' + sp.id + '-table" class="hidden" style="margin-top:12px"></div></div>';
    }).join('');
    specs.forEach(function (sp) {
      var series = [
        mk(iosRows, 'ios', sp.field, 'iOS', ENTITY.ios, sp.type),
        mk(andRows, 'android', sp.field, 'Android', ENTITY.android, sp.type)
      ];
      series.forEach(function (s) { s.format = sp.fmt; });
      drawChart(sp.id, {
        x: x, series: series, height: 240, format: sp.fmt,
        yTickFormat: sp.fmt === fmtPct ? function (v) { return v.toFixed(v < 10 ? 1 : 0) + '%'; } : undefined
      });
    });
  }

  /* ======================================================== sales ledger

     The purchase ledger and the Sales view over it.

     Every number here is arithmetic from sales.js, which is pure and tested;
     this half is entry and rendering. Three things are worth knowing before
     reading on.

     ONE. This view answers a question the rest of the dashboard cannot. Sales
     used to be two columns on a store entry — a count and an amount, summed per
     day — and both of the facts that matter about a subscription are invisible
     in that shape: the PLAN, because an annual sale at 29.99 and a monthly one
     at 4.99 are wildly different recurring revenue, and the BUYER'S INSTALL
     DATE, because "how long after installing did they pay?" is a property of a
     person and a daily total has averaged the people away.

     TWO. Cash and MRR are shown side by side and never blended. `Bookings` is
     money that arrived. `MRR` is the rate the book runs at. A month with one
     annual sale is a record on one and an ordinary month on the other, and both
     readings are true — a single "revenue" number that silently picked one is
     the thing this view exists to stop.

     THREE. What the ledger does not know, it says. Rows migrated from the old
     daily columns carry `plan: 'unknown'`: real money of an unknown term, so
     they sit in bookings and out of MRR, and every tile that is affected
     discloses it rather than quietly shrinking. Same for the days-to-purchase
     histogram, which is drawn only from purchases carrying an install date and
     reports what share of purchases that is. */

  function salesList() { return db.sales || (db.sales = []); }
  function saleById(id) {
    var l = salesList();
    for (var i = 0; i < l.length; i++) if (l[i].id === id) return l[i];
    return null;
  }
  function putSale(rec) {
    var l = salesList(), ex = saleById(rec.id);
    if (ex) Object.assign(ex, rec); else l.push(rec);
    sortSales();
    save(); invalidate();
  }
  function removeSale(id) {
    db.sales = salesList().filter(function (s) { return s.id !== id; });
    save(); invalidate();
  }
  /* Newest first, which is the order the management table reads in and the
     order every other id-keyed collection here is kept in. sales.js re-sorts
     ascending for its own series, so this is presentation only. */
  function sortSales() {
    salesList().sort(function (a, b) {
      return a.date === b.date ? String(b.id).localeCompare(String(a.id)) : (a.date < b.date ? 1 : -1);
    });
  }

  /* The ledger, sliced by the filter bar. `compare` has no single answer, so it
     reads as combined and the plan/platform tables carry the split instead. */
  function salesPlatform() {
    return (state.platform === 'ios' || state.platform === 'android') ? state.platform : 'all';
  }
  function salesIndex() { return Sales.index(salesList(), salesPlatform(), churnList()); }

  /* ------------------------------------------------- the churn ledger

     Churn you cannot attach to a purchase. The stores report it as a number —
     "four cancellations, about $20 a month" — with no way back to which four
     subscriptions ended, and marking `cancelled` on a purchase row needs
     exactly that. So it is a second collection: a date, the MRR that stopped,
     and optionally a count, a plan and a store.

     It moves the RATE and never the CASH. MRR, ARR, the active count, the churn
     rate and every projection built on them net it out from its date forward;
     bookings and recognised revenue do not move, because money that already
     arrived does not un-arrive — that is what `refunded` is for — and there is
     no purchase here whose recognition schedule could be stopped. See rule
     THREE-AND-A-HALF in sales.js. */

  function churnList() { return db.churn || (db.churn = []); }
  function churnById(id) {
    var l = churnList();
    for (var i = 0; i < l.length; i++) if (l[i].id === id) return l[i];
    return null;
  }
  function putChurn(rec) {
    var l = churnList(), ex = churnById(rec.id);
    if (ex) Object.assign(ex, rec); else l.push(rec);
    sortChurn();
    save(); invalidate();
  }
  function removeChurn(id) {
    db.churn = churnList().filter(function (c) { return c.id !== id; });
    save(); invalidate();
  }
  function sortChurn() {
    churnList().sort(function (a, b) {
      return a.date === b.date ? String(b.id).localeCompare(String(a.id)) : (a.date < b.date ? 1 : -1);
    });
  }

  /**
   * The one-shot migration out of the old daily columns.
   *
   * Guarded by `settings.salesMigrated`, and it must stay guarded: running it
   * twice would double every historical sale, and the entries it reads from are
   * rewritten in the same pass so a second run would find nothing to migrate
   * only by luck. It runs after load AND after a hydrate, because the server's
   * copy is what a second browser sees first and it may still be carrying the
   * old shape.
   *
   * Nothing is invented. Each (date, platform) with a count or an amount
   * becomes one row of `plan: 'unknown'` holding the count as `qty` and the
   * average price — which is the whole of what the old shape knew. The plan and
   * the buyer's install date were never recorded, so they are absent rather
   * than guessed, and the view says how much of its history that leaves
   * unclassified.
   */
  function migrateSales() {
    if (db.settings.salesMigrated) return 0;
    var rows = Sales.migrateEntries(db.entries, function (date, platform) {
      return 'sale-legacy-' + date + '-' + (platform || 'ios');
    });
    /* An id already in the ledger means a previous attempt got as far as
       writing rows but not as far as stamping the flag. Skip those rather than
       adding a second copy. */
    var have = {};
    salesList().forEach(function (s) { have[s.id] = true; });
    rows = rows.filter(function (r) { return !have[r.id]; });
    rows.forEach(function (r) { salesList().push(r); });

    db.entries.forEach(function (e) {
      if (!e) return;
      delete e.sales;
      delete e.revenue;
    });
    db.settings.salesMigrated = true;
    sortSales();
    save(); invalidate();
    return rows.length;
  }

  /* ---------------------------------------------------------- view: sales */

  /* Plan colours come from sales.js so the legend, the mix table and the stacked
     areas cannot disagree about which green is annual. */
  function planColor(k) { return (Sales.PLANS[k] || {}).color || COLOR.muted; }
  function planLabel(k) { return (Sales.PLANS[k] || {}).label || k; }

  /* --------------------------------------------------- renewals, per store

     The ledger holds first payments only; renewals are derived (see
     `Sales.renewals`). They are built from one index PER STORE, so churn filed
     against iOS scales only iOS renewals rather than being spread across both.
     Churn that names no store cannot be placed and so is not taken off this
     schedule — `unplacedChurn` is how much that is, for the views to say. */

  function storeIndexes() {
    var keys = salesPlatform() === 'all' ? ['ios', 'android'] : [salesPlatform()];
    var out = {};
    keys.forEach(function (k) { out[k] = Sales.index(salesList(), k, churnList()); });
    return out;
  }
  function storeRenewals(from, to) {
    var sx = storeIndexes(), list = [];
    Object.keys(sx).forEach(function (k) { list = list.concat(Sales.renewals(sx[k], from, to)); });
    return list.sort(function (a, b) { return a.date === b.date ? a.id.localeCompare(b.id) : a.date.localeCompare(b.date); });
  }
  function unplacedChurn() {
    if (salesPlatform() !== 'all') return 0;
    return Sales.normalizeChurnAll(churnList()).reduce(function (t, c) { return t + (c.platform ? 0 : c.mrr); }, 0);
  }
  /* Renewals only count as revenue once they can have been charged, so the
     split never reaches past today. */
  function storeRevenue(ix, from, to) {
    var end = to < today() ? to : today();
    return Sales.revenueSplit(ix, from, to, end, end >= from ? storeRenewals(from, end) : []);
  }
  function lastOfMonth(d) { var p = parseISO(monthStart(d)); p.setMonth(p.getMonth() + 1); p.setDate(0); return toISO(p); }
  function afterCut(v) { return v * (1 - storeCut() / 100); }

  var salesUI = { horizon: '90' };

  function renderSales() {
    var ix = salesIndex();
    var r = activeRange();
    var prevTo = addDays(r.from, -1);
    var prevFrom = addDays(prevTo, -diffDays(r.from, r.to));
    /* The same rule the Overview sets, restated here because the flag is shared
       and defaults to true: a delta against a window that predates the first
       purchase is not a comparison, it is division by whatever happened to be
       there. Landing straight on this tab without visiting the Overview first
       would otherwise show one. */
    deltaOK = ix.first !== null && prevFrom >= ix.first;
    var s = Sales.summarize(ix, r.from, r.to);
    var prev = Sales.summarize(ix, prevFrom, prevTo);
    var rv = storeRevenue(ix, r.from, r.to);
    var prevRv = storeRevenue(ix, prevFrom, prevTo);

    document.getElementById('slScope').textContent =
      labelFull(r.from) + ' → ' + labelFull(r.to) +
      (ix.platform === 'all' ? '' : ' · ' + PLATFORMS[ix.platform]);

    renderSalesTiles(ix, s, prev, r, rv, prevRv);
    renderMrrNow(ix);
    renderThisMonth(ix);
    renderUpcoming(ix);
    renderMrrChart(ix, r);
    renderChurnChart(ix, r, s);
    renderNewSubs(ix, r);
    renderBookingsChart(ix, r);
    renderPurchaseAges(ix, r);
    renderInstallCohorts(ix);
    renderPlanMix(s);
    renderSalesLedger(ix, r);
  }

  /* ------------------------------------------------------- the ledger

     Every purchase in the range, unaggregated.

     Everything above this on the tab is a grouping of these rows, and grouping
     is where a single refund, a cancellation two days after the sale, or an
     annual plan bought on the last day of the month stops being visible. This
     is the ledger those numbers came from, so a figure that looks wrong can be
     read back to the row that made it — which is why it carries every field a
     row holds rather than the four a sales table usually shows.

     It reads the same index the charts do, so the store filter and the date
     range apply exactly as they do above and there is no second definition of
     "in range" to drift. Editing is deliberately NOT here: purchases are owned
     by the form under Edit data, and two places to change one row is how a
     ledger stops agreeing with itself. */

  var LEDGER_MAX_ROWS = 500;

  function ledgerRows(ix, r) {
    return ix.rows.filter(function (s) {
      return s.date >= r.from && s.date <= r.to;
    }).slice().reverse();
  }

  function renderSalesLedger(ix, r) {
    var host = document.getElementById('slLedger');
    if (!host) return;
    var rows = ledgerRows(ix, r);
    var count = document.getElementById('slLedgerCount');
    if (count) {
      count.textContent = rows.length
        ? fmtInt(rows.length) + ' purchase' + (rows.length === 1 ? '' : 's')
        : '';
    }
    if (!rows.length) {
      host.innerHTML = '<div class="empty">No purchases in this range. Widen the dates, or add one under Edit data.</div>';
      return;
    }

    var shown = rows.slice(0, LEDGER_MAX_ROWS);
    host.innerHTML = '<table><thead><tr>' +
      '<th>Date</th><th>Store</th><th>Plan</th>' +
      '<th class="money">Price</th><th class="money">Count</th>' +
      '<th class="money">Bookings</th><th class="money">MRR</th>' +
      '<th>Installed</th><th class="money">Days to buy</th>' +
      '<th>Status</th><th>Note</th>' +
      '</tr></thead><tbody>' +
      shown.map(function (s) {
        var age = Sales.cohortDayOf(s);
        /* Three states, and they are not the same thing. A refund took the
           money back, so its bookings are zero and it never reached MRR; a
           cancellation kept the money and stopped the recurrence on its own
           date; a live row is one nothing has happened to, which on this
           ledger is an assumption rather than something a store told us. */
        var status = s.refunded ? '<span class="pill red">refunded</span>'
          : s.cancelled ? '<span class="pill warn">cancelled</span> <span class="note">' + esc(labelDay(s.cancelled)) + '</span>'
          : !Sales.isRecurring(s.plan) ? '<span class="note">one-off</span>'
          : Sales.isLiveOn(s, r.to) ? '<span class="pill green">live</span>'
          : '<span class="note">ended</span>';
        return '<tr>' +
          '<td>' + esc(labelFull(s.date)) + '</td>' +
          '<td><span class="pill ' + s.platform + '">' + PLATFORMS[s.platform] + '</span></td>' +
          '<td><span class="swatch" style="background:' + planColor(s.plan) + '"></span> ' + esc(planLabel(s.plan)) + '</td>' +
          '<td class="money">' + fmtMoney(s.price) + '</td>' +
          '<td class="money">' + fmtInt(s.qty) + '</td>' +
          '<td class="money">' + fmtMoney(Sales.bookingsOf(s)) + '</td>' +
          '<td class="money">' + (Sales.isRecurring(s.plan) && !s.refunded
            ? fmtMoney(Sales.mrrOf(s) * s.qty) : '<span class="na">–</span>') + '</td>' +
          '<td>' + (s.cohort ? esc(labelDay(s.cohort)) : '<span class="na">–</span>') + '</td>' +
          '<td class="money">' + (age === null ? '<span class="na">–</span>' : fmtInt(age) + 'd') + '</td>' +
          '<td>' + status + '</td>' +
          '<td>' + (s.note ? esc(s.note) : '<span class="na">–</span>') + '</td>' +
          '</tr>';
      }).join('') + '</tbody></table>' +
      (rows.length > shown.length
        ? '<p class="hint">Showing the newest ' + fmtInt(shown.length) + ' of ' + fmtInt(rows.length) +
          ' — the export carries all of them.</p>'
        : '');
  }

  function renderSalesTiles(ix, s, prev, r, rv, prevRv) {
    var unknownNote = s.activeByPlan.unknown.count
      ? ' · ' + fmtInt(s.activeByPlan.unknown.count) + ' unclassified sales carry no term and are not in it'
      : '';
    var churnNote = s.churnedMrr
      ? fmtMoney(s.churnedMrr) + ' churned in range'
      : 'nothing cancelled or churned — MRR assumes every subscription still runs';
    /* The estimate has outrun the ledger. Said on the tile itself rather than
       only in the export, because a floored book is a number you would
       otherwise read as a real one. */
    if (s.churnFloored) {
      churnNote = 'churn entered exceeds the book — MRR floored at zero, check the ledger';
    }
    /* A store filter drops churn rows that name no store, and the figure under
       that store's name is then not the whole of the churn. Say so where the
       number is, not in a footnote. */
    var dropped = ix.churnUnattributed || { count: 0, mrr: 0 };
    var churnScope = dropped.count
      ? ' · ' + fmtMoney(dropped.mrr) + ' of churn names no store and is left out of this filter'
      : '';

    document.getElementById('slTiles').innerHTML = [
      tile({
        label: 'MRR on ' + labelDay(r.to), color: ENTITY.revenue, value: fmtMoney(s.mrr),
        meta: churnNote + unknownNote + churnScope,
        split: [
          { name: 'Monthly', color: planColor('monthly'), value: fmtMoney(s.activeByPlan.monthly.mrr) },
          { name: 'Annual', color: planColor('annual'), value: fmtMoney(s.activeByPlan.annual.mrr) }
        ]
      }),
      tile({
        /* Full size, matching MRR. `smallValue` marks a SECONDARY figure — a
           rate, a per-unit derivation, texture rather than headline — and ARR
           is neither: it is MRR annualised, the same quantity on a different
           clock. Rendering it one step smaller than the number it is twelve
           times made it read as the lesser of the two, which is the opposite of
           true and the first thing anyone noticed about this strip. The rule
           for the rest of the tiles below: the five that say how big the book
           is are full size, the three that describe its texture are small. */
        label: 'ARR', color: ENTITY.revenue, value: fmtMoney(s.arr),
        meta: 'MRR × 12, at the rate the book runs at today'
      }),
      tile({
        /* New AND renewals. The ledger only ever held first payments, so this
           tile used to be new money alone and read a steady book of renewing
           subscribers as a quiet month. Renewals are estimated (a live
           subscription is charged again each term) and the meta says so. */
        label: 'Revenue in range', color: ENTITY.sales, value: fmtMoney(rv.total),
        delta: pctDelta(rv.total, prevRv.total),
        meta: (rv.total
          ? fmtPct(rv.renewalPct) + ' from renewals · '
          : '') + fmtMoney(afterCut(rv.total)) + ' after the ' + storeCut() + '% store cut' +
          (rv.renewalCount ? ' · ' + fmtInt(rv.renewalCount) + ' renewal' + (rv.renewalCount === 1 ? '' : 's') +
            ' estimated from the ledger, assuming every subscription not marked cancelled renewed' : ''),
        split: [
          { name: 'New', color: ENTITY.sales, value: fmtMoney(rv.fresh) + ' · ' + (rv.total ? fmtPct((rv.fresh / rv.total) * 100) : '–') },
          { name: 'Renewals', color: planColor('annual'), value: fmtMoney(rv.renewals) + ' · ' + (rv.total ? fmtPct(rv.renewalPct) : '–') }
        ]
      }),
      tile({
        label: 'New MRR in range', color: planColor('monthly'), value: fmtMoney(s.newMrr),
        delta: pctDelta(s.newMrr, prev.newMrr),
        meta: s.annualMrrShare === null ? 'nothing recurring sold in range'
          : fmtPct(s.annualMrrShare) + ' of it from annual plans'
      }),
      tile({
        label: 'Active subscriptions', color: ENTITY.trialEnd, value: fmtInt(s.active),
        meta: 'recurring plans live on ' + labelDay(r.to) + ' · ' + fmtInt(s.units) + ' sold in range' +
          /* The plan split below is drawn from the purchase rows and so is
             GROSS. An unattached churn row names no subscription, so it cannot
             be taken off a plan's headcount — it comes off the total and the
             split is labelled rather than silently made not to add up. */
          (s.activeChurned ? ' · ' + fmtInt(s.activeChurned) + ' churned off unattached, so the split below is before that' : '') +
          (s.activeOther ? ' · ' + fmtInt(s.activeOther) + ' lifetime or unclassified purchases are not subscriptions and sit outside this' : ''),
        split: Sales.PLAN_KEYS.filter(function (k) { return s.activeByPlan[k].count; }).map(function (k) {
          return { name: planLabel(k), color: planColor(k), value: fmtInt(s.activeByPlan[k].count) };
        })
      }),
      tile({
        /* Churn's own tile, and it is a full-size one: it is the number the
           book's direction turns on, and it was invisible in this dashboard
           until there was somewhere to type it. Net new MRR is what the reader
           actually wants — new minus churned — so it leads the meta line. */
        label: 'Churned MRR in range', color: ENTITY.wallHit,
        value: s.churnedMrr ? fmtMoney(s.churnedMrr) : '–',
        delta: pctDelta(s.churnedMrr, prev.churnedMrr), invertDelta: true,
        meta: s.churnedMrr
          ? fmtMoney(s.newMrr - s.churnedMrr) + ' net new MRR after it' +
            (s.churnedUnits ? ' · ' + fmtInt(s.churnedUnits) + ' subscription' + (s.churnedUnits === 1 ? '' : 's') + ' lost' : '') +
            (s.unattachedMrr && s.cancelledMrr
              ? ' · ' + fmtMoney(s.cancelledMrr) + ' from cancellations you can point at, ' + fmtMoney(s.unattachedMrr) + ' unattached'
              : s.unattachedMrr ? ' · all of it unattached — entered as a total, not per subscription'
              : ' · all of it from purchases marked cancelled')
          : 'nothing cancelled and no churn entered in this range',
        split: (s.cancelledMrr && s.unattachedMrr) ? [
          { name: 'Cancellations', color: planColor('monthly'), value: fmtMoney(s.cancelledMrr) },
          { name: 'Unattached', color: COLOR.muted, value: fmtMoney(s.unattachedMrr) }
        ] : null
      }),
      tile({
        label: 'Average price', value: s.arpu === null ? '–' : fmtMoney(s.arpu), smallValue: true,
        meta: 'per purchase in range, across every plan'
      }),
      tile({
        label: 'Annual share', color: planColor('annual'),
        value: s.annualUnitShare === null ? '–' : fmtPct(s.annualUnitShare), smallValue: true,
        meta: 'of the recurring plans sold in range, by count'
      }),
      tile({
        label: 'Refunds in range', color: ENTITY.wallHit,
        value: s.refundedCount ? fmtMoney(s.refunds) : '–', smallValue: true,
        meta: s.refundedCount ? fmtInt(s.refundedCount) + ' refunded, removed from every figure here'
          : 'nothing marked refunded'
      })
    ].join('');
  }

  /* MRR over time, stacked by plan. Stacked rather than grouped because the
     parts genuinely sum to the whole — that is what MRR is — and the reader's
     question is how much of the total is the annual base. */
  function renderMrrChart(ix, r) {
    var rows = Sales.mrrSeries(ix, r.from, r.to);
    drawChart('slMrr', {
      x: rows.map(function (m) { return dayX(m.date); }),
      stacked: true, height: 300, format: fmtMoney, xLabel: 'Day',
      yTickFormat: moneyTick,
      series: [
        { key: 'monthly', name: 'Monthly plans', color: planColor('monthly'), type: 'area',
          values: rows.map(function (m) { return m.monthly; }) },
        { key: 'annual', name: 'Annual plans', color: planColor('annual'), type: 'area',
          values: rows.map(function (m) { return m.annual; }) }
      ].concat(
        /* The book BEFORE unattached churn, as a dashed line over the stack.
           Only drawn when there is churn to see, because on a book with none it
           would sit exactly on the total and read as a second series that does
           not exist. The gap between the line and the top of the stack is what
           the churn ledger is costing, which is the one thing a stacked area
           cannot show by itself. */
        rows.some(function (m) { return m.churned > 0; }) ? [{
          key: 'gross', name: 'Before churn', color: COLOR.muted, type: 'line', dashed: true,
          values: rows.map(function (m) { return m.gross; })
        }] : []
      ),
      emptyText: 'No subscriptions on the books in this range yet.'
    });
  }

  /* Churned MRR per day — cancellations you can point at and unattached rows,
     stacked, because the two genuinely sum to the churn and the reader's
     question is how much of it is an estimate. The card hides itself on a book
     that has never churned rather than showing an empty plot: a flat zero line
     reads as a measurement, and until something is entered here there is
     nothing measured at all. */
  function renderChurnChart(ix, r, s) {
    var card = document.getElementById('slChurnCard');
    var everChurned = (ix.churn || []).length ||
      ix.rows.some(function (row) { return row.cancelled && !row.refunded; });
    if (card) card.classList.toggle('hidden', !everChurned);
    if (!everChurned) return;

    var rows = Sales.churnSeries(ix, r.from, r.to);
    drawChart('slChurn', {
      x: rows.map(function (m) { return dayX(m.date); }),
      stacked: true, height: 240, format: fmtMoney, xLabel: 'Day',
      yTickFormat: moneyTick,
      series: [
        { key: 'cancelled', name: 'Cancellations', color: planColor('monthly'), type: 'bar',
          values: rows.map(function (m) { return m.cancelled; }) },
        { key: 'unattached', name: 'Unattached churn', color: COLOR.red, type: 'bar',
          values: rows.map(function (m) { return m.unattached; }) }
      ],
      emptyText: 'Nothing churned in this range.'
    });

    var meta = document.getElementById('slChurnMeta');
    if (!meta) return;
    var parts = [];
    parts.push(fmtMoney(s.churnedMrr) + ' of MRR left the book in this range against ' +
      fmtMoney(s.newMrr) + ' that joined it, so net new MRR is <b>' + fmtMoney(s.newMrr - s.churnedMrr) + '</b>.');
    if (s.churnedUnits) {
      parts.push(fmtInt(s.churnedUnits) + ' subscription' + (s.churnedUnits === 1 ? '' : 's') +
        ' ended' + (s.unattachedMrr && !s.churnUnitsKnown
          ? ', all of them from purchases you marked cancelled — the unattached rows named a dollar figure and no count'
          : '') + '.');
    } else if (s.unattachedMrr) {
      parts.push('No count was entered with the unattached rows, so the active-subscription figure above is unchanged by them. Only the money is.');
    }
    if (s.churnDrag) {
      parts.push('All time, unattached churn is holding the book ' + fmtMoney(s.churnDrag) +
        ' below what the purchase ledger alone would say (' + fmtMoney(s.grossMrr) + ').');
    }
    if (s.churnFloored) {
      parts.push('<b>The churn entered is worth more than the ledger holds</b>, so MRR is floored at zero rather than shown negative. Either purchases are missing or an estimate is too high.');
    }
    meta.innerHTML = '<p class="hint" style="margin:10px 0 0">' + parts.join(' ') + '</p>';
  }

  /* New purchases per bucket, GROUPED by plan rather than stacked: the question
     here is which plan people are choosing, which is a comparison between the
     bars and not a total. */
  function renderNewSubs(ix, r) {
    var grain = state.grain === 'day' ? 'day' : state.grain;
    var buckets = bareBuckets(r.from, r.to, grain);
    var counts = buckets.map(function (b) {
      var acc = { monthly: 0, annual: 0, lifetime: 0, unknown: 0 };
      ix.rows.forEach(function (row) {
        if (row.date >= b.start && row.date <= b.end && !row.refunded) acc[row.plan] += row.qty;
      });
      return acc;
    });
    var live = Sales.PLAN_KEYS.filter(function (k) {
      return counts.some(function (c) { return c[k] > 0; });
    });
    drawChart('slNew', {
      x: xAxis(buckets, grain), height: 260, format: fmtInt, xLabel: 'Purchases',
      series: (live.length ? live : ['monthly', 'annual']).map(function (k) {
        return { key: k, name: planLabel(k), color: planColor(k), type: 'bar',
          values: counts.map(function (c) { return c[k]; }) };
      }),
      emptyText: 'No purchases in this range.'
    });
  }

  /**
   * Bookings against recognised revenue, per month.
   *
   * The gap between the two lines IS the annual book: cash lands the day the
   * plan is bought and the revenue it represents belongs to the twelve months
   * after. Reading either one alone is how an annual-heavy month gets called a
   * record or a collapse depending on which number happened to be on screen.
   */
  function renderBookingsChart(ix, r) {
    var rows = Sales.monthlyRevenue(ix, r.from, r.to, r.to < today() ? r.to : today());
    drawChart('slBookings', {
      x: rows.map(function (m) { return bucketLabel(m.key, 'month'); }),
      height: 280, format: fmtMoney, xLabel: 'Month', yTickFormat: moneyTick,
      series: [
        { key: 'bookings', name: 'New purchases', color: ENTITY.sales, type: 'bar',
          values: rows.map(function (m) { return m.bookings; }) },
        { key: 'renewals', name: 'Renewals (estimated)', color: planColor('annual'), type: 'bar',
          values: rows.map(function (m) { return m.renewals; }) },
        { key: 'recognised', name: 'Recognised revenue', color: ENTITY.downloads, type: 'line',
          values: rows.map(function (m) { return m.recognised + m.renewalsRecognised; }) }
      ],
      emptyText: 'No purchases in this range.'
    });
  }

  /**
   * Days from install to purchase.
   *
   * Drawn only from purchases that carry an install date — see rule FOUR in
   * sales.js — so the hint under it says what share of purchases that is. A
   * histogram over a third of the sales is a real answer about a third of the
   * sales, and the one thing it must not do is look like an answer about all of
   * them.
   */
  function renderPurchaseAges(ix, r) {
    var ages = Sales.purchaseAges(ix, r.from, r.to);
    var live = Sales.PLAN_KEYS.filter(function (k) {
      return ages.buckets.some(function (b) { return b[k] > 0; });
    });
    drawChart('slAges', {
      x: ages.buckets.map(function (b) { return { label: b.label, full: b.label + ' after installing' }; }),
      stacked: true, height: 260, format: fmtInt, xLabel: 'Days from install to purchase',
      series: (live.length ? live : ['monthly', 'annual']).map(function (k) {
        return { key: k, name: planLabel(k), color: planColor(k), type: 'bar',
          values: ages.buckets.map(function (b) { return b[k]; }) };
      }),
      emptyText: 'No purchase yet carries the buyer’s install date.',
      guides: [{ index: 3, label: 'wall', color: COLOR.red }],
      tooltipNote: function (i) {
        var b = ages.buckets[i];
        return ages.total ? pctOf(b.count, ages.total) + ' of the purchases this is drawn from' : '';
      }
    });

    var byPlan = Sales.ageByPlan(ix, r.from, r.to).filter(function (p) { return p.n; });
    document.getElementById('slAgeMeta').innerHTML = !ages.total
      ? '<p class="hint" style="margin:10px 0 0">Add the buyer’s install date to a purchase and it appears here. Nothing else in the dashboard can supply it — a ping carries a cohort but no identity, so it can never be matched to a sale.</p>'
      : '<div class="mini-rows">' +
        '<div><span>Median</span><b>' + ages.median + ' days</b><span class="note">the typical buyer’s decision</span></div>' +
        byPlan.map(function (p) {
          return '<div><span>' + esc(p.label) + '</span><b>' + p.median + ' days</b>' +
            '<span class="note">from ' + fmtInt(p.n) + ' purchase' + (p.n === 1 ? '' : 's') + '</span></div>';
        }).join('') +
        '<div><span>Coverage</span><b>' + fmtPct(ages.coverage) + '</b><span class="note">' +
          fmtInt(ages.total) + ' of ' + fmtInt(ages.total + ages.withoutCohort) +
          ' purchases carry an install date</span></div>' +
        '</div>';
  }

  /**
   * Which intake actually paid — purchases grouped by the buyer's INSTALL
   * month, not the month the money landed.
   *
   * A young cohort has not finished buying, so its row is not comparable to a
   * mature one and the table says how old each is rather than leaving the
   * reader to work out that last month's zero is not a failure yet.
   */
  function renderInstallCohorts(ix) {
    var rows = Sales.byInstallMonth(ix, asOf());
    var host = document.getElementById('slCohorts');
    if (!rows.length) {
      host.innerHTML = '<div class="empty">No purchase yet carries the buyer’s install date, so there is nothing to group by intake.</div>';
      drawChart('slCohortChart', { x: [], series: [], emptyText: 'Waiting for a purchase with an install date.' });
      return;
    }
    drawChart('slCohortChart', {
      x: rows.map(function (m) { return bucketLabel(m.key, 'month'); }),
      stacked: true, height: 240, format: fmtInt, xLabel: 'Install month',
      series: ['monthly', 'annual', 'lifetime', 'unknown'].filter(function (k) {
        return rows.some(function (m) { return m[k] > 0; });
      }).map(function (k) {
        return { key: k, name: planLabel(k), color: planColor(k), type: 'bar',
          values: rows.map(function (m) { return m[k]; }) };
      })
    });
    host.innerHTML = '<div class="table-scroll"><table><thead><tr>' +
      '<th>Install month</th><th>Purchases</th><th>Bookings</th><th>MRR</th><th>Maturity</th>' +
      '</tr></thead><tbody>' +
      rows.slice().reverse().map(function (m) {
        var young = m.maturityDays !== null && m.maturityDays < 60;
        return '<tr><td>' + bucketLabel(m.key, 'month').full + '</td>' +
          '<td>' + fmtInt(m.count) + '</td>' +
          '<td>' + fmtMoney(m.bookings) + '</td>' +
          '<td>' + fmtMoney(m.mrr) + '</td>' +
          '<td>' + (m.maturityDays === null ? '–' : fmtInt(m.maturityDays) + ' days' +
            (young ? ' <span class="warn-small">still buying</span>' : '')) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  /* ------------------------------------------------- MRR today, by store

     The book as it stands today, not at the end of the selected range: this is
     the "what is the business running at" card, and it is always today. Cells
     come from per-store indexes so a store's own churn lands on that store;
     churn that names no store is its own reconciling row so the grid still sums
     to the total MRR the other tiles show. */
  function renderMrrNow(ix) {
    var host = document.getElementById('slMrrNow');
    if (!host) return;
    var day = today();
    var sx = storeIndexes();
    var keys = Object.keys(sx);
    var cells = {}, sum = { monthly: 0, annual: 0, total: 0 };
    keys.forEach(function (k) {
      var b = Sales.mrrOn(sx[k], day);
      /* Unclassified-plan churn spills onto whichever plan can absorb it, so
         the two recurring plans are what is left; their sum is the store MRR. */
      cells[k] = { monthly: b.byPlan.monthly, annual: b.byPlan.annual, total: b.byPlan.monthly + b.byPlan.annual };
      sum.monthly += cells[k].monthly; sum.annual += cells[k].annual; sum.total += cells[k].total;
    });
    var book = Sales.mrrOn(ix, day);
    var unplaced = Math.max(0, sum.total - book.mrr);
    var total = book.mrr;
    document.getElementById('slMrrNowDay').textContent = 'as of ' + labelFull(day);

    if (!total && !sum.total) {
      host.innerHTML = '<div class="empty">No recurring subscriptions on the books today.</div>';
      return;
    }
    var mShare = sum.total ? (sum.monthly / sum.total) * 100 : 0;
    function pctCell(v, of) { return of ? '<span class="note">' + fmtPct((v / of) * 100) + '</span>' : ''; }
    host.innerHTML =
      '<div class="rev-figs">' +
        '<div><span class="label">MRR</span><b>' + fmtMoney(total) + '</b><span class="note">' + fmtMoney(afterCut(total)) + ' after the store cut</span></div>' +
        '<div><span class="label"><span class="swatch" style="background:' + planColor('monthly') + '"></span>From monthly</span><b>' + fmtMoney(sum.monthly) + '</b><span class="note">' + fmtPct(mShare) + '</span></div>' +
        '<div><span class="label"><span class="swatch" style="background:' + planColor('annual') + '"></span>From annual</span><b>' + fmtMoney(sum.annual) + '</b><span class="note">' + fmtPct(100 - mShare) + ' · a twelfth of each yearly price</span></div>' +
        '<div><span class="label">ARR</span><b>' + fmtMoney(total * 12) + '</b><span class="note">MRR × 12</span></div>' +
      '</div>' +
      '<div class="mixbar" aria-hidden="true">' +
        '<i style="width:' + mShare.toFixed(2) + '%;background:' + planColor('monthly') + '"></i>' +
        '<i style="width:' + (100 - mShare).toFixed(2) + '%;background:' + planColor('annual') + '"></i>' +
      '</div>' +
      '<div class="table-scroll"><table><thead><tr>' +
        '<th>Store</th><th class="money">Monthly</th><th class="money">Annual</th><th class="money">MRR</th><th class="money">Share</th>' +
      '</tr></thead><tbody>' +
      keys.map(function (k) {
        var c = cells[k];
        return '<tr><td><span class="pill ' + k + '">' + PLATFORMS[k] + '</span></td>' +
          '<td class="money">' + fmtMoney(c.monthly) + ' ' + pctCell(c.monthly, c.total) + '</td>' +
          '<td class="money">' + fmtMoney(c.annual) + ' ' + pctCell(c.annual, c.total) + '</td>' +
          '<td class="money"><b>' + fmtMoney(c.total) + '</b></td>' +
          '<td class="money">' + (sum.total ? fmtPct((c.total / sum.total) * 100) : '–') + '</td></tr>';
      }).join('') +
      (unplaced > 0.005
        ? '<tr><td><span class="note">Churn with no store</span></td><td></td><td></td>' +
          '<td class="money">-' + fmtMoney(unplaced) + '</td><td></td></tr>'
        : '') +
      (keys.length > 1
        ? '<tr class="total"><td><b>Total</b></td>' +
          '<td class="money">' + fmtMoney(sum.monthly) + '</td>' +
          '<td class="money">' + fmtMoney(sum.annual) + '</td>' +
          '<td class="money"><b>' + fmtMoney(total) + '</b></td><td></td></tr>'
        : '') +
      '</tbody></table></div>' +
      (unplaced > 0.005
        ? '<p class="hint" style="margin:10px 0 0">' + fmtMoney(unplaced) + ' of churn was entered without a store, so it comes off the total but cannot be taken off either store. The per-store and per-plan figures are before it.</p>'
        : '');
  }

  /* ---------------------------------------------- this month's recurring

     Every renewal due in the current calendar month, split into what has
     already fallen due and what is still to come. Renewals only — new
     purchases are not recurring revenue until they renew — with this month's
     new money so far shown beside it rather than folded in. */
  function renderThisMonth(ix) {
    var host = document.getElementById('slThisMonth');
    if (!host) return;
    var day = today(), from = monthStart(day), to = lastOfMonth(day);
    document.getElementById('slThisMonthDay').textContent = labelMonth(from);
    var list = storeRenewals(from, to);
    var done = Sales.renewalTotals(list.filter(function (x) { return x.date <= day; }));
    var due = Sales.renewalTotals(list.filter(function (x) { return x.date > day; }));
    var all = Sales.renewalTotals(list);
    var fresh = Sales.summarize(ix, from, day);
    var keys = Object.keys(storeIndexes());

    host.innerHTML =
      '<div class="rev-figs">' +
        '<div><span class="label">Expected renewals</span><b>' + fmtMoney(all.total) + '</b><span class="note">' + fmtInt(all.count) + ' charge' + (all.count === 1 ? '' : 's') + ' · ' + fmtMoney(afterCut(all.total)) + ' after the cut</span></div>' +
        '<div><span class="label">Renewed so far</span><b>' + fmtMoney(done.total) + '</b><span class="note">' + fmtInt(done.count) + ' through ' + labelDay(day) + '</span></div>' +
        '<div><span class="label">Still due</span><b>' + fmtMoney(due.total) + '</b><span class="note">' + fmtInt(due.count) + ' by ' + labelDay(to) + '</span></div>' +
        '<div><span class="label">New so far</span><b>' + fmtMoney(fresh.bookings) + '</b><span class="note">' + fmtInt(fresh.units) + ' first payment' + (fresh.units === 1 ? '' : 's') + ', not recurring yet</span></div>' +
      '</div>' +
      (all.count ? renewalGrid(keys, all, done, due) : '<div class="empty">No renewals fall due this month.</div>') +
      renewalCaveat();
  }

  /** Store × plan, with an optional collected/due pair. */
  function renewalGrid(keys, all, done, due) {
    var split = !!done;
    return '<div class="table-scroll"><table><thead><tr>' +
      '<th>Store</th><th class="money">Monthly</th><th class="money">Annual</th>' +
      (split ? '<th class="money">Renewed</th><th class="money">Still due</th>' : '') +
      '<th class="money">Total</th></tr></thead><tbody>' +
      keys.map(function (k) {
        var c = all.cells[k];
        function cell(x) { return fmtMoney(x.amount) + (x.count ? ' <span class="note">×' + fmtInt(x.count) + '</span>' : ''); }
        return '<tr><td><span class="pill ' + k + '">' + PLATFORMS[k] + '</span></td>' +
          '<td class="money">' + cell(c.monthly) + '</td>' +
          '<td class="money">' + cell(c.annual) + '</td>' +
          (split ? '<td class="money">' + fmtMoney(done.byPlatform[k].amount) + '</td>' +
            '<td class="money">' + fmtMoney(due.byPlatform[k].amount) + '</td>' : '') +
          '<td class="money"><b>' + fmtMoney(all.byPlatform[k].amount) + '</b></td></tr>';
      }).join('') +
      (keys.length > 1
        ? '<tr class="total"><td><b>Total</b></td>' +
          '<td class="money">' + fmtMoney(all.byPlan.monthly.amount) + '</td>' +
          '<td class="money">' + fmtMoney(all.byPlan.annual.amount) + '</td>' +
          (split ? '<td class="money">' + fmtMoney(done.total) + '</td><td class="money">' + fmtMoney(due.total) + '</td>' : '') +
          '<td class="money"><b>' + fmtMoney(all.total) + '</b></td></tr>'
        : '') +
      '</tbody></table></div>';
  }

  function renewalCaveat() {
    var u = unplacedChurn();
    return '<p class="hint" style="margin:10px 0 0">Estimated: every subscription not marked cancelled is assumed to renew on the same day each month (monthly) or on its anniversary (annual), at the price it was bought at. Churn you entered scales its own store’s renewals down.' +
      (u ? ' ' + fmtMoney(u) + '/mo of churn names no store and is not taken off this schedule.' : '') + '</p>';
  }

  /* -------------------------------------------------- upcoming renewals */
  function renderUpcoming(ix) {
    var host = document.getElementById('slUpcoming');
    if (!host) return;
    var days = +salesUI.horizon;
    var from = addDays(today(), 1), to = addDays(today(), days);
    var list = storeRenewals(from, to);
    var t = Sales.renewalTotals(list);
    var keys = Object.keys(storeIndexes());
    var grain = days <= 31 ? 'day' : days <= 120 ? 'week' : 'month';
    var buckets = bareBuckets(from, to, grain);
    var per = buckets.map(function (b) {
      var acc = { monthly: 0, annual: 0, ios: 0, android: 0 };
      list.forEach(function (x) {
        if (x.date < b.start || x.date > b.end) return;
        acc[x.plan] += x.amount; acc[x.platform] += x.amount;
      });
      return acc;
    });
    drawChart('slUpcomingChart', {
      x: xAxis(buckets, grain), stacked: true, height: 240, format: fmtMoney,
      xLabel: grain === 'day' ? 'Day' : grain === 'week' ? 'Week' : 'Month', yTickFormat: moneyTick,
      series: ['monthly', 'annual'].map(function (k) {
        return { key: k, name: planLabel(k) + ' renewals', color: planColor(k), type: 'bar',
          values: per.map(function (c) { return c[k]; }) };
      }),
      tooltipNote: keys.length > 1 ? function (i) {
        return 'iOS ' + fmtMoney(per[i].ios) + ' · Android ' + fmtMoney(per[i].android);
      } : undefined,
      emptyText: 'No renewals fall due in this window.'
    });

    var next = list.slice(0, 12);
    host.innerHTML =
      '<div class="rev-figs">' +
        '<div><span class="label">Due in the next ' + (days === 365 ? '12 months' : days + ' days') + '</span><b>' + fmtMoney(t.total) + '</b><span class="note">' + fmtInt(t.count) + ' charge' + (t.count === 1 ? '' : 's') + ' · ' + fmtMoney(afterCut(t.total)) + ' after the cut</span></div>' +
        keys.map(function (k) {
          return '<div><span class="label"><span class="swatch" style="background:' + ENTITY[k] + '"></span>' + PLATFORMS[k] + '</span><b>' + fmtMoney(t.byPlatform[k].amount) + '</b><span class="note">' + (t.total ? fmtPct((t.byPlatform[k].amount / t.total) * 100) : '–') + '</span></div>';
        }).join('') +
        ['monthly', 'annual'].map(function (k) {
          return '<div><span class="label"><span class="swatch" style="background:' + planColor(k) + '"></span>' + planLabel(k) + '</span><b>' + fmtMoney(t.byPlan[k].amount) + '</b><span class="note">' + fmtInt(t.byPlan[k].count) + ' charge' + (t.byPlan[k].count === 1 ? '' : 's') + '</span></div>';
        }).join('') +
      '</div>' +
      (t.count ? renewalGrid(keys, t) : '') +
      (next.length
        ? '<h3 class="subhead">Next renewals</h3><div class="table-scroll"><table><thead><tr>' +
          '<th>Due</th><th>Store</th><th>Plan</th><th class="money">Amount</th><th class="money">Renewal</th>' +
          '</tr></thead><tbody>' +
          next.map(function (x) {
            return '<tr><td>' + esc(labelFull(x.date)) + '</td>' +
              '<td><span class="pill ' + x.platform + '">' + PLATFORMS[x.platform] + '</span></td>' +
              '<td><span class="swatch" style="background:' + planColor(x.plan) + '"></span> ' + esc(planLabel(x.plan)) + '</td>' +
              '<td class="money">' + fmtMoney(x.amount) + '</td>' +
              '<td class="money">#' + fmtInt(x.n) + '</td></tr>';
          }).join('') + '</tbody></table></div>' +
          (list.length > next.length ? '<p class="hint">The next ' + next.length + ' of ' + fmtInt(list.length) + '.</p>' : '')
        : '') +
      renewalCaveat();
  }

  function renderPlanMix(s) {
    var total = s.bookings || 0;
    document.getElementById('slMix').innerHTML =
      '<div class="table-scroll"><table><thead><tr>' +
      '<th>Plan</th><th>Purchases</th><th>Bookings</th><th>Share of bookings</th><th>New MRR</th><th>Live now</th>' +
      '</tr></thead><tbody>' +
      Sales.PLAN_KEYS.filter(function (k) { return s.byPlan[k].units || s.activeByPlan[k].count; })
        .map(function (k) {
          var p = s.byPlan[k];
          return '<tr><td><span class="swatch" style="background:' + planColor(k) + '"></span> ' + esc(planLabel(k)) + '</td>' +
            '<td>' + fmtInt(p.units) + '</td>' +
            '<td>' + fmtMoney(p.bookings) + '</td>' +
            '<td>' + (total ? fmtPct((p.bookings / total) * 100) : '–') + '</td>' +
            '<td>' + (Sales.isRecurring(k) ? fmtMoney(p.mrr) : '<span class="note">no term</span>') + '</td>' +
            '<td>' + fmtInt(s.activeByPlan[k].count) + '</td></tr>';
        }).join('') +
      '</tbody></table></div>' +
      (s.unknownCount
        ? '<p class="hint" style="margin:10px 0 0">' + fmtInt(s.unknownCount) + ' unclassified purchase' +
          (s.unknownCount === 1 ? '' : 's') + ' worth ' + fmtMoney(s.unknownBookings) +
          ' came from the old daily sales columns, which recorded no plan. They count as revenue and as conversions everywhere, and they are left out of MRR because nothing recorded the term — set a plan on them under Edit data and they join it.</p>'
        : '');
  }

  /* ------------------------------------------------- sales entry (Edit data)

     The form stays open with the last purchase's plan, price and platform
     pre-filled rather than resetting to blank. Entering sales is a batch job —
     you sit down with the store report and type six of them — and a form that
     clears its plan and price between rows makes you re-choose the same two
     answers every time. */

  var lastSale = null;

  /* A purchase drafted from a `sub` ping on the Pings tab (`recordSaleFromPing`).
     It survives re-renders of this view until it is saved or cancelled, since
     the Data view repaints the form on every renderAll and a draft that vanished
     on the next refresh would have you retyping it. */
  var salePrefill = null;

  function renderSaleEntry() {
    renderSaleForm(null);
    renderSaleTable();
    renderChurnEntry();
  }

  function saleFormDefaults() {
    return lastSale || { platform: 'ios', plan: 'monthly', price: '' };
  }

  function renderSaleForm(id) {
    var host = document.getElementById('slSaleForm');
    if (!host) return;
    var sale = id ? saleById(id) : null;
    var pre = sale ? null : salePrefill;
    var d = sale || pre || saleFormDefaults();
    var plans = Sales.PLAN_KEYS.map(function (k) {
      return '<option value="' + k + '"' + (d.plan === k ? ' selected' : '') + '>' + esc(planLabel(k)) + '</option>';
    }).join('');
    var plats = [['ios', 'iOS'], ['android', 'Android']].map(function (p) {
      return '<option value="' + p[0] + '"' + (d.platform === p[0] ? ' selected' : '') + '>' + p[1] + '</option>';
    }).join('');

    host.innerHTML = (pre ? '<p class="hint" id="slPrefillNote" style="margin:0 0 10px">' + pre.hint + '</p>' : '') +
      '<div class="event-form">' +
      '<div class="field"><label for="slDate">Purchase date</label>' +
        '<input type="date" id="slDate" value="' + esc(sale ? sale.date : pre ? pre.date : today()) + '"></div>' +
      '<div class="field"><label for="slPlatform">Store</label><select id="slPlatform">' + plats + '</select></div>' +
      '<div class="field"><label for="slPlan">Plan</label><select id="slPlan">' + plans + '</select></div>' +
      '<div class="field"><label for="slPrice">Price paid</label>' +
        '<input type="number" id="slPrice" min="0" step="0.01" placeholder="0.00" value="' +
        esc(sale ? sale.price : pre ? '' : (d.price === '' ? '' : d.price)) + '"></div>' +
      '<div class="field"><label for="slQty">Count</label>' +
        '<input type="number" id="slQty" min="1" step="1" value="' + esc(sale ? sale.qty : 1) + '"></div>' +
      '<div class="field"><label for="slCohort">Install date (optional)</label>' +
        '<input type="date" id="slCohort" value="' + esc(sale && sale.cohort ? sale.cohort : pre ? pre.cohort : '') + '"></div>' +
      '<div class="field"><label for="slCancelled">Cancelled on (optional)</label>' +
        '<input type="date" id="slCancelled" value="' + esc(sale && sale.cancelled ? sale.cancelled : '') + '"></div>' +
      '<div class="field"><label for="slRefunded">Refunded</label>' +
        '<select id="slRefunded"><option value="">No</option><option value="1"' +
        (sale && sale.refunded ? ' selected' : '') + '>Yes — remove from every money figure</option></select></div>' +
      '<div class="field grow"><label for="slNote">Note</label>' +
        '<input type="text" id="slNote" maxlength="200" value="' + esc(sale && sale.note ? sale.note : pre ? pre.note : '') + '"></div>' +
      '<div class="event-form-actions">' +
      '<button class="btn primary" id="slSave">' + (sale ? 'Save purchase' : 'Add purchase') + '</button>' +
      (pre ? '<button class="btn" id="slCancelPrefill">Cancel</button>' : '') +
      (sale ? '<button class="btn" id="slCancelEdit">Cancel</button>' +
        '<span class="spacer"></span><button class="btn danger" id="slDelete">Delete</button>' : '') +
      '</div>' +
      '<p class="note" id="slFormHint" style="margin:0"></p>' +
      '</div>';

    /* The count field is the migration's shape, not a shape you should be
       entering new sales in: a row of four buyers cannot carry one install
       date, so the cohort input disables itself the moment the count leaves 1
       rather than accepting a value the ledger would then drop. */
    var qty = document.getElementById('slQty');
    var cohort = document.getElementById('slCohort');
    function syncQty() {
      var many = (+qty.value || 1) > 1;
      cohort.disabled = many;
      if (many) cohort.value = '';
      document.getElementById('slFormHint').textContent = many
        ? 'A row of more than one purchase has no single buyer, so it carries no install date and stays out of the days-to-purchase chart.'
        : '';
    }
    qty.addEventListener('input', syncQty);
    syncQty();

    if (pre) {
      document.getElementById('slCancelPrefill').addEventListener('click', function () {
        salePrefill = null;
        renderSaleForm(null);
      });
    }

    if (sale) {
      document.getElementById('slCancelEdit').addEventListener('click', function () { renderSaleForm(null); });
      document.getElementById('slDelete').addEventListener('click', function () {
        if (!confirm('Delete the ' + fmtMoney(sale.price) + ' purchase on ' + labelFull(sale.date) + '?')) return;
        removeSale(sale.id);
        renderSaleEntry();
        renderAll();
        toast('Purchase deleted.');
      });
    }

    document.getElementById('slSave').addEventListener('click', function () {
      var date = document.getElementById('slDate').value;
      var price = document.getElementById('slPrice').value;
      if (!date) { toast('A purchase needs a date.'); return; }
      if (price === '' || !isFinite(+price)) { toast('A purchase needs a price — enter 0 for a free conversion.'); return; }
      var n = Math.max(1, Math.round(+document.getElementById('slQty').value || 1));
      var cohortVal = document.getElementById('slCohort').value;
      var cancelledVal = document.getElementById('slCancelled').value;
      if (cohortVal && cohortVal > date) { toast('The install date is after the purchase date.'); return; }
      if (cancelledVal && cancelledVal < date) { toast('The cancellation is before the purchase.'); return; }

      var rec = {
        id: sale ? sale.id : newId('sale'),
        date: date,
        platform: document.getElementById('slPlatform').value,
        plan: document.getElementById('slPlan').value,
        price: +price,
        qty: n,
        cohort: (n === 1 && cohortVal) ? cohortVal : undefined,
        cancelled: cancelledVal || undefined,
        refunded: !!document.getElementById('slRefunded').value,
        note: document.getElementById('slNote').value.trim() || undefined,
        /* The ping a draft came from rides on the purchase for good, and an
           edit keeps it, so that ping row stays Recorded. */
        ping: sale ? sale.ping : pre ? pre.ping : undefined
      };
      putSale(rec);
      if (!sale) salePrefill = null;
      lastSale = { platform: rec.platform, plan: rec.plan, price: rec.price };
      renderSaleEntry();
      renderAll();
      toast(sale ? 'Purchase saved.' : 'Purchase added.');
    });
  }

  function renderSaleTable() {
    var list = salesList();
    var host = document.getElementById('slSaleTable');
    if (!host) return;
    document.getElementById('slSaleCount').textContent = list.length
      ? list.length + ' purchase' + (list.length === 1 ? '' : 's') + ' on record' : '';
    if (!list.length) {
      host.innerHTML = '<div class="empty">No purchases recorded yet. Add one above, or paste a batch.</div>';
      return;
    }
    host.innerHTML = '<table><thead><tr><th>Date</th><th>Store</th><th>Plan</th>' +
      '<th class="money">Price</th><th class="money">Count</th><th class="money">MRR</th>' +
      '<th>Installed</th><th>Age</th><th>Status</th><th></th></tr></thead><tbody>' +
      list.map(function (raw) {
        var s = Sales.normalize(raw);
        if (!s) return '';
        var age = Sales.cohortDayOf(s);
        var status = s.refunded ? '<span class="pill red">refunded</span>'
          : s.cancelled ? '<span class="note">cancelled ' + esc(labelDay(s.cancelled)) + '</span>'
          : Sales.isRecurring(s.plan) ? '<span class="pill green">live</span>' : '';
        return '<tr><td>' + esc(labelFull(s.date)) + '</td>' +
          '<td><span class="pill ' + s.platform + '">' + PLATFORMS[s.platform] + '</span></td>' +
          '<td><span class="swatch" style="background:' + planColor(s.plan) + '"></span> ' + esc(planLabel(s.plan)) + '</td>' +
          '<td class="money">' + fmtMoney(s.price) + '</td>' +
          '<td class="money">' + fmtInt(s.qty) + '</td>' +
          '<td class="money">' + (Sales.isRecurring(s.plan) ? fmtMoney(Sales.mrrOf(s)) : '<span class="na">–</span>') + '</td>' +
          '<td>' + (s.cohort ? esc(labelDay(s.cohort)) : '<span class="na">–</span>') + '</td>' +
          '<td>' + (age === null ? '<span class="na">–</span>' : age + 'd') + '</td>' +
          '<td>' + status + '</td>' +
          '<td><button class="btn sm" data-sale-edit="' + esc(s.id) + '">Edit</button></td></tr>';
      }).join('') + '</tbody></table>';

    host.querySelectorAll('[data-sale-edit]').forEach(function (b) {
      b.addEventListener('click', function () {
        renderSaleForm(b.dataset.saleEdit);
        document.getElementById('slSaleForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    });
  }

  /* The positional shape the hint documents. A header line overrides it, which
     is what lets "Export CSV" below round-trip back through this box: that file
     carries `qty` and `refunded` too, and read positionally its columns would
     land one apart — a count read as an install date, a refund read as a note. */
  var SALE_PASTE_COLS = ['date', 'platform', 'plan', 'price', 'cohort', 'cancelled', 'note'];
  var SALE_COL_ALIASES = {
    date: 'date', purchased: 'date', platform: 'platform', store: 'platform',
    plan: 'plan', term: 'plan', price: 'price', amount: 'price', proceeds: 'price',
    qty: 'qty', quantity: 'qty', count: 'qty', units: 'qty',
    cohort: 'cohort', installdate: 'cohort', installed: 'cohort', install: 'cohort',
    cancelled: 'cancelled', canceled: 'cancelled', churned: 'cancelled',
    refunded: 'refunded', refund: 'refunded', note: 'note', notes: 'note'
  };

  function splitSaleLine(line) {
    var sep = line.indexOf('\t') !== -1 ? '\t' : ',';
    return line.split(sep).map(function (x) { return x.trim().replace(/^"|"$/g, ''); });
  }

  /* A header maps names to positions; without one every line reads positionally.
     Returns null when the first line is data, which is the common case — one
     purchase pasted out of a spreadsheet row. */
  function saleHeaderMap(cells) {
    var map = {}, hits = 0;
    cells.forEach(function (cell, i) {
      var key = SALE_COL_ALIASES[cell.toLowerCase().replace(/[^a-z]/g, '')];
      if (key && map[key] === undefined) { map[key] = i; hits++; }
    });
    return (hits >= 2 && map.date !== undefined && !normalizeDate(cells[0] || '')) ? map : null;
  }

  /**
   * Parse the paste box.
   *
   * Returns rows AND the lines it could not read, because a silent drop is the
   * worst outcome here: you paste thirty purchases, twenty-eight land, and the
   * two that did not are indistinguishable from two you never made until the
   * numbers stop matching the store report months later.
   */
  function parseSalePaste(text) {
    var rows = [], bad = [];
    var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    var header = null;
    for (var h = 0; h < lines.length; h++) {
      if (!lines[h].trim()) continue;
      header = saleHeaderMap(splitSaleLine(lines[h]));
      break;
    }
    var headerSeen = false;
    lines.forEach(function (line, i) {
      if (!line.trim()) return;
      if (header && !headerSeen) { headerSeen = true; return; }
      var c = splitSaleLine(line);
      function col(name) {
        var at = header ? header[name] : SALE_PASTE_COLS.indexOf(name);
        return (at === undefined || at < 0) ? '' : (c[at] || '');
      }
      var date = normalizeDate(col('date'));
      if (!date) {
        bad.push({ line: i + 1, text: line, why: 'no readable date in the ' + (header ? 'date column' : 'first column') });
        return;
      }
      var plat = /and|goog|play/i.test(col('platform')) ? 'android' : 'ios';
      var planRaw = col('plan').toLowerCase();
      var plan = /ann|year|yr/.test(planRaw) ? 'annual'
        : /life|perm|forever/.test(planRaw) ? 'lifetime'
        : /unknown|unclass/.test(planRaw) ? 'unknown'
        : /month|mo\b/.test(planRaw) ? 'monthly'
        : planRaw ? 'monthly' : 'unknown';
      var priceRaw = col('price');
      var price = cleanNum(priceRaw);
      if (priceRaw !== '' && !isFinite(price)) {
        bad.push({ line: i + 1, text: line, why: 'the price did not read as a number' });
        return;
      }
      /* A count comes back only from a file that carries one. Several buyers do
         not share an install date, so a qty above one drops the cohort rather
         than attributing one person's install to all of them — the same rule
         Sales.normalize enforces, applied here so the box cannot offer a row
         the ledger would then silently strip. */
      var qty = Math.max(1, Math.round(cleanNum(col('qty')) || 1));
      var cohort = normalizeDate(col('cohort'));
      var cancelled = normalizeDate(col('cancelled'));
      var refunded = /^(y|t|1|yes|true|refunded)$/i.test(col('refunded').trim());
      var note = col('note');
      rows.push({
        date: date, platform: plat, plan: plan, price: price, qty: qty,
        cohort: (qty === 1 && cohort && cohort <= date) ? cohort : undefined,
        cancelled: (cancelled && cancelled >= date) ? cancelled : undefined,
        refunded: refunded || undefined,
        note: note ? String(note).slice(0, 200) : undefined
      });
    });
    return { rows: rows, bad: bad };
  }

  /* ------------------------------------------------- churn entry (Edit data)

     Same shape as the purchase form beside it: a form, a paste box and a table,
     with the last row's plan and store pre-filled because entering churn is the
     same batch job entering sales is. */

  var lastChurn = null;

  function renderChurnEntry() {
    renderChurnForm(null);
    renderChurnTable();
  }

  function renderChurnForm(id) {
    var host = document.getElementById('chForm');
    if (!host) return;
    var row = id ? churnById(id) : null;
    var d = row || lastChurn || { platform: '', plan: 'monthly' };
    var plans = ['monthly', 'annual', 'unknown'].map(function (k) {
      return '<option value="' + k + '"' + (d.plan === k ? ' selected' : '') + '>' + esc(planLabel(k)) + '</option>';
    }).join('');
    /* "Not sure" is a real answer here and the DEFAULT one, unlike the purchase
       form where the store is always known. A store report is per store, but a
       figure you worked out from a bank statement is not, and forcing a guess
       would put half the churn under the wrong filter. */
    var plats = [['', 'Not sure / both'], ['ios', 'iOS'], ['android', 'Android']].map(function (p) {
      return '<option value="' + p[0] + '"' + ((d.platform || '') === p[0] ? ' selected' : '') + '>' + p[1] + '</option>';
    }).join('');

    host.innerHTML = '<div class="event-form">' +
      '<div class="field"><label for="chDate">Date it happened</label>' +
        '<input type="date" id="chDate" value="' + esc(row ? row.date : today()) + '"></div>' +
      '<div class="field"><label for="chMrr">MRR lost (per month)</label>' +
        '<input type="number" id="chMrr" min="0" step="0.01" placeholder="0.00" value="' +
        esc(row ? row.mrr : '') + '"></div>' +
      '<div class="field"><label for="chUnits">Subscriptions lost (optional)</label>' +
        '<input type="number" id="chUnits" min="0" step="1" placeholder="unknown" value="' +
        esc(row && row.units ? row.units : '') + '"></div>' +
      '<div class="field"><label for="chPlan">Plan</label><select id="chPlan">' + plans + '</select></div>' +
      '<div class="field"><label for="chPlatform">Store</label><select id="chPlatform">' + plats + '</select></div>' +
      '<div class="field grow"><label for="chNote">Note</label>' +
        '<input type="text" id="chNote" maxlength="200" placeholder="where this number came from" value="' +
        esc(row && row.note ? row.note : '') + '"></div>' +
      '<div class="event-form-actions">' +
      '<button class="btn primary" id="chSave">' + (row ? 'Save churn' : 'Add churn') + '</button>' +
      (row ? '<button class="btn" id="chCancelEdit">Cancel</button>' +
        '<span class="spacer"></span><button class="btn danger" id="chDelete">Delete</button>' : '') +
      '</div>' +
      '<p class="note" id="chFormHint" style="margin:0"></p>' +
      '</div>';

    /* The live book, stated beside the field, because "MRR lost" is a number
       you have to work out and the thing you work it out FROM is on the other
       tab. Four monthly subscribers is only $19.96 if that is what they paid. */
    var book = Sales.mrrOn(Sales.index(salesList(), 'all', churnList()), today());
    var hint = document.getElementById('chFormHint');
    if (hint && book.mrr) {
      hint.textContent = 'The book is running at ' + fmtMoney(book.mrr) +
        ' a month today. An annual plan that churns is a twelfth of its price, not its price.';
    }

    if (row) {
      document.getElementById('chCancelEdit').addEventListener('click', function () { renderChurnForm(null); });
      document.getElementById('chDelete').addEventListener('click', function () {
        if (!confirm('Delete the ' + fmtMoney(row.mrr) + ' churn recorded on ' + labelFull(row.date) + '?')) return;
        removeChurn(row.id);
        renderChurnEntry();
        renderAll();
        toast('Churn deleted.');
      });
    }

    document.getElementById('chSave').addEventListener('click', function () {
      var date = document.getElementById('chDate').value;
      var mrr = document.getElementById('chMrr').value;
      var units = document.getElementById('chUnits').value;
      if (!date) { toast('A churn event needs a date.'); return; }
      if (mrr === '' || !isFinite(+mrr) || +mrr < 0) {
        toast('Enter the monthly revenue that stopped — 0 if you only want to record the count.'); return;
      }
      if (+mrr === 0 && !(+units > 0)) {
        /* Nothing to record. Refused rather than stored, because a row of two
           blanks is a churn event in every count and a change to nothing. */
        toast('A churn event needs an amount or a count — this one has neither.'); return;
      }
      var rec = {
        id: row ? row.id : newId('churn'),
        date: date,
        mrr: +mrr,
        units: (+units > 0) ? Math.round(+units) : undefined,
        plan: document.getElementById('chPlan').value,
        platform: document.getElementById('chPlatform').value || undefined,
        note: document.getElementById('chNote').value.trim() || undefined
      };
      putChurn(rec);
      lastChurn = { platform: rec.platform || '', plan: rec.plan };
      renderChurnEntry();
      renderAll();
      toast(row ? 'Churn saved.' : 'Churn recorded.');
    });
  }

  function renderChurnTable() {
    var list = churnList();
    var host = document.getElementById('chTable');
    if (!host) return;
    var count = document.getElementById('chCount');
    if (count) {
      count.textContent = list.length
        ? list.length + ' churn event' + (list.length === 1 ? '' : 's') + ' on record' : '';
    }
    if (!list.length) {
      host.innerHTML = '<div class="empty">No churn recorded. Mark a purchase cancelled above when you know which one it was; record it here when you only know the total.</div>';
      return;
    }
    host.innerHTML = '<table><thead><tr><th>Date</th><th>Store</th><th>Plan</th>' +
      '<th class="money">MRR lost</th><th class="money">Subs</th><th>Note</th><th></th></tr></thead><tbody>' +
      list.map(function (raw) {
        var c = Sales.normalizeChurn(raw);
        if (!c) return '';
        return '<tr><td>' + esc(labelFull(c.date)) + '</td>' +
          '<td>' + (c.platform
            ? '<span class="pill ' + c.platform + '">' + PLATFORMS[c.platform] + '</span>'
            : '<span class="na">unattributed</span>') + '</td>' +
          '<td><span class="swatch" style="background:' + planColor(c.plan) + '"></span> ' + esc(planLabel(c.plan)) + '</td>' +
          '<td class="money">' + fmtMoney(c.mrr) + '</td>' +
          '<td class="money">' + (c.units ? fmtInt(c.units) : '<span class="na">–</span>') + '</td>' +
          '<td>' + esc(c.note || '') + '</td>' +
          '<td><button class="btn sm" data-churn-edit="' + esc(c.id) + '">Edit</button></td></tr>';
      }).join('') + '</tbody></table>';

    host.querySelectorAll('[data-churn-edit]').forEach(function (b) {
      b.addEventListener('click', function () {
        renderChurnForm(b.dataset.churnEdit);
        document.getElementById('chForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    });
  }

  var CHURN_PASTE_COLS = ['date', 'mrr', 'units', 'plan', 'platform', 'note'];
  var CHURN_COL_ALIASES = {
    date: 'date', when: 'date', cancelled: 'date', canceled: 'date', churned: 'date',
    mrr: 'mrr', amount: 'mrr', lost: 'mrr', mrrlost: 'mrr', revenue: 'mrr', value: 'mrr',
    units: 'units', subs: 'units', subscriptions: 'units', count: 'units', qty: 'units',
    cancellations: 'units', churn: 'units',
    plan: 'plan', term: 'plan', platform: 'platform', store: 'platform',
    note: 'note', notes: 'note', reason: 'note'
  };

  function churnHeaderMap(cells) {
    var map = {}, hits = 0;
    cells.forEach(function (cell, i) {
      var key = CHURN_COL_ALIASES[cell.toLowerCase().replace(/[^a-z]/g, '')];
      if (key && map[key] === undefined) { map[key] = i; hits++; }
    });
    return (hits >= 2 && map.date !== undefined && !normalizeDate(cells[0] || '')) ? map : null;
  }

  /* Same contract as the purchase paste box: the lines it could not read come
     back rather than being dropped, because churn you pasted and never landed
     is indistinguishable from churn you never had. */
  function parseChurnPaste(text) {
    var rows = [], bad = [];
    var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    var header = null;
    for (var h = 0; h < lines.length; h++) {
      if (!lines[h].trim()) continue;
      header = churnHeaderMap(splitSaleLine(lines[h]));
      break;
    }
    var headerSeen = false;
    lines.forEach(function (line, i) {
      if (!line.trim()) return;
      if (header && !headerSeen) { headerSeen = true; return; }
      var c = splitSaleLine(line);
      function col(name) {
        var at = header ? header[name] : CHURN_PASTE_COLS.indexOf(name);
        return (at === undefined || at < 0) ? '' : (c[at] || '');
      }
      var date = normalizeDate(col('date'));
      if (!date) {
        bad.push({ line: i + 1, text: line, why: 'no readable date in the ' + (header ? 'date column' : 'first column') });
        return;
      }
      var mrr = cleanNum(col('mrr'));
      if (!isFinite(mrr) || mrr < 0) {
        bad.push({ line: i + 1, text: line, why: 'the MRR lost did not read as a number' });
        return;
      }
      var units = Math.round(cleanNum(col('units')) || 0);
      if (!mrr && units <= 0) {
        bad.push({ line: i + 1, text: line, why: 'no amount and no count — nothing to record' });
        return;
      }
      var planRaw = col('plan').toLowerCase();
      var plan = /ann|year|yr/.test(planRaw) ? 'annual'
        : /month|mo\b/.test(planRaw) ? 'monthly' : 'unknown';
      var platRaw = col('platform');
      var plat = /and|goog|play/i.test(platRaw) ? 'android'
        : /ios|apple|app ?store/i.test(platRaw) ? 'ios' : undefined;
      var note = col('note');
      rows.push({
        date: date, mrr: mrr, units: units > 0 ? units : undefined,
        plan: plan, platform: plat,
        note: note ? String(note).slice(0, 200) : undefined
      });
    });
    return { rows: rows, bad: bad };
  }

  function churnCSV() {
    var cols = ['date', 'mrr', 'units', 'plan', 'platform', 'note'];
    var lines = [cols.join(',')];
    Sales.normalizeChurnAll(churnList()).forEach(function (c) {
      lines.push(cols.map(function (k) {
        var v = c[k];
        if (v === null || v === undefined) v = '';
        v = String(v);
        return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      }).join(','));
    });
    return lines.join('\n');
  }

  function salesCSV() {
    var cols = ['date', 'platform', 'plan', 'price', 'qty', 'cohort', 'cancelled', 'refunded', 'note'];
    var lines = [cols.join(',')];
    salesList().slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (raw) {
      var s = Sales.normalize(raw);
      if (!s) return;
      lines.push(cols.map(function (c) {
        var v = s[c];
        if (c === 'refunded') v = s.refunded ? 'yes' : '';
        if (v === null || v === undefined) v = '';
        v = String(v);
        return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      }).join(','));
    });
    return lines.join('\n');
  }

  function wireSales() {
    var hz = document.getElementById('slHorizon');
    if (hz) hz.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        salesUI.horizon = b.dataset.v;
        hz.querySelectorAll('button').forEach(function (o) { o.setAttribute('aria-pressed', o === b ? 'true' : 'false'); });
        renderUpcoming(salesIndex());
      });
    });
    document.getElementById('slPasteClear').addEventListener('click', function () {
      document.getElementById('slPaste').value = '';
      document.getElementById('slPasteStatus').textContent = '';
    });
    document.getElementById('slPasteGo').addEventListener('click', function () {
      var box = document.getElementById('slPaste');
      var out = parseSalePaste(box.value);
      if (!out.rows.length && !out.bad.length) { toast('Nothing to add — paste some rows first.'); return; }
      out.rows.forEach(function (r) {
        r.id = newId('sale');
        salesList().push(r);
      });
      if (out.rows.length) { sortSales(); save(); invalidate(); }
      /* The unreadable lines are left in the box rather than cleared, so the
         fix is a correction in place instead of a hunt through the source. */
      box.value = out.bad.map(function (b) { return b.text; }).join('\n');
      document.getElementById('slPasteStatus').textContent =
        'Added ' + out.rows.length + ' purchase' + (out.rows.length === 1 ? '' : 's') +
        (out.bad.length ? ' · ' + out.bad.length + ' line' + (out.bad.length === 1 ? '' : 's') +
          ' left in the box: ' + out.bad[0].why : '');
      renderSaleEntry();
      renderAll();
      toast('Added ' + out.rows.length + ' purchases.');
    });
    document.getElementById('slExport').addEventListener('click', function () {
      download('autonomic-sales.csv', salesCSV(), 'text/csv');
    });

    document.getElementById('chPasteClear').addEventListener('click', function () {
      document.getElementById('chPaste').value = '';
      document.getElementById('chPasteStatus').textContent = '';
    });
    document.getElementById('chPasteGo').addEventListener('click', function () {
      var box = document.getElementById('chPaste');
      var out = parseChurnPaste(box.value);
      if (!out.rows.length && !out.bad.length) { toast('Nothing to add — paste some rows first.'); return; }
      out.rows.forEach(function (r) {
        r.id = newId('churn');
        churnList().push(r);
      });
      if (out.rows.length) { sortChurn(); save(); invalidate(); }
      box.value = out.bad.map(function (b) { return b.text; }).join('\n');
      document.getElementById('chPasteStatus').textContent =
        'Added ' + out.rows.length + ' churn event' + (out.rows.length === 1 ? '' : 's') +
        (out.bad.length ? ' · ' + out.bad.length + ' line' + (out.bad.length === 1 ? '' : 's') +
          ' left in the box: ' + out.bad[0].why : '');
      renderSaleEntry();
      renderAll();
      toast('Added ' + out.rows.length + ' churn events.');
    });
    document.getElementById('chExport').addEventListener('click', function () {
      download('autonomic-churn.csv', churnCSV(), 'text/csv');
    });
  }

  /* -------------------------------------------------------- view: costs

     What the app costs to run, against what it earns.

     Every number here is arithmetic from costs.js, which is pure and tested;
     this half is entry and rendering. Two things about it are worth knowing
     before reading on.

     The platform filter does NOT apply. A hosting bill is not iOS or Android,
     and splitting acquisition cost by store would need per-store spend that no
     network reports the same way. The view always reads both stores combined,
     and says so in the filter bar.

     Money comes from two collections. `ads` are AD SPOTS — one purchase each,
     carrying their own price, impressions, clicks and the platform they ran on.
     `costs` is everything else the app costs to run. Nothing is entered twice
     and nothing is spread across dates: a spot's price lands whole on the day
     it starts, and `spendList()` is the one place the two are put together. */

  function ads() { return db.ads || (db.ads = []); }
  function costList() { return db.costs || (db.costs = []); }
  /** Every cost there is, ad spots projected into cost rows. Read-only. */
  function spendList() { return CS.allCosts(ads(), costList()); }
  function adById(id) {
    return ads().filter(function (a) { return a.id === id; })[0] || null;
  }
  function storeCut() {
    var v = Number(db.settings.storeCutPct);
    return (isFinite(v) && v >= 0 && v <= 100) ? v : 15;
  }
  function newId(prefix) {
    return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }

  function putAd(ad) {
    var list = ads(), at = -1;
    list.forEach(function (a, i) { if (a.id === ad.id) at = i; });
    if (at >= 0) list[at] = ad; else list.push(ad);
    sortAds();
    /* A spot carries its own money, so writing one moves every derived total
       exactly as writing a cost does — and it can predate every store entry,
       which is what the derived cache is keyed on. */
    save(); invalidate();
  }

  /* Deleting an ad spot deletes its money with it — the spot IS the line item
     now, so there is nothing left behind to detach. The delete button says the
     amount out loud for exactly that reason. */
  function removeAd(id) {
    db.ads = ads().filter(function (a) { return a.id !== id; });
    save(); invalidate();
  }

  function putCost(c) {
    var list = costList(), at = -1;
    list.forEach(function (x, i) { if (x.id === c.id) at = i; });
    if (at >= 0) list[at] = c; else list.push(c);
    list.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    /* A cost can predate every store entry, and base() folds cost dates into
       the date spine — so the derived cache has to go, exactly as it does on
       an entry write. Without this the first cost on a fresh account is filed
       outside the range that was computed before it existed, and vanishes. */
    save(); invalidate();
  }
  function removeCost(id) {
    db.costs = costList().filter(function (c) { return c.id !== id; });
    save(); invalidate();
  }

  /**
   * The one-shot move from campaigns to ad spots.
   *
   * The old shape was a campaign (a name, a channel, the days it ran) plus one
   * ADS cost row per day it spent money on. The new one is a single line item
   * holding its own price. So each campaign collapses into one spot: its rows'
   * amounts, impressions, clicks and reported installs are summed, and the
   * charge date becomes the campaign's start.
   *
   * Nothing is invented and nothing is thrown away. An ADS row that belonged to
   * no campaign (its campaign was deleted, back when that detached the money)
   * becomes a spot of its own on the day it was charged, so the totals before
   * and after this migration are identical — which is the only property that
   * matters, since every all-time figure on the dashboard is built from them.
   *
   * A recurring ADS row is expanded to its occurrences first: it was N charges
   * and it stays N charges' worth of money.
   *
   * Guarded by `settings.adSpotsMigrated`, and it must stay guarded — a second
   * run over already-migrated spots would find no ADS rows and quietly zero
   * nothing, but the guard is what stops a half-finished first run from being
   * repeated. It runs after the sync adopt, like migrateSales(), or the rewrite
   * would never leave the browser.
   */
  function migrateAdSpots() {
    if (db.settings.adSpotsMigrated) return 0;
    var ALL_FROM = '2000-01-01', ALL_TO = '2099-12-31';
    var byAd = {}, orphans = [];
    var moved = 0;

    costList().forEach(function (c) {
      if (!c || c.category !== 'ADS') return;
      var hits = CS.occurrences(c, ALL_FROM, ALL_TO);
      if (!hits.length) return;
      var bucket = c.adId ? (byAd[c.adId] || (byAd[c.adId] = { amount: 0, impressions: 0, clicks: 0, installs: 0, first: null })) : null;
      if (!bucket) {
        orphans.push({
          id: newId('ad'),
          name: c.label || 'Advertising',
          platform: 'Other',
          start: hits[0],
          amount: num(c.amount) * hits.length,
          impressions: num(c.impressions) * hits.length || undefined,
          clicks: num(c.clicks) * hits.length || undefined,
          installs: num(c.installs) * hits.length || undefined,
          note: c.note
        });
        return;
      }
      bucket.amount += num(c.amount) * hits.length;
      bucket.impressions += num(c.impressions) * hits.length;
      bucket.clicks += num(c.clicks) * hits.length;
      bucket.installs += num(c.installs) * hits.length;
      if (!bucket.first || hits[0] < bucket.first) bucket.first = hits[0];
    });

    ads().forEach(function (a) {
      if (!a || a.amount !== undefined) return;      // already a spot
      var b = byAd[a.id] || { amount: 0, impressions: 0, clicks: 0, installs: 0, first: null };
      /* The channel was where it ran; that is what "platform" means now. The
         old `platform` was iOS/Android targeting, which nothing ever read. */
      a.platform = a.channel || 'Other';
      delete a.channel;
      a.amount = b.amount;
      if (b.impressions) a.impressions = b.impressions;
      if (b.clicks) a.clicks = b.clicks;
      if (b.installs) a.installs = b.installs;
      moved++;
    });

    orphans.forEach(function (o) { ads().push(o); });
    db.costs = costList().filter(function (c) { return !c || c.category !== 'ADS'; });
    db.settings.adSpotsMigrated = true;
    sortAds();
    save(); invalidate();
    return moved + orphans.length;
  }

  function sortAds() {
    ads().sort(function (a, b) { return (a.start || '') < (b.start || '') ? 1 : -1; });
  }

  /* ----------------------------------------------------------- buckets */

  /* Costs can exist before any store data does — the developer programme is
     usually the first thing anyone pays for. buildBuckets returns nothing
     without store entries, so the spine is built here when it has to be. */
  function bareBuckets(from, to, grain) {
    var order = [], map = {};
    for (var d = from; d <= to; d = addDays(d, 1)) {
      var k = grain === 'week' ? weekStart(d) : grain === 'month' ? monthStart(d) : d;
      var row = map[k];
      if (!row) {
        row = map[k] = { key: k, start: d, end: d, downloads: 0, sales: 0, revenue: 0 };
        order.push(row);
      }
      row.end = d;
    }
    return order;
  }

  /** Per-bucket money: store side from buildBuckets, cost side folded in. */
  function costRows(from, to, grain) {
    grain = grain || state.grain;
    var rows = buildBuckets('all', from, to, grain);
    if (!rows.length) rows = bareBuckets(from, to, grain);
    var d = CS.daily(spendList(), from, to);
    var cut = storeCut();

    rows.forEach(function (row) {
      row.spend = 0; row.marketing = 0; row.byCategory = {};
      for (var day = row.start; day <= row.end; day = addDays(day, 1)) {
        row.spend += d.byDay[day] || 0;
        row.marketing += d.marketingByDay[day] || 0;
        CS.CATEGORY_KEYS.forEach(function (k) {
          var v = d.byCategory[k][day];
          if (v) row.byCategory[k] = (row.byCategory[k] || 0) + v;
        });
      }
      row.netRevenue = CS.netRevenue(row.revenue, cut);
      row.profit = row.netRevenue - row.spend;
      row.cpi = row.downloads ? row.marketing / row.downloads : null;
      row.cpa = row.sales ? row.marketing / row.sales : null;
      row.loadedCpa = row.sales ? row.spend / row.sales : null;
    });
    return rows;
  }

  /** Range economics, shared by the Costs tiles and the Overview strip. */
  function costSummary(r) {
    var s = summarize('all', r.from, r.to);
    return CS.summary({
      costs: spendList(), from: r.from, to: r.to, storeCutPct: storeCut(),
      store: { revenue: s.revenue, downloads: s.downloads, sales: s.sales }
    });
  }

  /* ------------------------------------------------------------ render */

  function renderCosts() {
    var r = activeRange();
    var sum = costSummary(r);
    var rows = costRows(r.from, r.to);
    var cut = storeCut();

    /* ---- tiles ---- */
    /* Profit is struck against TOTAL spend and always will be — the money left
       the bank, and a profit you can improve by spending more is not one. The
       operating figure sits in the meta line beside it rather than replacing
       it, so the honest sentence has both halves. */
    var profitTile = tile({
      label: 'Net profit in range', color: sum.profit >= 0 ? COLOR.s3 : COLOR.red,
      value: fmtMoney(sum.profit), smallValue: true,
      meta: fmtMoney(sum.netRevenue) + ' net revenue − ' + fmtMoney(sum.spend) + ' spend · ' +
        fmtMoney(sum.grossRevenue) + ' gross before the ' + cut + '% store cut' +
        (sum.capex ? ' · ' + fmtMoney(sum.operatingProfit) + ' before the one-off build cost' : '')
    });
    document.getElementById('csTiles').innerHTML = [
      tile({
        label: 'Total spend', color: COLOR.s2, value: fmtMoney(sum.spend), smallValue: true,
        meta: fmtMoney(sum.marketing) + ' marketing · ' + fmtMoney(sum.other) + ' everything else' +
          (sum.capex ? ' · ' + fmtMoney(sum.capex) + ' of it one-off build cost, which is in this total and in no per-customer rate below' : ''),
        spark: Chart.sparkline(rows.map(function (x) { return x.spend; }), COLOR.s2),
        split: sum.capex ? [
          { name: 'Running the app', color: COLOR.s2, value: fmtMoney(sum.operating) },
          { name: 'Building it', color: COLOR.s6, value: fmtMoney(sum.capex) }
        ] : null
      }),
      profitTile,
      tile({
        label: 'Cost per install', value: fmtMoney(sum.costPerInstall), smallValue: true,
        meta: 'blended — marketing spend ÷ every store download in range' +
          (sum.capex ? ' · one-off build cost is never in this' : '')
      }),
      tile({
        label: 'Cost per paid conversion', value: fmtMoney(sum.costPerPaid), smallValue: true,
        meta: sum.loadedCostPerPaid === null ? 'no paid conversions in range'
          : 'marketing only · ' + fmtMoney(sum.loadedCostPerPaid) + ' with every RUNNING cost loaded in' +
            (sum.capexPerPaid ? ' · the one-off build adds ' + fmtMoney(sum.capexPerPaid) + ' on top, once' : '')
      }),
      tile({
        label: 'Return on ad spend', value: sum.roas === null ? '–' : sum.roas.toFixed(2) + '×',
        smallValue: true,
        meta: sum.roas === null ? 'no marketing spend in range'
          : 'net revenue ÷ marketing spend · ' + fmtMoney(sum.revenuePerInstall) + ' net per install'
      }),
      tile({
        label: 'Margin', value: fmtPct(sum.margin), smallValue: true,
        meta: 'of net revenue, after every cost in range' +
          (sum.capex ? ' · ' + fmtPct(sum.operatingMargin) + ' on running costs alone' : '')
      })
    ].join('') + allTimeTiles();

    /* ---- spend against revenue ---- */
    var x = rows.map(function (row) { return bucketLabel(row.key); });
    var marks = marksForRows(rows);
    var used = CS.CATEGORY_KEYS.filter(function (k) {
      return rows.some(function (row) { return row.byCategory[k]; });
    });
    var series = used.map(function (k) {
      return {
        key: k, name: CS.CATEGORIES[k].label, color: CS.CATEGORIES[k].color, type: 'bar',
        format: fmtMoney, values: rows.map(function (row) { return row.byCategory[k] || 0; })
      };
    });
    series.push({
      key: 'net', name: 'Net revenue', color: ENTITY.revenue, type: 'line', format: fmtMoney,
      values: rows.map(function (row) { return row.netRevenue; })
    });
    drawChart('csChart', {
      x: x, series: series, height: 320, stacked: true, format: fmtMoney,
      yTickFormat: moneyTick, marks: marks, onMarkClick: markClickFor(),
      emptyText: 'No costs recorded in this range yet.',
      tooltipNote: function (i) {
        var row = rows[i];
        if (!row) return '';
        return 'Profit ' + fmtMoney(row.profit);
      }
    });

    renderBreakeven();

    /* ---- cost per acquisition ---- */
    drawChart('csCpa', {
      x: x, height: 280, format: fmtMoney, yTickFormat: moneyTick,
      series: [
        { key: 'cpi', name: 'Per install (blended)', color: ENTITY.downloads, type: 'line',
          format: fmtMoney, values: rows.map(function (row) { return row.cpi; }) },
        { key: 'cpa', name: 'Per paid conversion (blended)', color: ENTITY.sales, type: 'line',
          format: fmtMoney, values: rows.map(function (row) { return row.cpa; }) },
        { key: 'loaded', name: 'Per paid conversion, all costs', color: COLOR.muted, type: 'line',
          format: fmtMoney, dashed: true, values: rows.map(function (row) { return row.loadedCpa; }) }
      ],
      emptyText: 'Nothing to divide yet.'
    });

    renderCostTables(r, sum);
    renderAdTable('csAdPerf', r, false);
  }

  /* The entry half, which lives under Edit data. Split from renderCosts so the
     analysis tab never rebuilds a list the reader is working in, and the entry
     tab never recomputes four charts nobody is looking at. */
  function renderCostEntry() {
    renderAdTable('csAdTable', EVER, true);
    renderCostList();
  }

  /* Flags land on the bucket that CONTAINS the event, not on a bucket whose
     first day happens to equal the event's date. At week or month grain the
     latter drops every event that did not fall on a Monday. */
  function marksForRows(rows) {
    var idx = {}, all = [];
    rows.forEach(function (row, i) {
      for (var d = row.start; d <= row.end; d = addDays(d, 1)) { idx[d] = i; all.push(d); }
    });
    return marksFor(all, function (d) { return idx[d]; });
  }

  /* Money is never abbreviated, axis ticks included: $10,500, not $11k. */
  function moneyTick(v) { return (db.settings.currency || '$') + Math.round(v).toLocaleString(); }

  /* All-time is a different question from the selected range, and the one that
     decides whether this was worth doing. It ignores the filter bar on purpose. */
  function allTimeTiles() {
    var b = base();
    var from = b.dates.length ? b.start : asOf();
    var to = asOf();
    var s = summarize('all', from, to);
    var spend = CS.spend(spendList(), from, to);
    var net = CS.netRevenue(s.revenue, storeCut());
    var be = breakevenSeries();
    return [
      tile({
        label: 'All-time net', value: fmtMoney(net - spend), smallValue: true,
        color: net - spend >= 0 ? COLOR.s3 : COLOR.red,
        meta: fmtMoney(net) + ' net revenue − ' + fmtMoney(spend) + ' spent, since ' + labelFull(from)
      }),
      tile({
        label: 'Breakeven', value: be.at ? labelDay(be.at) : '–', smallValue: true,
        meta: be.at
          ? 'the day cumulative net revenue first passed cumulative spend'
          : (be.spend - be.revenue > 0
            ? fmtMoney(be.spend - be.revenue) + ' still to make back'
            : 'nothing spent yet')
      })
    ].join('');
  }

  function breakevenSeries() {
    var b = base();
    var from = b.dates.length ? b.start : asOf();
    var to = asOf();
    var cut = storeCut();
    var netByDay = {};
    CS.days(from, to).forEach(function (d) {
      netByDay[d] = CS.netRevenue(dayRec('all', d).revenue, cut);
    });
    var out = CS.breakeven(spendList(), netByDay, from, to);
    out.from = from; out.to = to;
    return out;
  }

  function renderBreakeven() {
    var be = breakevenSeries();
    var days = be.series.map(function (p) { return p.date; });
    document.getElementById('csCumHint').innerHTML = be.at
      ? 'Cumulative net revenue passed cumulative spend on <b>' + esc(labelFull(be.at)) +
        '</b>, and the gap since is profit. Runs over all of history rather than the selected range — breakeven happens once, and a rolling window would announce it every month.'
      : 'Cumulative spend against cumulative net revenue, over all of history rather than the selected range. They have not crossed yet: ' +
        '<b>' + esc(fmtMoney(be.spend - be.revenue)) + '</b> still to make back.';

    drawChart('csCum', {
      x: days.map(function (d) { return bucketLabel(d, 'day'); }),
      height: 300, format: fmtMoney, yTickFormat: moneyTick, xLabel: 'Day',
      series: [
        { key: 'spend', name: 'Cumulative spend', color: COLOR.s2, type: 'line', format: fmtMoney,
          values: be.series.map(function (p) { return p.spend; }) },
        { key: 'rev', name: 'Cumulative net revenue', color: ENTITY.revenue, type: 'line', format: fmtMoney,
          values: be.series.map(function (p) { return p.revenue; }) }
      ],
      guides: be.at ? [{ index: days.indexOf(be.at), label: 'breakeven', color: COLOR.s3 }] : [],
      marks: marksFor(days), onMarkClick: markClickFor(),
      emptyText: 'Nothing recorded yet.',
      tooltipNote: function (i) {
        var p = be.series[i];
        return p ? (p.profit >= 0 ? 'Ahead by ' : 'Behind by ') + fmtMoney(Math.abs(p.profit)) : '';
      }
    });
  }

  function renderCostTables(r, sum) {
    var downloads = summarize('all', r.from, r.to).downloads;
    var rowsHtml = CS.CATEGORY_KEYS.filter(function (k) { return sum.byCategory[k]; })
      .sort(function (a, b) { return sum.byCategory[b] - sum.byCategory[a]; })
      .map(function (k) {
        var v = sum.byCategory[k];
        var perInstall = downloads ? v / downloads : null;
        return '<tr><td><span class="cat-dot" style="background:' + CS.CATEGORIES[k].color + '"></span>' +
          esc(CS.CATEGORIES[k].label) + (CS.CATEGORIES[k].marketing ? ' <span class="note">marketing</span>' : '') + '</td>' +
          '<td class="money">' + fmtMoney(v) + '</td>' +
          '<td class="money">' + (sum.spend ? ((v / sum.spend) * 100).toFixed(1) + '%' : '–') + '</td>' +
          '<td class="money">' + fmtMoney(perInstall) + '</td></tr>';
      }).join('');
    document.getElementById('csCategoryTable').innerHTML = rowsHtml
      ? '<table><thead><tr><th>Category</th><th class="money">Spend</th><th class="money">Share</th>' +
        '<th class="money">Per install</th></tr></thead><tbody>' + rowsHtml +
        '<tr><td><b>Total</b></td><td class="money"><b>' + fmtMoney(sum.spend) + '</b></td>' +
        '<td class="money">100%</td><td class="money"><b>' +
        fmtMoney(downloads ? sum.spend / downloads : null) + '</b></td></tr>' +
        '</tbody></table>'
      : '<div class="empty">No costs in this range.</div>';

    var plats = CS.perPlatform(ads(), r.from, r.to);
    document.getElementById('csChannelTable').innerHTML = plats.length
      ? '<table><thead><tr><th>Platform</th><th class="money">Spots</th><th class="money">Spend</th>' +
        '<th class="money">Impressions</th><th class="money">Clicks</th><th class="money">CTR</th>' +
        '<th class="money">Cost per click</th></tr></thead><tbody>' +
        plats.map(function (c) {
          return '<tr><td>' + esc(c.platform) + '</td><td class="money">' + fmtInt(c.ads) + '</td>' +
            '<td class="money">' + fmtMoney(c.spend) + '</td>' +
            '<td class="money">' + (c.impressions ? fmtInt(c.impressions) : '<span class="na">–</span>') + '</td>' +
            '<td class="money">' + (c.clicks ? fmtInt(c.clicks) : '<span class="na">–</span>') + '</td>' +
            '<td class="money">' + (c.ctr === null ? '<span class="na">–</span>' : c.ctr.toFixed(2) + '%') + '</td>' +
            '<td class="money">' + fmtMoney(c.cpc) + '</td></tr>';
        }).join('') + '</tbody></table>'
      : '<div class="empty">No ad spots bought in this range.</div>';
  }

  /**
   * The ad-spot table, drawn twice from one function.
   *
   * On Edit data it is the management list: editable, and unbounded in time,
   * because that view has no filter bar and a spot bought today for next month
   * must still appear in the list you manage it from. On the Costs tab it is
   * read-only and scoped to the selected range, which is the reading question.
   * Same numbers, two jobs, one place they are computed.
   */
  function renderAdTable(hostId, r, editable) {
    var per = CS.perAd(ads(), r.from, r.to);
    var day = asOf();
    var host = document.getElementById(hostId);
    if (!host) return;
    if (!per.rows.length) {
      host.innerHTML = '<div class="empty">' + (editable
        ? 'No ad spots yet. Add one — a spot is a single thing you bought, with its own price.'
        : 'No ad spots bought in this range. They are entered under Edit data.') + '</div>';
      return;
    }
    host.innerHTML = '<table><thead><tr><th>Ad spot</th><th>Platform</th><th>Ran</th><th>Status</th>' +
      '<th class="money">Cost</th><th class="money">Share</th>' +
      '<th class="money">Impressions</th><th class="money">Clicks</th><th class="money">CTR</th>' +
      '<th class="money">Cost per click</th>' +
      (editable ? '<th></th>' : '') + '</tr></thead><tbody>' +
      per.rows.map(function (row) {
        var st = CS.adStatus(row.ad, day);
        return '<tr><td>' + esc(row.name) + '</td>' +
          '<td>' + esc(row.platform || '–') + '</td>' +
          '<td>' + esc(labelDay(row.start)) +
          (row.end ? ' – ' + esc(labelDay(row.end)) : ' <span class="note">no end yet</span>') + '</td>' +
          '<td><span class="pill ' + st + '">' + st + '</span></td>' +
          '<td class="money">' + fmtMoney(row.spend) + '</td>' +
          '<td class="money">' + (row.share === null ? '–' : row.share.toFixed(1) + '%') + '</td>' +
          '<td class="money">' + (row.impressions ? fmtInt(row.impressions) : '<span class="na">–</span>') + '</td>' +
          '<td class="money">' + (row.clicks ? fmtInt(row.clicks) : '<span class="na">–</span>') + '</td>' +
          '<td class="money">' + (row.ctr === null ? '<span class="na">–</span>' : row.ctr.toFixed(2) + '%') + '</td>' +
          '<td class="money">' + fmtMoney(row.cpc) + '</td>' +
          (editable ? '<td><button class="btn sm" data-ad-edit="' + esc(row.id) + '">Edit</button></td>' : '') +
          '</tr>';
      }).join('') +
      '<tr><td><b>Total</b></td><td></td><td></td><td></td><td class="money"><b>' + fmtMoney(per.total) + '</b></td>' +
      '<td colspan="' + (editable ? 6 : 5) + '"></td></tr></tbody></table>';

    if (!editable) return;
    host.querySelectorAll('[data-ad-edit]').forEach(function (b) {
      b.addEventListener('click', function () { openAdForm(b.dataset.adEdit); });
    });
  }

  /** Everything ever recorded — the window the management tables read. */
  function allTimeRange() {
    var b = base();
    return { from: b.dates.length ? b.start : asOf(), to: asOf() };
  }

  /* Wider than all-time: a spot can be bought today to start next month, and a
     management list that hid it would be a list you could not correct. */
  var EVER = { from: '2000-01-01', to: '2099-12-31' };

  function openAdForm(id) {
    var ad = id ? adById(id) : null;
    var host = revealCard(document.getElementById('csAdForm'));
    host.classList.remove('hidden');
    var plats = CS.PLATFORMS.map(function (c) {
      return '<option value="' + esc(c) + '"' + (ad && ad.platform === c ? ' selected' : '') + '>' + esc(c) + '</option>';
    }).join('');
    var n = function (v) { return v === undefined || v === null ? '' : v; };

    host.innerHTML = '<div class="event-form">' +
      '<div class="field grow"><label for="adName">What you bought</label>' +
      '<input type="text" id="adName" maxlength="120" placeholder="Newsletter sponsorship — August issue" value="' + esc(ad ? ad.name : '') + '"></div>' +
      '<div class="field"><label for="adPlatform">Platform</label><select id="adPlatform">' + plats + '</select></div>' +
      '<div class="field"><label for="adAmount">Cost</label>' +
      '<input type="number" id="adAmount" step="0.01" min="0" value="' + esc(String(n(ad && ad.amount))) + '"></div>' +
      '<div class="field"><label for="adStart">Starts (charged)</label><input type="date" id="adStart" value="' + esc(ad ? ad.start : asOf()) + '"></div>' +
      '<div class="field"><label for="adEnd">Ends (blank = ongoing)</label><input type="date" id="adEnd" value="' + esc(ad && ad.end ? ad.end : '') + '"></div>' +
      '<div class="field"><label for="adImpressions">Impressions</label>' +
      '<input type="number" id="adImpressions" step="1" min="0" placeholder="optional" value="' + esc(String(n(ad && ad.impressions))) + '"></div>' +
      '<div class="field"><label for="adClicks">Clicks</label>' +
      '<input type="number" id="adClicks" step="1" min="0" placeholder="optional" value="' + esc(String(n(ad && ad.clicks))) + '"></div>' +
      '<div class="field"><label for="adInstalls">Reported installs</label>' +
      '<input type="number" id="adInstalls" step="1" min="0" placeholder="optional" value="' + esc(String(n(ad && ad.installs))) + '"></div>' +
      '<div class="field grow"><label for="adUrl">Link (optional)</label><input type="text" id="adUrl" placeholder="https://" value="' + esc(ad && ad.url ? ad.url : '') + '"></div>' +
      '<div class="field full"><label for="adNote">Notes</label><textarea id="adNote" rows="2" maxlength="2000">' + esc(ad && ad.note ? ad.note : '') + '</textarea></div>' +
      '<div class="event-form-actions">' +
      '<button class="btn primary" id="adSave">' + (ad ? 'Save ad spot' : 'Add ad spot') + '</button>' +
      '<button class="btn" id="adCancel">Cancel</button>' +
      (ad ? '<span class="spacer"></span><button class="btn danger" id="adDelete">Delete</button>' : '') +
      '</div></div>';

    document.getElementById('adCancel').addEventListener('click', closeAdForm);
    if (ad) {
      document.getElementById('adDelete').addEventListener('click', function () {
        /* The spot IS the money now, so deleting it removes the spend from
           every total. Say the amount rather than let it go quietly. */
        if (!confirm('Delete "' + ad.name + '"? Its ' + fmtMoney(num(ad.amount)) +
          ' comes off every spend, profit and breakeven figure.')) return;
        removeAd(ad.id);
        closeAdForm();
        renderAll();
        toast('Ad spot deleted.');
      });
    }
    document.getElementById('adSave').addEventListener('click', function () {
      var name = document.getElementById('adName').value.trim();
      var start = document.getElementById('adStart').value;
      var end = document.getElementById('adEnd').value;
      var amount = document.getElementById('adAmount').value;
      if (!name) { toast('An ad spot needs a name.'); return; }
      if (!start) { toast('An ad spot needs a start date — that is the day its cost lands.'); return; }
      if (amount === '') { toast('An ad spot needs a cost. Enter 0 if it was free.'); return; }
      if (end && end < start) { toast('The end date is before the start date.'); return; }
      var count = function (id) {
        var v = document.getElementById(id).value;
        return v === '' ? undefined : Math.round(cleanNum(v));
      };
      putAd({
        id: ad ? ad.id : newId('ad'),
        name: name,
        platform: document.getElementById('adPlatform').value,
        start: start,
        end: end || undefined,
        amount: cleanNum(amount),
        impressions: count('adImpressions'),
        clicks: count('adClicks'),
        installs: count('adInstalls'),
        url: document.getElementById('adUrl').value.trim() || undefined,
        note: document.getElementById('adNote').value.trim() || undefined
      });
      closeAdForm();
      renderAll();
      toast(ad ? 'Ad spot saved.' : 'Ad spot added.');
    });
    document.getElementById('adName').focus();
  }

  function closeAdForm() {
    var host = document.getElementById('csAdForm');
    host.classList.add('hidden');
    host.innerHTML = '';
  }

  /* ------------------------------------------------------- the cost list */

  /* The ledger of everything that is NOT an ad spot: hosting, tools, developer
     programmes, contract work. Every row, newest first, unscoped — this is the
     list you check a charge against, and a cost filtered out by a range
     selected on another tab is a cost you would swear you had entered. */
  function renderCostList() {
    var list = costList();
    var host = document.getElementById('csCostTable');
    if (!host) return;
    if (!list.length) {
      host.innerHTML = '<div class="empty">No other costs recorded yet.</div>';
      return;
    }
    var r = allTimeRange();

    host.innerHTML = '<table><thead><tr><th>Date</th><th>Category</th><th>What</th>' +
      '<th class="money">Amount</th><th class="money">Charged so far</th><th></th></tr></thead><tbody>' +
      list.map(function (c) {
        var cat = CS.CATEGORIES[c.category] || CS.CATEGORIES.OTHER;
        var hits = CS.occurrences(c, r.from, r.to).length;
        var rec = c.recurrence && c.recurrence !== 'none' ? CS.RECURRENCES[c.recurrence] : null;
        return '<tr><td>' + esc(labelFull(c.date)) +
          (rec ? '<br><span class="repeats">' + esc(rec.label.toLowerCase()) +
            (c.until ? ' until ' + esc(labelDay(c.until)) : '') + '</span>' : '') + '</td>' +
          '<td><span class="cat-dot" style="background:' + cat.color + '"></span>' + esc(cat.label) +
            (c.capex ? ' <span class="pill">build</span>' : '') + '</td>' +
          '<td>' + esc(c.label || '–') +
          (c.note ? '<br><span class="note">' + esc(c.note) + '</span>' : '') + '</td>' +
          '<td class="money">' + fmtMoney(c.amount) + '</td>' +
          '<td class="money">' + (hits ? fmtMoney(num(c.amount) * hits) + (hits > 1 ? ' <span class="note">×' + hits + '</span>' : '') : '<span class="na">–</span>') + '</td>' +
          '<td><button class="btn sm" data-cost-edit="' + esc(c.id) + '">Edit</button></td></tr>';
      }).join('') + '</tbody></table>';

    host.querySelectorAll('[data-cost-edit]').forEach(function (b) {
      b.addEventListener('click', function () { openCostForm(b.dataset.costEdit); });
    });
  }

  function openCostForm(id) {
    var c = id ? costList().filter(function (x) { return x.id === id; })[0] : null;
    var host = revealCard(document.getElementById('csCostForm'));
    host.classList.remove('hidden');

    var cats = CS.ENTRY_CATEGORY_KEYS.map(function (k) {
      return '<option value="' + k + '"' + (c && c.category === k ? ' selected' : (!c && k === 'INFRA' ? ' selected' : '')) + '>' +
        esc(CS.CATEGORIES[k].label) + '</option>';
    }).join('');
    var recs = Object.keys(CS.RECURRENCES).map(function (k) {
      return '<option value="' + k + '"' + (c && c.recurrence === k ? ' selected' : '') + '>' +
        esc(CS.RECURRENCES[k].label) + '</option>';
    }).join('');
    host.innerHTML = '<div class="event-form">' +
      '<div class="field"><label for="coDate">Date charged</label><input type="date" id="coDate" value="' + esc(c ? c.date : asOf()) + '"></div>' +
      '<div class="field"><label for="coCategory">Category</label><select id="coCategory">' + cats + '</select></div>' +
      '<div class="field grow"><label for="coLabel">What it was</label>' +
      '<input type="text" id="coLabel" maxlength="200" placeholder="Apple Developer Program" value="' + esc(c && c.label ? c.label : '') + '"></div>' +
      '<div class="field"><label for="coAmount">Amount</label><input type="number" id="coAmount" step="0.01" value="' + (c && c.amount !== undefined ? c.amount : '') + '"></div>' +
      '<div class="field"><label for="coRecurrence">Repeats</label><select id="coRecurrence">' + recs + '</select></div>' +
      '<div class="field"><label for="coUntil">Repeat until (blank = still paying)</label><input type="date" id="coUntil" value="' + esc(c && c.until ? c.until : '') + '"></div>' +
      /* Orthogonal to the category on purpose: R&D arrives as hardware, as a
         contractor, as a one-off licence, so a "CAPEX" category could not hold
         it without making you abandon the category that already describes it. */
      '<div class="field"><label for="coCapex">Kind of money</label><select id="coCapex">' +
        '<option value=""' + (c && c.capex ? '' : ' selected') + '>Operating — what it costs to run</option>' +
        '<option value="1"' + (c && c.capex ? ' selected' : '') + '>One-off build (R&amp;D / capex)</option>' +
      '</select></div>' +
      '<div class="field full"><label for="coNote">Notes</label><textarea id="coNote" rows="2" maxlength="2000">' + esc(c && c.note ? c.note : '') + '</textarea></div>' +
      '<div class="event-form-actions">' +
      '<button class="btn primary" id="coSave">' + (c ? 'Save cost' : 'Add cost') + '</button>' +
      '<button class="btn" id="coCancel">Cancel</button>' +
      (c ? '<span class="spacer"></span><button class="btn danger" id="coDelete">Delete</button>' : '') +
      '</div></div>';

    document.getElementById('coCancel').addEventListener('click', closeCostForm);
    if (c) {
      document.getElementById('coDelete').addEventListener('click', function () {
        if (!confirm('Delete this ' + fmtMoney(c.amount) + ' cost?')) return;
        removeCost(c.id);
        closeCostForm();
        renderAll();
        toast('Cost deleted.');
      });
    }
    document.getElementById('coSave').addEventListener('click', function () {
      var date = document.getElementById('coDate').value;
      var amount = document.getElementById('coAmount').value;
      if (!date) { toast('A cost needs the date it was charged.'); return; }
      if (amount === '') { toast('A cost needs an amount.'); return; }
      var until = document.getElementById('coUntil').value;
      if (until && until < date) { toast('The repeat-until date is before the first charge.'); return; }
      var rec = document.getElementById('coRecurrence').value;
      putCost({
        id: c ? c.id : newId('co'),
        date: date,
        category: document.getElementById('coCategory').value,
        label: document.getElementById('coLabel').value.trim() || undefined,
        amount: Number(amount),
        recurrence: rec === 'none' ? undefined : rec,
        until: rec === 'none' || !until ? undefined : until,
        capex: document.getElementById('coCapex').value ? true : undefined,
        note: document.getElementById('coNote').value.trim() || undefined
      });
      closeCostForm();
      renderAll();
      toast(c ? 'Cost saved.' : 'Cost added.');
    });
    document.getElementById('coLabel').focus();
  }

  function closeCostForm() {
    var host = document.getElementById('csCostForm');
    host.classList.add('hidden');
    host.innerHTML = '';
  }

  /* --------------------------------------------------------------- csv */

  function csvLine(cols, row) {
    return cols.map(function (k) {
      var v = String(row[k] === undefined || row[k] === null ? '' : row[k]);
      return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    }).join(',');
  }

  /* Two exports, because there are two collections and folding an ad spot into
     a cost row would throw away the platform, the run window and the counts —
     the whole reason a spot is its own thing. */
  function costsCSV() {
    var cols = ['date', 'category', 'kind', 'label', 'amount', 'recurrence', 'until', 'note'];
    var lines = [cols.join(',')];
    costList().slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (c) {
      lines.push(csvLine(cols, {
        date: c.date, category: c.category, kind: c.capex ? 'capex' : 'operating',
        label: c.label || '', amount: num(c.amount),
        recurrence: c.recurrence || 'none', until: c.until || '', note: c.note || ''
      }));
    });
    return lines.join('\n');
  }

  function adsCSV() {
    var cols = ['start', 'end', 'name', 'platform', 'cost', 'impressions', 'clicks',
      'reported_installs', 'ctr', 'cost_per_click', 'url', 'note'];
    var lines = [cols.join(',')];
    CS.perAd(ads(), EVER.from, EVER.to).rows.slice().sort(function (a, b) {
      return a.start < b.start ? -1 : 1;
    }).forEach(function (r) {
      lines.push(csvLine(cols, {
        start: r.start, end: r.end || '', name: r.name, platform: r.platform,
        cost: r.spend, impressions: r.impressions || '', clicks: r.clicks || '',
        reported_installs: r.installs || '',
        ctr: r.ctr === null ? '' : r.ctr.toFixed(2),
        cost_per_click: r.cpc === null ? '' : r.cpc.toFixed(2),
        url: r.ad.url || '', note: r.ad.note || ''
      }));
    });
    return lines.join('\n');
  }

  /* ------------------------------------------------------------ wiring */

  /* A <summary> toggles its card when clicked, including when the click landed
     on a button inside it — so "New ad spot" would open the form and close the
     card it opens into. Cancelling the default keeps the button's own listener
     (preventDefault stops the toggle, not the propagation). */
  /* Opening a form inside a collapsed accordion would render it where nobody
     can see it, and the press would read as "nothing happened". */
  function revealCard(el) {
    var d = el && el.closest ? el.closest('details.acc') : null;
    if (d) d.open = true;
    return el;
  }

  function wireAccordions() {
    document.querySelectorAll('details.acc > summary').forEach(function (sum) {
      sum.addEventListener('click', function (ev) {
        if (ev.target.closest('button, input, select, a')) ev.preventDefault();
      });
    });
  }

  function wireCosts() {
    document.getElementById('csGoEdit').addEventListener('click', function () {
      setView('data');
      var head = revealCard(document.getElementById('csAdTable'));
      if (head) setTimeout(function () { head.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60);
    });
    document.getElementById('csAdAdd').addEventListener('click', function () {
      if (document.getElementById('csAdForm').innerHTML) closeAdForm(); else openAdForm(null);
    });
    document.getElementById('csCostAdd').addEventListener('click', function () {
      if (document.getElementById('csCostForm').innerHTML) closeCostForm(); else openCostForm(null);
    });
    document.getElementById('csExport').addEventListener('click', function () {
      download('autonomic-costs-' + today() + '.csv', costsCSV(), 'text/csv');
    });
    document.getElementById('csAdExport').addEventListener('click', function () {
      download('autonomic-ad-spots-' + today() + '.csv', adsCSV(), 'text/csv');
    });
  }

  function wireLinks() {
    var add = document.getElementById('lkAdd');
    if (add) add.addEventListener('click', function () {
      if (document.getElementById('lkForm').innerHTML) closeLinkForm(); else openLinkForm(null);
    });
    var again = document.getElementById('lkRepublish');
    if (again) again.addEventListener('click', republishLinks);
  }

  /* --------------------------------------------------------- view: data */

  function entryKey(date, plat) { return date + '|' + plat; }
  function findEntry(date, plat) {
    for (var i = 0; i < db.entries.length; i++) {
      if (db.entries[i].date === date && db.entries[i].platform === plat) return db.entries[i];
    }
    return null;
  }
  function upsert(rec) {
    var e = findEntry(rec.date, rec.platform);
    if (e) Object.assign(e, rec);
    else db.entries.push(rec);
    db.entries.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : a.platform < b.platform ? -1 : 1; });
    save(); invalidate();
  }

  /* The Data view is the bulk grid plus the single-day form — the grid is built
     once by wireBulk() and only rebuilt when the store changes underneath it,
     so switching tabs never discards half-typed rows. */
  function renderData() {
    if (!bulkRows.length) buildBulkGrid();
    renderSaleEntry();
    renderCostEntry();
    renderEventList();
    /* Permission can be revoked in the browser's own settings while the page
       is open, so the line is re-read on arrival rather than written once. */
    syncNotifyUI();
    /* The background half is re-read on arrival for the same reason, plus one
       of its own: the VAPID parameter can be CREATED while the page is open,
       and that is precisely what somebody following the "no push keys set"
       line has just gone off to do. Wiring it once meant the card that told
       them what to do could not notice them doing it. */
    bgRefresh();
  }

  /* ------------------------------------------------------ view: forecast */

  /**
   * 'monthly' used to be the default, so every saved UI carries it whether or
   * not anyone chose it — and leaving those on a single-price model is exactly
   * the thing the ledger was added to fix. A model the user never pressed a
   * button for is upgraded to the mix once; `modelChosen` is stamped the moment
   * they do press one, so a deliberate "all monthly" is never overridden.
   */
  function fcModel() {
    var fc = state.fc || (state.fc = {});
    if (!fc.modelChosen && fc.model === 'monthly') fc.model = 'mix';
    return fc.model || 'mix';
  }
  function fcIsSub() { return fcModel() !== 'onetime'; }

  function fcMetric() { return (state.fc && state.fc.metric) || 'cash'; }

  /* Which forecast is on screen, said in words above the numbers. The default
     IS "current pace" — the assumptions read off your own data with installs
     held flat — and the moment a slider moves the line says so and names what
     changed, so a tweaked forecast can never be mistaken for the baseline. */
  var FC_LEVERS = ['installs', 'growth', 'conv', 'price', 'monthlyPrice', 'annualPrice', 'annualShare', 'churn', 'annualRenew'];
  function renderFcMode(a) {
    var host = document.getElementById('fcMode');
    if (!host) return;
    var changed = FC_LEVERS.filter(fcIsOverridden).map(function (k) {
      var c = FC_CONTROLS.filter(function (x) { return x.key === k; })[0];
      return c ? c.label.toLowerCase() : k;
    });
    var pace = fmtInt(fcValue('installs', a)) + ' installs a day, ' +
      fcValue('conv', a).toFixed(2) + '% converting' +
      (fcIsSub() ? ', ' + fcValue('churn', a).toFixed(1) + '% monthly churn' : '');
    host.innerHTML = changed.length
      ? '<span class="pill warn">Adjusted</span> You changed ' + esc(changed.join(', ')) +
        '. <button class="linkbtn" id="fcPaceLink">Back to current pace</button>'
      : '<span class="pill green">Current pace</span> If you keep doing exactly what you are doing now: ' + esc(pace) +
        ', today\u2019s plan mix and prices, no growth.';
    var link = document.getElementById('fcPaceLink');
    if (link) link.addEventListener('click', fcCurrentPace);
  }
  function fcCurrentPace() {
    state.fc = { horizon: (state.fc && state.fc.horizon) || 12, model: fcModel(),
      modelChosen: state.fc && state.fc.modelChosen, metric: fcMetric() };
    saveUI();
    renderForecast();
  }

  function renderForecastControls(a) {
    var host = document.getElementById('fcControls');
    var model = fcModel();
    host.innerHTML = FC_CONTROLS.filter(function (c) {
      if (c.subsOnly && !fcIsSub()) return false;
      if (c.only && c.only.indexOf(model) === -1) return false;
      return true;
    }).map(function (c) {
      var v = fcValue(c.key, a), act = fcActualFor(c.key, a);
      var min = c.min(a), max = c.max(a);
      if (v > max) max = Math.ceil(v);
      return '<div class="ctrl' + (fcIsOverridden(c.key) ? ' modified' : '') + '">' +
        '<div class="ctrl-head"><label for="fc_' + c.key + '">' + esc(c.label) + '</label>' +
        '<span class="ctrl-unit">' + esc(c.unit || '') + '</span>' +
        '<input class="ctrl-val" type="number" data-fc-num="' + c.key + '" step="' + c.step +
          '" value="' + (Math.round(v * 100) / 100) + '" aria-label="' + esc(c.label) + '">' +
        '</div>' +
        '<input type="range" id="fc_' + c.key + '" data-fc="' + c.key + '" min="' + min + '" max="' + max +
          '" step="' + c.step + '" value="' + v + '">' +
        '<div class="ctrl-foot">' +
          (c.note ? esc(c.note)
            : (c.derived && c.derived(a) ? esc(c.derived(a))
              : (c.needsSales && !a.hasSales ? 'no sales on record yet — assumption'
                : 'from your data: ' + c.fmt(act)))) +
          (fcIsOverridden(c.key) ? ' <button class="linkbtn" data-fc-reset="' + c.key + '">reset</button>'
            : (c.apply && c.apply(a) !== null ? ' <button class="linkbtn" data-fc-apply="' + c.key + '" data-v="' + c.apply(a) + '">apply it</button>' : '')) +
        '</div></div>';
    }).join('');
  }

  function renderForecast(opts) {
    var sc = fcScenarios();
    var a = sc.actuals, exp = sc.expected, bear = sc.bear, bull = sc.bull;
    var model = fcModel(), months = sc.assume.months;
    var cur = db.settings.currency || '$';
    /* The annual renewal slider's default follows the churn slider, so it is
       read off the run rather than off the data. */
    a.annualRenew = sc.assume.annualRenew * 100;
    renderFcMode(a);

    if (!(opts && opts.keepControls)) renderForecastControls(a);
    document.getElementById('fcLagNote').textContent = wallExit();
    document.getElementById('fcScope').textContent =
      labelFull(addDays(asOf(), 1)) + ' → ' + labelFull(fcEndDate()) +
      (fcPlatform() === 'all' ? '' : ' · ' + platName(fcPlatform()));
    ['fcHorizon', 'fcModel', 'fcMetric'].forEach(function (id) {
      var hostEl = document.getElementById(id);
      var want = id === 'fcHorizon' ? String(months) : id === 'fcMetric' ? fcMetric() : model;
      Array.prototype.forEach.call(hostEl.children, function (c) {
        c.setAttribute('aria-pressed', c.dataset.v === want ? 'true' : 'false');
      });
    });

    var mrrLabel = model === 'onetime' ? 'Monthly revenue' : 'MRR';
    document.getElementById('fcMrrHint').textContent = model === 'onetime'
      ? 'One-time purchases do not recur, so every bar is new buyers.'
      : 'Expected case. Renewals are everyone already subscribed plus everyone the forecast signs up, charged again on their renewal date after churn: monthly plans each month, annual plans once a year, which is why the annual renewals arrive as a lump twelve months after a busy month.';

    /* ---- tiles ---- */
    var rangeMeta = function (lo, hi, f) { return 'bear ' + f(lo) + ' · optimistic ' + f(hi); };
    var firstFull = exp.months.length > 1 && exp.months[0].days < 28 ? exp.months[1] : exp.months[0];
    document.getElementById('fcTiles').innerHTML = [
      tile({
        label: mrrLabel + ' in ' + fcEndLabel(), color: ENTITY.revenue, value: fmtMoney(exp.endMrr),
        meta: rangeMeta(bear.endMrr, bull.endMrr, fmtMoney) +
          (model === 'onetime' ? '' : ' · ' + fmtMoney(a.startMrr) + ' today')
      }),
      tile({
        label: model === 'onetime' ? 'Annual run-rate' : 'ARR in ' + fcEndLabel(),
        color: ENTITY.revenue, value: fmtMoney(exp.endMrr * 12),
        meta: rangeMeta(bear.endMrr * 12, bull.endMrr * 12, fmtMoney) + ' · ' + mrrLabel + ' × 12'
      }),
      tile({
        label: 'Cash collected by ' + fcEndLabel(), color: ENTITY.sales, value: fmtMoney(exp.totalBookings),
        meta: rangeMeta(bear.totalBookings, bull.totalBookings, fmtMoney) +
          (model === 'onetime' ? ''
            : ' · ' + fmtMoney(exp.totalFresh) + ' new purchases, ' + fmtMoney(exp.totalBookings - exp.totalFresh) + ' renewals') +
          ' · before the ' + storeCut() + '% store cut (' + fmtMoney(exp.totalBookings * (1 - storeCut() / 100)) + ' after)'
      }),
      tile({
        label: 'Cash, next 30 days', value: fmtMoney(exp.bookingsNext30), smallValue: true,
        meta: rangeMeta(bear.bookingsNext30, bull.bookingsNext30, fmtMoney) +
          ' · new purchases plus every renewal that falls due'
      }),
      model === 'onetime' ? null : tile({
        /* The answer to "why is three years barely better than one". */
        label: 'Where MRR levels off', color: ENTITY.revenue,
        value: exp.plateauMrr === null ? '–' : fmtMoney(exp.plateauMrr), smallValue: true,
        meta: exp.plateauMrr === null
          ? 'with no churn the book never stops growing'
          : 'at today’s install rate, when the subscribers leaving each month equal the ' +
            fmtMoney(exp.newMrrPerMonth) + ' of MRR joining. Churn, conversion and installs move it; a longer horizon does not'
      }),
      tile({
        label: (model === 'onetime' ? 'Buyers by ' : 'Paying users in ') + fcEndLabel(),
        color: ENTITY.trialEnd, value: fmtInt(model === 'onetime' ? a.payers + exp.totalConv : exp.endPayers),
        meta: model === 'onetime'
          ? 'starting from ' + fmtInt(a.payers) + ' today'
          : rangeMeta(bear.endPayers, bull.endPayers, fmtInt) + ' · from ' +
            fmtInt(a.startMonthly + a.startAnnual) + ' on the books today',
        split: model === 'onetime' ? null : [
          { name: 'Monthly', color: planColor('monthly'), value: fmtInt(exp.endMonthly) },
          { name: 'Annual', color: planColor('annual'), value: fmtInt(exp.endAnnual) }
        ]
      }),
      tile({
        label: 'New installs by ' + fcEndLabel(), color: ENTITY.downloads, value: fmtInt(exp.totalInstalls),
        meta: rangeMeta(bear.totalInstalls, bull.totalInstalls, fmtInt) +
          (firstFull ? ' · about ' + fmtInt(firstFull.installs) + ' in ' + labelMonth(firstFull.key) : '')
      }),
      tile({
        label: 'New paying users', color: ENTITY.wallHit, value: fmtInt(exp.totalConv),
        meta: rangeMeta(bear.totalConv, bull.totalConv, fmtInt) +
          (firstFull ? ' · about ' + fmtInt(firstFull.conv) + ' a month' : '')
      }),
      tile({
        /* New money only. It used to divide ALL recognised revenue, the book
           you already have included, by new installs — crediting today's
           subscribers to installs that have not happened yet. */
        label: 'Cash per new install', value: fmtMoney(exp.totalInstalls ? exp.totalFresh / exp.totalInstalls : 0),
        smallValue: true, meta: 'first payments from new subscribers ÷ new installs, renewals left out'
      })
    ].filter(Boolean).join('');

    /* ---- charts ---- */
    var x = exp.months.map(function (m) { return bucketLabel(m.key, 'month'); });
    var pick = function (run, field) { return run.months.map(function (m) { return m[field]; }); };
    var moneyTick = function (v) { return cur + Math.round(v).toLocaleString(); };

    function bandChart(id, field, fmt, tickFmt, extra) {
      drawChart(id, {
        x: x, height: id === 'fcRevenue' ? 340 : 260, format: fmt, xLabel: 'Month',
        yTickFormat: tickFmt,
        series: [
          { key: 'band', name: 'Bear – optimistic', color: ENTITY.revenue, type: 'band',
            values: pick(bull, field), base: pick(bear, field), format: fmt },
          { key: 'exp', name: 'Expected', color: ENTITY.downloads, type: 'line',
            values: pick(exp, field), format: fmt }
        ].concat(extra || [])
      });
    }

    /* One quantity per tab. Cash and recognised revenue used to share this
       chart with the band drawn on recognised and the dashed line on cash, so
       "expected" sat BELOW "cash collected" and looked like the worse case.
       They are different measures — cash lands the day an annual plan is
       bought, recognised revenue spreads it over the year — and each now gets
       its own band. */
    var metric = fcMetric();
    var METRIC = {
      cash: { field: 'cumBookings', title: 'Cash collected, cumulative',
        hint: 'Money in the bank from the start of the forecast: every new purchase plus every renewal that falls due, before the store cut. An annual plan lands here in full on the day it is bought, which is why this runs ahead of recognised revenue.' },
      mrr: { field: 'mrr', title: mrrLabel,
        hint: 'Recurring revenue at the end of each month. An annual plan counts as a twelfth of its yearly price, so monthly and annual can be added. It flattens once the subscribers leaving each month match the ones joining — see the tile above.' },
      arr: { field: 'arr', title: model === 'onetime' ? 'Annual run-rate' : 'ARR',
        hint: 'MRR × 12: the yearly revenue the book would bring in if it stood still at that month.' },
      recognised: { field: 'cumRevenue', title: 'Recognised revenue, cumulative',
        hint: 'Revenue earned rather than cash received: each subscription counts for the months it covers, so an annual plan bought today is spread across the next twelve. Lower than cash whenever annual plans are being sold, and the gap is revenue you have been paid for and not yet delivered.' }
    };
    var M = METRIC[metric] || METRIC.cash;
    document.getElementById('fcMainTitle').textContent = M.title;
    document.getElementById('fcMainHint').textContent = M.hint + ' The shaded band runs from the bear case to the optimistic one; the line is the expected case.';
    bandChart('fcRevenue', M.field, fmtMoney, moneyTick);

    /* Cash in per month, new vs renewals: where the money in the tile above
       comes from, and the part the old model left out entirely. */
    drawChart('fcCash', {
      x: x, height: 260, format: fmtMoney, yTickFormat: moneyTick, stacked: true,
      series: [
        { key: 'fresh', name: 'New purchases', color: ENTITY.sales, type: 'bar', values: pick(exp, 'freshCash') },
        { key: 'renew', name: 'Renewals', color: planColor('annual'), type: 'bar', values: pick(exp, 'renewCash') }
      ]
    });
    drawChart('fcPayers', {
      x: x, height: 260, format: fmtInt, stacked: true,
      series: model === 'onetime'
        ? [{ key: 'p', name: 'Buyers', color: ENTITY.trialEnd, type: 'area', values: pick(exp, 'payers') }]
        : [
          { key: 'mo', name: 'Monthly', color: planColor('monthly'), type: 'area', values: pick(exp, 'monthlyPayers') },
          { key: 'an', name: 'Annual', color: planColor('annual'), type: 'area', values: pick(exp, 'annualPayers') }
        ]
    });

    drawChart('fcInstalls', {
      x: x, height: 260, format: fmtInt,
      series: [{ key: 'inst', name: 'New installs', color: ENTITY.downloads, type: 'bar', values: pick(exp, 'installs') }]
    });
    drawChart('fcConv', {
      x: x, height: 260, format: fmtInt,
      series: [{ key: 'conv', name: 'New paying users', color: ENTITY.sales, type: 'bar', values: pick(exp, 'conv') }]
    });

    /* ---- month table ---- */
    var sub = model !== 'onetime';
    var head = '<tr><th>Month</th><th class="money">New installs</th><th class="money">New paying</th>' +
      (model === 'mix' ? '<th class="money">New monthly</th><th class="money">New annual</th>' : '') +
      '<th class="money">' + (sub ? 'Paying users' : 'Buyers') + '</th><th class="money">' + esc(mrrLabel) + '</th>' +
      (sub ? '<th class="money">Cash: new</th><th class="money">Cash: renewals</th>' : '') +
      '<th class="money">Cash in</th><th class="money">Cash to date</th><th class="money">Bear – optimistic (to date)</th>' +
      (sub ? '<th class="money">Recognised</th>' : '') + '</tr>';
    var body = exp.months.map(function (m, i) {
      return '<tr><td>' + bucketLabel(m.key, 'month').full + (m.days < 28 ? ' <span class="note">(' + m.days + ' days)</span>' : '') + '</td>' +
        '<td class="money">' + fmtInt(m.installs) + '</td>' +
        '<td class="money">' + fmtInt(m.conv) + '</td>' +
        (model === 'mix' ? '<td class="money">' + fmtInt(m.newMonthly) + '</td><td class="money">' + fmtInt(m.newAnnual) + '</td>' : '') +
        '<td class="money">' + fmtInt(m.payers) + '</td>' +
        '<td class="money">' + fmtMoney(m.mrr) + '</td>' +
        (sub ? '<td class="money">' + fmtMoney(m.freshCash) + '</td><td class="money">' + fmtMoney(m.renewCash) + '</td>' : '') +
        '<td class="money"><b>' + fmtMoney(m.bookings) + '</b></td>' +
        '<td class="money">' + fmtMoney(m.cumBookings) + '</td>' +
        '<td class="money note">' + fmtMoney(bear.months[i] ? bear.months[i].cumBookings : 0) + ' – ' +
          fmtMoney(bull.months[i] ? bull.months[i].cumBookings : 0) + '</td>' +
        (sub ? '<td class="money">' + fmtMoney(m.revenue) + '</td>' : '') + '</tr>';
    }).join('');
    document.getElementById('fcTable').innerHTML =
      '<div class="table-scroll full"><table><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';

    return sc;
  }

  function fcExportText() {
    var sc = fcScenarios(), exp = sc.expected, bear = sc.bear, bull = sc.bull;
    var o = sc.assume, model = fcModel();
    var L = [];
    L.push('# Autonomic — forecast');
    L.push('Base date: ' + labelFull(asOf()) + ' · through ' + fcEndLabel() + ' · ' +
      (model === 'onetime' ? 'one-time purchase'
        : model === 'annual' ? 'annual subscription only'
        : model === 'monthly' ? 'monthly subscription only'
        : 'plan mix — monthly and annual'));
    L.push('Platform: ' + (o.platform === 'all' ? 'combined' : platName(o.platform)));
    L.push('');
    L.push('## Assumptions (expected case)');
    L.push('New installs/day        ' + fmtInt(o.installs));
    L.push('Install growth/month    ' + (o.growth * 100).toFixed(1) + '%');
    L.push('Convert rate at wall    ' + (o.conv * 100).toFixed(2) + '%');
    if (model === 'onetime') {
      L.push('Price per buyer         ' + fmtMoney(o.price));
    } else {
      if (model !== 'annual') L.push('Monthly plan price      ' + fmtMoney(o.monthlyPrice));
      if (model !== 'monthly') L.push('Annual plan price       ' + fmtMoney(o.annualPrice));
      if (model === 'mix') L.push('Choose annual           ' + (o.annualShare * 100).toFixed(0) + '%');
      L.push('Monthly churn           ' + (o.churn * 100).toFixed(2) + '%');
      if (model !== 'monthly') L.push('Annual plans renewing   ' + (o.annualRenew * 100).toFixed(0) + '%');
      L.push('Starting monthly subs   ' + fmtInt(o.startMonthly));
      L.push('Starting annual subs    ' + fmtInt(o.startAnnual));
    }
    L.push('Scenario spread         ±' + fcValue('spread', sc.actuals) + '%');
    L.push('');
    L.push('## Outcome by ' + fcEndLabel() + ' (bear / expected / optimistic)');
    L.push((model === 'onetime' ? 'Monthly revenue  ' : 'MRR              ') +
      fmtMoney(bear.endMrr) + ' / ' + fmtMoney(exp.endMrr) + ' / ' + fmtMoney(bull.endMrr));
    L.push('ARR              ' + fmtMoney(bear.endMrr * 12) + ' / ' + fmtMoney(exp.endMrr * 12) + ' / ' + fmtMoney(bull.endMrr * 12));
    if (exp.plateauMrr !== null && model !== 'onetime') L.push('MRR levels off at ' + fmtMoney(exp.plateauMrr) + ' (expected, at today\u2019s install rate)');
    L.push('Cash collected   ' + fmtMoney(bear.totalBookings) + ' / ' + fmtMoney(exp.totalBookings) + ' / ' + fmtMoney(bull.totalBookings));
    L.push('Recognised rev   ' + fmtMoney(bear.totalRevenue) + ' / ' + fmtMoney(exp.totalRevenue) + ' / ' + fmtMoney(bull.totalRevenue));
    L.push('Paying users     ' + fmtInt(bear.endPayers) + ' / ' + fmtInt(exp.endPayers) + ' / ' + fmtInt(bull.endPayers));
    L.push('New installs     ' + fmtInt(bear.totalInstalls) + ' / ' + fmtInt(exp.totalInstalls) + ' / ' + fmtInt(bull.totalInstalls));
    L.push('New conversions  ' + fmtInt(bear.totalConv) + ' / ' + fmtInt(exp.totalConv) + ' / ' + fmtInt(bull.totalConv));
    L.push('');
    L.push('## Month by month (expected)');
    L.push(pad2('month', 12) + padL('installs', 10) + padL('new paying', 12) +
      padL('paying', 9) + padL('mrr', 12) + padL('recognised', 12) + padL('cash new', 12) +
      padL('cash renew', 12) + padL('cash in', 12) + padL('cum cash', 13));
    exp.months.forEach(function (m) {
      L.push(pad2(m.key.slice(0, 7), 12) + padL(fmtInt(m.installs), 10) + padL(fmtInt(m.conv), 12) +
        padL(fmtInt(m.payers), 9) + padL(fmtMoney(m.mrr), 12) + padL(fmtMoney(m.revenue), 12) +
        padL(fmtMoney(m.freshCash), 12) + padL(fmtMoney(m.renewCash), 12) +
        padL(fmtMoney(m.bookings), 12) + padL(fmtMoney(m.cumBookings), 13));
    });
    return L.join('\n');
  }

  function wireForecast() {
    var host = document.getElementById('fcControls');
    host.addEventListener('input', function (ev) {
      var slider = ev.target.closest('input[data-fc]');
      var box = ev.target.closest('input[data-fc-num]');
      var key = slider ? slider.dataset.fc : box ? box.dataset.fcNum : null;
      if (!key) return;
      var v = +ev.target.value;
      if (isNaN(v)) return;
      state.fc = state.fc || {};
      state.fc[key] = v;
      saveUI();
      // mirror the value into the sibling control without rebuilding the grid,
      // which would yank the slider out from under the pointer mid-drag
      var ctrl = ev.target.closest('.ctrl');
      if (ctrl) {
        ctrl.classList.add('modified');
        var other = slider ? ctrl.querySelector('input[data-fc-num]') : ctrl.querySelector('input[data-fc]');
        if (other && other !== document.activeElement) other.value = Math.round(v * 100) / 100;
      }
      renderForecast({ keepControls: true });
    });

    // once the drag or edit finishes it is safe to rebuild (new max, reset link)
    host.addEventListener('change', function (ev) {
      if (ev.target.closest('input[data-fc], input[data-fc-num]')) renderForecast();
    });

    host.addEventListener('click', function (ev) {
      var ap = ev.target.closest('[data-fc-apply]');
      if (ap) {
        state.fc = state.fc || {};
        state.fc[ap.dataset.fcApply] = +ap.dataset.v;
        saveUI();
        renderForecast();
        return;
      }
      var b = ev.target.closest('[data-fc-reset]');
      if (!b) return;
      if (state.fc) state.fc[b.dataset.fcReset] = null;
      saveUI();
      renderForecast();
    });

    document.body.addEventListener('click', function (ev) {
      var mb = ev.target.closest('#fcMetric button');
      if (mb) {
        state.fc = state.fc || {};
        state.fc.metric = mb.dataset.v;
        saveUI();
        renderForecast({ keepControls: true });
        return;
      }
      var b = ev.target.closest('#fcHorizon button, #fcModel button');
      if (!b) return;
      state.fc = state.fc || {};
      state.fc[b.parentElement.id === 'fcHorizon' ? 'horizon' : 'model'] =
        b.parentElement.id === 'fcHorizon' ? +b.dataset.v : b.dataset.v;
      if (b.parentElement.id === 'fcModel') state.fc.modelChosen = true;
      saveUI();
      renderForecast();
    });

    document.getElementById('fcReset').addEventListener('click', function () {
      fcCurrentPace();
      toast('Back to current pace: your own numbers, held where they are today.');
    });

    document.getElementById('fcExport').addEventListener('click', function () {
      copyText(fcExportText())
        .then(function () { toast('Forecast copied to the clipboard.'); })
        .catch(function () { toast('Could not reach the clipboard — check the browser permission.'); });
    });
  }

  /* ---------------------------------------------------- bulk entry grid */

  var BULK_COLS = [
    { f: 'downloads', label: 'Downloads' },
    { f: 'impressions', label: 'Impressions' },
    { f: 'pageViews', label: 'Page views' },
    { f: 'updates', label: 'Updates' },
    { f: 'notes', label: 'Note', text: true }
  ];
  var MAX_BULK_ROWS = 400;
  var bulkRows = [];        // [{date, platform, existing}]
  var lastBulkCell = null;  // {r, c} — where "fill down" starts

  function bulkPlatforms() {
    var v = document.getElementById('bPlatform').value;
    return v === 'both' ? ['ios', 'android'] : [v];
  }

  function buildBulkGrid() {
    var from = document.getElementById('bFrom').value;
    var to = document.getElementById('bTo').value;
    if (!from || !to) { toast('Pick a from and to date.'); return; }
    if (from > to) { var t = from; from = to; to = t;
      document.getElementById('bFrom').value = from; document.getElementById('bTo').value = to; }

    var plats = bulkPlatforms();
    bulkRows = [];
    var truncated = false;
    for (var d = from; d <= to; d = addDays(d, 1)) {
      for (var i = 0; i < plats.length; i++) {
        if (bulkRows.length >= MAX_BULK_ROWS) { truncated = true; break; }
        bulkRows.push({ date: d, platform: plats[i], existing: !!findEntry(d, plats[i]) });
      }
      if (truncated) break;
    }
    lastBulkCell = null;

    var head = '<tr><th>Date</th><th style="text-align:left">Platform</th>' +
      BULK_COLS.map(function (c) { return '<th>' + c.label + '</th>'; }).join('') + '<th></th></tr>';

    var body = bulkRows.map(function (row, r) {
      var e = findEntry(row.date, row.platform) || {};
      return '<tr' + (row.existing ? ' class="existing"' : '') + '>' +
        '<td>' + labelFull(row.date) + '</td>' +
        '<td style="text-align:left"><span class="pill ' + row.platform + '">' + PLATFORMS[row.platform] + '</span></td>' +
        BULK_COLS.map(function (c, ci) {
          var v = e[c.f];
          v = (v === null || v === undefined || v === '') ? '' : v;
          return '<td>' + (c.text
            ? '<input type="text" class="note-cell" data-r="' + r + '" data-c="' + ci + '" value="' + esc(v) + '">'
            : '<input type="number" step="any" min="0" data-r="' + r + '" data-c="' + ci + '" value="' + esc(v) + '">') + '</td>';
        }).join('') +
        '<td>' + (row.existing
          ? '<button class="btn sm danger" data-del="' + entryKey(row.date, row.platform) + '">Delete</button>'
          : '') + '</td></tr>';
    }).join('');

    document.getElementById('bulkGrid').innerHTML = bulkRows.length
      ? '<div class="table-scroll"><table><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>'
      : '<div class="empty">That range produced no rows.</div>';

    var already = bulkRows.filter(function (x) { return x.existing; }).length;
    document.getElementById('bulkCount').textContent =
      bulkRows.length + ' rows' + (already ? ' · ' + already + ' already have data (marked •)' : '') +
      (truncated ? ' · capped at ' + MAX_BULK_ROWS : '');
    document.getElementById('bStatus').textContent = '';
  }

  function bulkCell(r, c) {
    return document.querySelector('#bulkGrid input[data-r="' + r + '"][data-c="' + c + '"]');
  }

  function bulkPaste(ev) {
    var input = ev.target.closest('input[data-r]');
    if (!input) return;
    var text = (ev.clipboardData || window.clipboardData).getData('text');
    if (!text) return;
    // a single plain value: let the browser handle it normally
    if (!/[\t\n\r]/.test(text) && text.indexOf(',') === -1) return;
    ev.preventDefault();

    var lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
    var sep = text.indexOf('\t') !== -1 ? '\t' : ',';
    var r0 = +input.dataset.r, c0 = +input.dataset.c, filled = 0;

    lines.forEach(function (line, dr) {
      line.split(sep).forEach(function (cell, dc) {
        var el = bulkCell(r0 + dr, c0 + dc);
        if (!el) return;
        var val = cell.trim().replace(/^"|"$/g, '');
        el.value = el.type === 'number' ? (val === '' ? '' : String(cleanNum(val))) : val;
        el.classList.add('dirty');
        filled++;
      });
    });
    document.getElementById('bStatus').textContent = 'Pasted ' + filled + ' cells — not saved yet.';
  }

  function bulkFillDown() {
    var cols = lastBulkCell ? [lastBulkCell.c] : BULK_COLS.map(function (c, i) { return i; });
    var startR = lastBulkCell ? lastBulkCell.r : 0;
    var n = 0;
    cols.forEach(function (c) {
      var src = bulkCell(startR, c);
      if (!src || src.value === '') return;
      for (var r = startR + 1; r < bulkRows.length; r++) {
        var el = bulkCell(r, c);
        if (!el) continue;
        el.value = src.value;
        el.classList.add('dirty');
        n++;
      }
    });
    document.getElementById('bStatus').textContent = n
      ? 'Filled ' + n + ' cells down' + (lastBulkCell ? ' from the selected cell' : ' from the first row') + ' — not saved yet.'
      : 'Nothing to fill down — put a value in a cell first.';
  }

  function bulkSave() {
    if (!bulkRows.length) { toast('Build a grid first.'); return; }
    var saved = 0, skipped = 0;
    bulkRows.forEach(function (row, r) {
      var rec = { date: row.date, platform: row.platform };
      var any = false;
      BULK_COLS.forEach(function (c, ci) {
        var el = bulkCell(r, ci);
        var raw = el ? el.value.trim() : '';
        if (raw !== '') any = true;
        if (c.text) rec.notes = raw;
        else rec[c.f] = raw === '' ? 0 : cleanNum(raw);
      });
      // a row left completely blank is not an entry — don't create an empty day
      if (!any && !row.existing) { skipped++; return; }
      if (!any && row.existing) { skipped++; return; }
      upsertQuiet(rec);
      saved++;
    });
    finishBulk();
    toast('Saved ' + saved + ' days.');
    buildBulkGrid();   // rebuild first — it resets the status line
    document.getElementById('bStatus').textContent =
      'Saved ' + saved + ' rows' + (skipped ? ' · ' + skipped + ' blank rows skipped' : '') + '.';
    renderData();
  }

  /* the grid caches entry values, so rebuild it after anything that rewrites the store */
  function refreshBulk() { if (bulkRows.length) buildBulkGrid(); }

  function wireBulk() {
    var end = asOf();
    document.getElementById('bTo').value = end;
    document.getElementById('bFrom').value = addDays(end, -6);

    document.getElementById('bBuild').addEventListener('click', buildBulkGrid);
    document.getElementById('bPlatform').addEventListener('change', buildBulkGrid);
    ['bFrom', 'bTo'].forEach(function (id) {
      document.getElementById(id).addEventListener('change', buildBulkGrid);
    });
    document.getElementById('bSave').addEventListener('click', bulkSave);
    document.getElementById('bFillDown').addEventListener('click', bulkFillDown);
    document.getElementById('bClearVals').addEventListener('click', function () {
      document.querySelectorAll('#bulkGrid input[data-r]').forEach(function (el) {
        el.value = ''; el.classList.remove('dirty');
      });
      document.getElementById('bStatus').textContent = 'Grid cleared — nothing saved yet.';
    });

    var grid = document.getElementById('bulkGrid');
    grid.addEventListener('paste', bulkPaste);
    grid.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-del]');
      if (!b) return;
      var parts = b.dataset.del.split('|');
      if (!confirm('Delete the ' + PLATFORMS[parts[1]] + ' entry for ' + labelFull(parts[0]) + '?')) return;
      db.entries = db.entries.filter(function (e) { return !(e.date === parts[0] && e.platform === parts[1]); });
      save(); invalidate();
      buildBulkGrid();
      document.getElementById('bStatus').textContent = 'Deleted ' + labelFull(parts[0]) + ' · ' + PLATFORMS[parts[1]] + '.';
      toast('Entry deleted.');
    });
    grid.addEventListener('focusin', function (ev) {
      var i = ev.target.closest('input[data-r]');
      if (i) lastBulkCell = { r: +i.dataset.r, c: +i.dataset.c };
    });
    grid.addEventListener('input', function (ev) {
      var i = ev.target.closest('input[data-r]');
      if (i) i.classList.add('dirty');
    });
    grid.addEventListener('keydown', function (ev) {
      var i = ev.target.closest('input[data-r]');
      if (!i) return;
      var r = +i.dataset.r, c = +i.dataset.c, next = null;
      if (ev.key === 'Enter' || ev.key === 'ArrowDown') next = bulkCell(r + 1, c);
      else if (ev.key === 'ArrowUp') next = bulkCell(r - 1, c);
      else return;
      ev.preventDefault();
      if (next) { next.focus(); next.select(); }
    });

    buildBulkGrid();
  }

  /* ==================================================================== forecast

     The model is a daily simulation rather than a monthly one, because the trial
     lag matters: conversions in the first `wallExit` days of the forecast come
     from installs that have ALREADY happened, so the near term is grounded in
     recorded data instead of projected. */

  var DPM = 30.4375;                      // days per average month
  var FC_WINDOW = 28;                     // lookback used to derive the defaults

  /* which platform the forecast runs on — compare mode has no single answer, so combined */
  function fcPlatform() { var k = platKeys(); return k.length === 1 ? k[0] : 'all'; }

  /* Run through the END of the month `months` ahead, so the final bucket is a whole
     month rather than a stub bar. Only the first month is partial. */
  function fcHorizonMonths() { return (state.fc && +state.fc.horizon) || 12; }
  function fcEndDate() {
    var d = parseISO(asOf());
    d.setMonth(d.getMonth() + fcHorizonMonths() + 1, 0);   // day 0 of the next month = last day
    return toISO(d);
  }
  function fcEndLabel() { return labelMonth(fcEndDate()); }

  /* Assumption defaults read straight off the data. */
  function fcActuals() {
    var p = fcPlatform(), end = asOf(), b = base();
    var recent = summarize(p, addDays(end, -(FC_WINDOW - 1)), end);
    var prior = summarize(p, addDays(end, -(2 * FC_WINDOW - 1)), addDays(end, -FC_WINDOW));
    var all = summarize(p, b.dates.length ? b.start : end, end);

    /* Average over the days actually covered by data, not a flat 28 — otherwise a
       brand-new dataset (say one day with 30 installs) reads as ~1/day. */
    var covered = b.dates.length ? Math.min(FC_WINDOW, diffDays(b.start, end) + 1) : FC_WINDOW;
    covered = Math.max(1, covered);
    var priorCovered = b.dates.length
      ? Math.max(0, Math.min(FC_WINDOW, diffDays(b.start, addDays(end, -FC_WINDOW)) + 1)) : 0;

    /* Growth needs a real prior window to compare against; with a week or less of
       history the ratio is noise, so stay flat rather than invent a trend. */
    var growth = 0;
    if (priorCovered >= 7 && prior.downloads > 0 && recent.downloads > 0) {
      growth = Math.pow((recent.downloads / covered) / (prior.downloads / priorCovered), DPM / FC_WINDOW) - 1;
      growth = Math.max(-0.5, Math.min(1, growth));
    }
    var hasSales = all.totalSales > 0;

    /* Plan-level defaults come from the LEDGER, not from `all.arppu`: an
       average across a monthly and an annual sale is a price nobody paid, and
       feeding it to a model that then divides by twelve is how an annual-heavy
       book forecasts a twelfth of its real MRR. `basis` returns null for
       anything it has not seen enough of, and null is what makes the slider
       say "assumption" instead of "from your data". */
    var six = Sales.forecastBasis(salesIndex(), addDays(end, -179), end);
    var live = Sales.summarize(salesIndex(), addDays(end, -(FC_WINDOW - 1)), end);
    /* The share of the purchase ledger's book that unattached churn has left
       standing. 1 when nothing was entered, which is every account that has
       not used the churn ledger. */
    var bookSurvival = live.grossMrr > 0 ? live.mrr / live.grossMrr : 1;

    return {
      installs: recent.downloads / covered,
      growth: growth * 100,
      conv: hasSales && all.convOfWall ? all.convOfWall : 3,
      /* Kept for the one-time model and for anything still reading a single
         price. The mix model never uses it. */
      price: hasSales && all.arppu ? all.arppu : 4.99,
      monthlyPrice: six.monthlyPrice === null ? 4.99 : six.monthlyPrice,
      annualPrice: six.annualPrice === null ? 39.99 : six.annualPrice,
      annualShare: six.annualShare === null ? 25 : six.annualShare,
      churn: six.churnPct,
      churnCancelled: six.cancelledMrr,
      churnUnattached: six.unattachedMrr,
      payers: all.totalSales,
      /* The book the forecast starts from, split by plan, so month one opens
         at the MRR you actually have rather than at payers × one price.
         SCALED DOWN by whatever unattached churn has taken off the book. The
         model's state is a payer COUNT and the counts come from purchase rows,
         which unattached churn cannot name — so it is applied as the surviving
         share of MRR rather than by subtracting subscriptions we cannot
         identify. Without this the projection opened at the gross book and
         spent six months quietly undoing churn that had already happened. */
      startMonthly: live.activeByPlan.monthly.count * bookSurvival,
      startAnnual: live.activeByPlan.annual.count * bookSurvival,
      startMrr: live.mrr,
      /* The book itself, one cohort per live subscription, so the projection
         can charge each one again on its REAL renewal date at the price it was
         actually bought at. The counts above could only say how many; without
         the dates, nobody already paying was ever charged again. */
      book: salesIndex().rows.filter(function (r) {
        return Sales.isRecurring(r.plan) && Sales.isLiveOn(r, end);
      }).map(function (r) {
        return { plan: r.plan, n: r.qty * bookSurvival, price: r.price, origin: r.date, stop: r.cancelled || null };
      }),
      hasSales: hasSales,
      hasPlans: six.units > 0,
      unknownSales: six.unknownCount,
      platform: p
    };
  }

  var FC_CONTROLS = [
    { key: 'installs', label: 'New installs / day', step: 1, fmt: function (v) { return fmtInt(v); },
      min: function () { return 0; },
      max: function (a) { return Math.max(250, Math.ceil(a.installs * 5 / 50) * 50); } },
    { key: 'growth', label: 'Install growth / month', step: 0.5, fmt: function (v) { return (v > 0 ? '+' : '') + v.toFixed(1) + '%'; },
      min: function () { return -50; }, max: function () { return 100; },
      derived: function (a) {
        return 'held flat for current pace · your last 28 days vs the 28 before: ' +
          (a.growth > 0 ? '+' : '') + a.growth.toFixed(1) + '%';
      },
      apply: function (a) { return Math.round(a.growth * 2) / 2 ? Math.round(a.growth * 2) / 2 : null; } },
    { key: 'conv', needsSales: true, label: 'Convert rate at the wall', step: 0.05, fmt: function (v) { return v.toFixed(2) + '%'; },
      min: function () { return 0; },
      max: function (a) { return Math.max(40, Math.ceil(a.conv * 3)); } },
    { key: 'price', needsSales: true, label: 'Price per paying user', step: 0.5, fmt: fmtMoney,
      only: ['onetime'],
      min: function () { return 0; },
      max: function (a) { return Math.max(100, Math.ceil(a.price * 4)); } },
    { key: 'monthlyPrice', label: 'Monthly plan price', step: 0.5, fmt: fmtMoney,
      only: ['mix', 'monthly'],
      min: function () { return 0; },
      max: function (a) { return Math.max(50, Math.ceil(a.monthlyPrice * 4)); },
      derived: function (a) { return a.hasPlans ? null : 'no monthly plan sold yet — assumption'; } },
    { key: 'annualPrice', label: 'Annual plan price', step: 1, fmt: fmtMoney,
      only: ['mix', 'annual'],
      min: function () { return 0; },
      max: function (a) { return Math.max(200, Math.ceil(a.annualPrice * 4)); },
      derived: function (a) { return a.hasPlans ? null : 'no annual plan sold yet — assumption'; } },
    /* The lever that makes this forecast different from the old one. An annual
       buyer is worth twelve months of cash today and the same MRR as a monthly
       buyer, so moving this changes the cash curve steeply and the MRR curve
       not at all — which is exactly the trade the number is there to show. */
    { key: 'annualShare', label: 'Share who choose annual', step: 1,
      fmt: function (v) { return v.toFixed(0) + '%'; },
      only: ['mix'],
      min: function () { return 0; }, max: function () { return 100; },
      derived: function (a) { return a.hasPlans ? null : 'nothing recurring sold yet — assumption'; } },
    { key: 'churn', label: 'Monthly churn', step: 0.25, fmt: function (v) { return v.toFixed(2) + '%'; },
      min: function () { return 0; }, max: function () { return 40; }, subsOnly: true,
      /* Where the measured rate came from, because the two sources are
         different evidence and the reader is about to project six months off
         it. An estimate typed off a store report is a real measurement and it
         is not the same as a cancellation you could point at. */
      derived: function (a) {
        if (a.churn === null) return 'nothing cancelled or churned yet — assumption';
        if (a.churnUnattached && !a.churnCancelled) return 'from churn you entered by hand, not per subscription';
        if (a.churnUnattached) return 'from cancellations and hand-entered churn together';
        return null;
      } },
    /* Its own lever rather than twelve months of the monthly rate compounded
       in silence. That compounding is still the default, and it is harsh — 5%
       a month is 54% renewing — but it is now a number on screen that can be
       argued with. The stores do not tell this dashboard who renewed, so there
       is nothing to measure it from yet. */
    { key: 'annualRenew', label: 'Annual plans renewing', step: 1,
      fmt: function (v) { return v.toFixed(0) + '%'; },
      only: ['mix', 'annual'],
      min: function () { return 0; }, max: function () { return 100; },
      derived: function () { return 'assumption: twelve months of the monthly churn · nothing reports renewals yet'; } },
    { key: 'spread', label: 'Scenario spread', step: 5, fmt: function (v) { return '±' + v.toFixed(0) + '%'; },
      min: function () { return 5; }, max: function () { return 80; },
      note: 'width of the bear / optimistic band' }
  ];
  /* What a control falls back to when the data cannot answer it. `churn` is
     here rather than on the actuals because a measured 0% and an unmeasurable
     one are different claims, and only the second may be replaced by 5. */
  var FC_FALLBACK = { spread: 35 };
  var FC_ASSUMED = { churn: 5 };

  /* Held at a fixed value until the user moves them, whatever the data says.
     Growth is the one that matters: the default forecast answers "if I keep
     doing exactly what I am doing now", and a trend read off two 28-day
     windows (one ad spot is enough to swing it) compounded over three years
     is a different question. The measured trend is still shown on the
     slider, with a button to apply it. */
  var FC_HELD = { growth: 0 };

  /* a control's live value: the user's override if set, else the derived actual */
  function fcValue(key, a) {
    var v = state.fc && state.fc[key];
    if (v !== null && v !== undefined && !isNaN(v)) return +v;
    if (key in FC_HELD) return FC_HELD[key];
    if (key in FC_FALLBACK) return FC_FALLBACK[key];
    var actual = a[key];
    if (actual === null || actual === undefined || isNaN(actual)) return FC_ASSUMED[key] || 0;
    return actual;
  }
  function fcIsOverridden(key) {
    var v = state.fc && state.fc[key];
    return v !== null && v !== undefined && !isNaN(v);
  }
  function fcActualFor(key, a) {
    if (key in FC_FALLBACK) return FC_FALLBACK[key];
    var v = a[key];
    return (v === null || v === undefined || isNaN(v)) ? (FC_ASSUMED[key] || 0) : v;
  }

  /**
   * One scenario run. Returns per-calendar-month rollups plus end-state totals.
   *
   * The two pools are the point. A monthly buyer and an annual buyer are the
   * same MRR at the same price per month and completely different CASH: the
   * annual one pays twelve months up front and then nothing until the plan
   * renews. Running them as one pool with one average price — which is what
   * this model did while sales were a daily total — gets both curves wrong in
   * opposite directions the moment the mix is not what the average assumed.
   *
   * `revenue` is recognised revenue, the month's share of what was sold.
   * `bookings` is cash. They differ by the annual book, and both are reported
   * rather than one of them being called "revenue" and left to be misread.
   */
  function fcRun(o) {
    var days = o.days;
    var gDaily = Math.pow(1 + o.growth, 1 / DPM) - 1;
    var lag = wallExit();
    var start = asOf();
    var sub = o.model !== 'onetime';

    var installs = new Array(days + 1);
    for (var t = 1; t <= days; t++) installs[t] = o.installs * Math.pow(1 + gDaily, t);

    var share = o.model === 'mix' ? o.annualShare
      : o.model === 'annual' ? 1
      : 0;                                    // monthly and one-time buy no annual plans

    /* EVERY subscription is a cohort that is charged again on its renewal date.
       This model used to charge a monthly buyer once and never again, and never
       renew the annual plans already on the books — so "cash" was only ever new
       purchases, it could not reflect an MRR of any size, and it grew in a
       straight line however long the horizon.

       A cohort is { plan, n, price, origin, k }: `n` subscribers who bought on
       `origin` at `price`, `k` renewals in. It is renewed on the real calendar
       date (`Sales.addMonths`, the same rule the Sales view's schedule uses),
       and the churn is taken AT the renewal — a monthly subscriber decides once
       a month, an annual one once a year — which is when a store subscription
       actually ends. The book on the day the forecast starts is seeded from the
       ledger itself, so month one opens at the MRR you actually have, at the
       prices those people actually pay, renewing on their own dates. */
    var due = {};
    var moN = 0, anN = 0, mrr = 0;
    var keepMonthly = 1 - o.churn;
    var keepAnnual = o.annualRenew;

    function termOf(c) { return c.plan === 'annual' ? 12 : 1; }
    function schedule(c) {
      for (;;) {
        c.k += 1;
        var d = Sales.addMonths(c.origin, termOf(c) * c.k);
        /* Cancelled: paid through its term and simply does not come round. */
        if (c.stop && d >= c.stop) { dropAt(c, diffDays(start, c.stop)); return; }
        var idx = diffDays(start, d);
        if (idx > days) return;
        if (idx >= 1) { (due[idx] || (due[idx] = [])).push({ c: c, kind: 'renew' }); return; }
      }
    }
    function dropAt(c, idx) {
      if (idx < 1) { remove(c, c.n); return; }
      if (idx <= days) (due[idx] || (due[idx] = [])).push({ c: c, kind: 'stop' });
    }
    function add(c) {
      if (c.plan === 'annual') anN += c.n; else moN += c.n;
      mrr += c.n * c.price / termOf(c);
    }
    function remove(c, lost) {
      if (c.plan === 'annual') anN -= lost; else moN -= lost;
      mrr -= lost * c.price / termOf(c);
      c.n -= lost;
    }

    if (sub) (o.book || []).forEach(function (b) {
      var c = { plan: b.plan, n: b.n, price: b.price, origin: b.origin, stop: b.stop, k: 0, fresh: false };
      add(c);
      schedule(c);
    });

    var months = {}, order = [];
    var cumRev = 0, cumBook = 0, cumFresh = 0, totInstalls = 0, totConv = 0, rev30 = 0, book30 = 0;

    for (var t2 = 1; t2 <= days; t2++) {
      var date = addDays(start, t2);
      var srcT = t2 - lag;
      // before the lag is up, the cohort hitting the wall is one we already recorded
      var wall = srcT >= 1 ? installs[srcT] : dayRec(o.platform, addDays(start, srcT)).downloads;
      var conv = wall * o.conv;
      var newAnnual = sub ? conv * share : 0;
      var newMonthly = sub ? conv - newAnnual : 0;

      var fresh = 0, renew = 0;
      if (!sub) {
        fresh = conv * o.price;
      } else {
        (due[t2] || []).forEach(function (ev) {
          var c = ev.c;
          if (ev.kind === 'stop') { remove(c, c.n); return; }
          remove(c, c.n * (1 - (c.plan === 'annual' ? keepAnnual : keepMonthly)));
          renew += c.n * c.price;
          schedule(c);
        });
        delete due[t2];
        [['monthly', newMonthly, o.monthlyPrice], ['annual', newAnnual, o.annualPrice]].forEach(function (p) {
          if (!(p[1] > 0)) return;
          var c = { plan: p[0], n: p[1], price: p[2], origin: date, stop: null, k: 0, fresh: true };
          add(c);
          schedule(c);
          fresh += p[1] * p[2];
        });
      }
      var bookings = fresh + renew;

      /* Recognised revenue for the day: a day's share of the month's MRR. */
      var rev = sub ? mrr / DPM : conv * o.price;

      cumRev += rev; cumBook += bookings; cumFresh += fresh;
      totInstalls += installs[t2]; totConv += conv;
      if (t2 <= 30) { rev30 += rev; book30 += bookings; }

      var key = monthStart(date);
      var m = months[key];
      if (!m) {
        m = months[key] = { key: key, days: 0, installs: 0, conv: 0, revenue: 0, bookings: 0,
          freshCash: 0, renewCash: 0, newAnnual: 0, newMonthly: 0 };
        order.push(m);
      }
      m.days += 1;
      m.installs += installs[t2];
      m.conv += conv;
      m.revenue += rev;
      m.bookings += bookings;
      m.freshCash += fresh;
      m.renewCash += renew;
      m.newAnnual += newAnnual;
      m.newMonthly += newMonthly;
      m.payers = moN + anN;
      m.monthlyPayers = moN;
      m.annualPayers = anN;
      m.cumRevenue = cumRev;
      m.cumBookings = cumBook;
      m.mrr = sub ? mrr : m.revenue;
      m.arr = m.mrr * 12;
    }

    /* Where the book levels off if nothing changes. With installs flat, each
       month adds the same new subscribers and churn takes a SHARE of everyone,
       so the book grows until the share leaving equals the number arriving:
       monthly payers settle at new-per-month ÷ churn, and annual payers at
       twelve months of buyers ÷ the share NOT renewing. This is why a longer
       horizon can look barely better than a shorter one — past this point the
       only levers are churn, conversion and volume. Reported at the forecast's
       install rate with growth set aside, so it is a statement about today. */
    var flow = o.installs * DPM * o.conv;
    var flowA = sub ? flow * share : 0, flowM = sub ? flow - flowA : 0;
    var eqM = o.churn > 0 ? flowM / o.churn : null;
    var eqA = keepAnnual < 1 ? (12 * flowA) / (1 - keepAnnual) : null;
    var plateau = !sub ? null
      : (flowM > 0 && eqM === null) || (flowA > 0 && eqA === null) ? null
      : (eqM || 0) * o.monthlyPrice + (eqA || 0) * o.annualPrice / 12;

    return {
      months: order,
      endPayers: moN + anN,
      endMonthly: moN,
      endAnnual: anN,
      endMrr: order.length ? order[order.length - 1].mrr : 0,
      totalRevenue: cumRev,
      totalBookings: cumBook,
      totalFresh: cumFresh,
      totalInstalls: totInstalls,
      totalConv: totConv,
      revenueNext30: rev30,
      bookingsNext30: book30,
      plateauMrr: plateau,
      newMrrPerMonth: flowM * o.monthlyPrice + flowA * o.annualPrice / 12
    };
  }

  /* Expected / bear / optimistic from one set of assumptions. */
  function fcScenarios() {
    var a = fcActuals();
    var f = fcValue('spread', a) / 100;
    var model = fcModel();
    var months = (state.fc && +state.fc.horizon) || 12;
    var o = {
      months: months, days: diffDays(asOf(), fcEndDate()), model: model,
      platform: a.platform,
      startPayers: a.payers, startMonthly: a.startMonthly, startAnnual: a.startAnnual,
      installs: fcValue('installs', a),
      growth: fcValue('growth', a) / 100,
      conv: fcValue('conv', a) / 100,
      price: fcValue('price', a),
      monthlyPrice: fcValue('monthlyPrice', a),
      annualPrice: fcValue('annualPrice', a),
      annualShare: fcValue('annualShare', a) / 100,
      churn: fcValue('churn', a) / 100,
      book: a.book
    };
    o.annualRenew = fcIsOverridden('annualRenew')
      ? fcValue('annualRenew', a) / 100
      : Math.pow(1 - o.churn, 12);
    function variant(dir) {   // dir = -1 bear, +1 optimistic
      /* Conversion is the lever this dashboard exists to move, so it takes the full
         spread. Growth compounds over the whole horizon, so it gets a much smaller
         swing — at full spread it would dominate everything else and produce a band
         too wide to be worth reading. */
      return {
        months: o.months, days: o.days, model: o.model, platform: o.platform,
        startPayers: o.startPayers, startMonthly: o.startMonthly, startAnnual: o.startAnnual,
        installs: Math.max(0, o.installs * (1 + dir * f / 3)),
        growth: o.growth + dir * f / 8,
        conv: Math.max(0, o.conv * (1 + dir * f)),
        price: o.price,
        monthlyPrice: o.monthlyPrice,
        annualPrice: o.annualPrice,
        /* Price and mix are NOT scenario levers. They are decisions, not
           outcomes: you know what you charge and roughly who picks what, and
           swinging them alongside conversion would widen the band with
           uncertainty that is not actually there. */
        annualShare: o.annualShare,
        churn: Math.max(0, o.churn * (1 - dir * f / 2)),
        /* The share NOT renewing takes the same swing churn does. */
        annualRenew: Math.max(0, Math.min(1, 1 - (1 - o.annualRenew) * (1 - dir * f / 2))),
        book: o.book
      };
    }
    return { assume: o, actuals: a, expected: fcRun(o), bear: fcRun(variant(-1)), bull: fcRun(variant(1)) };
  }

  /* ------------------------------------------------- export as a text prompt */

  function monthsBack(iso, k) {
    var d = parseISO(iso), day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() - k);
    // clamp to the end of the shorter month (Mar 31 - 1 month = Feb 28/29)
    var last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
    return toISO(d);
  }
  function yearsBack(iso, k) {
    var d = parseISO(iso);
    d.setFullYear(d.getFullYear() - k);
    return toISO(d);
  }

  /* the window the export covers, always ending on the newest reportable day */
  function exportRange() {
    var to = asOf(), n = Math.max(1, Math.round(num(state.exportN) || 1)), from;
    if (state.exportUnit === 'weeks') from = addDays(to, -(7 * n - 1));
    else if (state.exportUnit === 'months') from = addDays(monthsBack(to, n), 1);
    else if (state.exportUnit === 'years') from = addDays(yearsBack(to, n), 1);
    else from = addDays(to, -(n - 1));
    var b = base();
    if (b.dates.length && from < b.start) from = b.start;
    return { from: from, to: to };
  }

  function exportScopeText() {
    var n = Math.max(1, Math.round(num(state.exportN) || 1));
    var unit = state.exportUnit === 'weeks' ? 'week' : state.exportUnit === 'months' ? 'month'
      : state.exportUnit === 'years' ? 'year' : 'day';
    return n + ' ' + unit + (n === 1 ? '' : 's');
  }

  function pad2(s, w) { s = String(s); return s.length >= w ? s : s + new Array(w - s.length + 1).join(' '); }
  function padL(s, w) { s = String(s); return s.length >= w ? s : new Array(w - s.length + 1).join(' ') + s; }

  function buildExportText() {
    var r = exportRange();
    var days = diffDays(r.from, r.to) + 1;
    // keep the prompt readable — long windows roll up rather than emitting thousands of rows
    var grain = days <= 92 ? 'day' : days <= 730 ? 'week' : 'month';
    var all = summarize('all', r.from, r.to);
    var ios = summarize('ios', r.from, r.to);
    var and = summarize('android', r.from, r.to);
    var cur = db.settings.currency || '$';
    var L = [];

    L.push('# Autonomic — app analytics export');
    L.push('Window: ' + labelFull(r.from) + ' → ' + labelFull(r.to) + '  (' + days + (days === 1 ? ' day)' : ' days)'));
    L.push('Data through: ' + labelFull(asOf()) + '  (store reporting lags, so the current day is never included)');
    L.push('Currency: ' + cur);
    L.push('');
    L.push('## How the app works');
    L.push('Every install gets a ' + trialDays() + '-day free trial of everything. After that the app stays');
    L.push('free to journal and measure in, but the analysis features (Progress ranges, the whole');
    L.push('Insights tab, the AI report) need Pro, and the free Day view is clipped to the last');
    L.push(trialDays() + ' days.');
    L.push('The limit is inclusive: a user is still in the trial on day ' + trialDays() +
      ' and leaves on day ' + trialExit() + '.');
    L.push('Sales are recorded on the day of purchase and are NOT attributed back to an install cohort,');
    L.push('so conversion rates below are population ratios rather than true cohort retention.');
    L.push('');
    L.push('## Totals for the window');
    [['Impressions', 'impressions', fmtInt], ['Product page views', 'pageViews', fmtInt],
     ['First-time downloads', 'downloads', fmtInt], ['Updates', 'updates', fmtInt],
     ['Sales (count)', 'sales', fmtInt], ['Revenue', 'revenue', fmtMoney]].forEach(function (m) {
      L.push(pad2(m[0], 22) + padL(m[2](all[m[1]]), 12) +
        '   (iOS ' + m[2](ios[m[1]]) + ' · Android ' + m[2](and[m[1]]) + ')');
    });
    L.push(pad2('Impression → install', 22) + padL(fmtPct(all.storeConv), 12));
    L.push(pad2('Page view → install', 22) + padL(fmtPct(all.ppvConv), 12));
    L.push(pad2('Impression → page view', 22) + padL(fmtPct(all.tapThrough), 12));
    L.push('');
    L.push('## Cohort state as of ' + labelFull(asOf()) + ' (all time, not just the window)');
    [['Installs, all time', 'totalInstalls', fmtInt],
     ['Still in trial (day 0–' + trialDays() + ')', 'inTrial', fmtInt],
     ['Past the trial (day ' + trialExit() + '+)', 'outOfTrial', fmtInt],
     ['Paid conversions', 'totalSales', fmtInt],
     ['Revenue, all time', 'totalRevenue', fmtMoney],
     ['Convert % of past-trial', 'convOfOutOfTrial', fmtPct],
     ['Revenue per paying user', 'arppu', fmtMoney],
     ['Revenue per install', 'rpi', fmtMoney]].forEach(function (m) {
      L.push(pad2(m[0], 30) + padL(m[2](all[m[1]]), 12) +
        '   (iOS ' + m[2](ios[m[1]]) + ' · Android ' + m[2](and[m[1]]) + ')');
    });
    L.push('');

    var grainWord = grain === 'day' ? 'Daily' : grain === 'week' ? 'Weekly' : 'Monthly';
    L.push('## ' + grainWord + ' figures' + (grain === 'day' ? '' : ' (rolled up to keep this readable)'));
    L.push('Columns: period, platform, downloads, impressions, page views, updates, sales, revenue,');
    L.push('left-trial (cohort that passed day ' + trialDays() + ' in that period).');
    L.push('');
    L.push(pad2('period', 15) + pad2('platform', 9) + padL('dl', 7) + padL('impr', 9) +
      padL('views', 8) + padL('upd', 7) + padL('sales', 7) + padL('revenue', 10) +
      padL('left-trial', 11));
    ['ios', 'android'].forEach(function (p) {
      buildBuckets(p, r.from, r.to, grain).forEach(function (row) {
        L.push(pad2(row.key, 15) + pad2(PLATFORMS[p], 9) +
          padL(fmtInt(row.downloads), 7) + padL(fmtInt(row.impressions), 9) +
          padL(fmtInt(row.pageViews), 8) + padL(fmtInt(row.updates), 7) +
          padL(fmtInt(row.sales), 7) + padL(fmtMoney(row.revenue), 10) +
          padL(fmtInt(row.trialEnd), 11));
      });
    });

    exportMoney(L, r);
    exportSales(L, r);
    exportCosts(L, r);
    exportUsage(L, r);
    exportEvents(L, r);
    exportForecast(L);
    exportWeekday(L, r);

    return L.join('\n');
  }

  /* ------------------------------------------------- export: the rest of it

     Everything below is a section of `buildExportText`, split out one function
     per subject because the whole of it in one body is unreadable and because
     each one has a different rule about when it has nothing to say.

     The export is a PROMPT — it is copied into a chat window to be reasoned
     about — so the shape of every section is the same: what the numbers are,
     then the sentence a reader needs in order not to misread them. That second
     half is the part worth protecting. "MRR 41.30" invites a model to add it to
     bookings; "MRR is a rate, bookings are cash, and an annual plan is a year
     of one and a twelfth of the other" does not. Every caveat this dashboard
     enforces on screen is restated here, because a number pasted somewhere else
     has left every one of them behind.

     A section that has nothing to report emits NOTHING — not a heading with
     zeroes under it. An empty book should produce a short export, and a heading
     over six dashes reads as data that failed to load. */

  /* How many individual purchase rows the export prints before it starts
     summarising. A real book is nowhere near this; a demo month is well past
     it, which is exactly the case that showed the cap was needed. */
  var MAX_LEDGER_ROWS = 400;

  function exportMoney(L, r) {
    var money = costSummary(r);
    var s = Sales.summarize(Sales.index(salesList(), 'all', churnList()), r.from, r.to);
    if (!money.spend && !money.grossRevenue && !s.bookings && !s.mrr) return;

    var be = breakevenSeries();
    L.push('');
    L.push('## Money in the window (both stores — costs are never per-store)');
    L.push('Revenue is entered at the customer-facing price and the store keeps ' + storeCut() + '%.');
    L.push('Profit is always struck against the NET figure; both are given so the cut is visible.');
    L.push('');
    L.push('A cost marked as a one-off BUILD (R&D / capex) is in every total below and in');
    L.push('none of the per-customer rates: a five-figure build divided by this window\'s buyers');
    L.push('is not what a customer costs and gets worse the more product you build. Profit and');
    L.push('margin still count it, because the money left the bank.');
    L.push('');
    [['Gross revenue', money.grossRevenue], ['Store commission', -money.commission],
     ['Net revenue', money.netRevenue], ['Spend', -money.spend],
     ['  of which marketing', -money.marketing], ['  of which everything else', -money.other],
     ['  of which one-off build', -money.capex],
     ['  running costs only', -money.operating],
     ['Net profit', money.profit],
     ['Operating profit', money.operatingProfit]].forEach(function (m) {
      L.push(pad2(m[0], 28) + padL(fmtMoney(m[1]), 14));
    });
    L.push(pad2('Margin', 28) + padL(fmtPct(money.margin), 14));
    L.push(pad2('Operating margin', 28) + padL(fmtPct(money.operatingMargin), 14) +
      '   before one-off build cost');
    L.push(pad2('Cost per install (blended)', 28) + padL(fmtMoney(money.costPerInstall), 14) +
      '   marketing ÷ EVERY install, organic included — the honest ceiling');
    L.push(pad2('Cost per paid (blended)', 28) + padL(fmtMoney(money.costPerPaid), 14));
    L.push(pad2('Cost per paid (loaded)', 28) + padL(fmtMoney(money.loadedCostPerPaid), 14) +
      '   all RUNNING spend, not only marketing');
    if (money.capexPerPaid) {
      L.push(pad2('  build cost per paid', 28) + padL(fmtMoney(money.capexPerPaid), 14) +
        '   once, not per month — kept out of the rate above');
    }
    L.push(pad2('Revenue per install', 28) + padL(fmtMoney(money.revenuePerInstall), 14));
    L.push(pad2('Return on ad spend', 28) + padL(money.roas === null ? '–' : money.roas.toFixed(2) + '×', 14));
    L.push('');
    L.push('All time, since ' + labelFull(be.from) + ':');
    L.push(pad2('  Net revenue', 28) + padL(fmtMoney(be.revenue), 14));
    L.push(pad2('  Spend', 28) + padL(fmtMoney(be.spend), 14));
    L.push(pad2('  Net', 28) + padL(fmtMoney(be.revenue - be.spend), 14));
    L.push(pad2('  Breakeven', 28) + padL(be.at ? labelFull(be.at) : 'not yet', 14) +
      (be.at ? '' : !be.spend ? '   nothing spent yet'
        : '   ' + fmtMoney(be.spend - be.revenue) + ' still to make back'));
  }

  function exportSales(L, r) {
    var rows = salesList();
    if (!rows.length && !churnList().length) return;
    var ix = Sales.index(rows, 'all', churnList());
    var s = Sales.summarize(ix, r.from, r.to);

    L.push('');
    L.push('## Subscriptions (the purchase ledger — one row per purchase)');
    L.push('CASH and RECURRING REVENUE are different numbers and are never blended: an annual');
    L.push('plan at ' + fmtMoney(s.byPlan.annual.units ? s.byPlan.annual.bookings / s.byPlan.annual.units : 0) +
      ' is that much BOOKINGS on the day it sells and a twelfth of it in MRR');
    L.push('every month for a year. A plan whose term is unknown (rows migrated from the old');
    L.push('daily columns) counts in bookings and in every rate, and is excluded from MRR —');
    L.push('spreading it over an assumed term would invent the one fact that is missing.');
    L.push('A subscription is assumed to still run until it is marked cancelled: the stores');
    L.push('tell this dashboard nothing about churn, so none is inferred. A refund is counted');
    L.push('in nothing but its own two fields.');
    L.push('CHURN comes from two places and they are different evidence. A CANCELLATION is a');
    L.push('purchase row you can point at. An UNATTACHED churn row is a figure off a store');
    L.push('report with no purchase behind it — how much monthly revenue stopped, and');
    L.push('sometimes how many subscriptions. Both leave MRR from their date; NEITHER touches');
    L.push('bookings or recognised revenue, because money that already arrived does not');
    L.push('un-arrive — that is what a refund is — and an unattached row has no purchase');
    L.push('whose recognition could be stopped.');
    L.push('');
    [['Purchases (units)', fmtInt(s.units)], ['Bookings (cash)', fmtMoney(s.bookings)],
     ['New MRR in window', fmtMoney(s.newMrr)], ['Churned MRR in window', fmtMoney(s.churnedMrr)],
     ['  of which cancellations', fmtMoney(s.cancelledMrr)],
     ['  of which unattached', fmtMoney(s.unattachedMrr)],
     ['Net new MRR in window', fmtMoney(s.newMrr - s.churnedMrr)],
     ['MRR at ' + r.to, fmtMoney(s.mrr)],
     ['  before churn', fmtMoney(s.grossMrr)],
     ['  churn drag (all time)', fmtMoney(s.churnDrag)],
     ['ARR at ' + r.to, fmtMoney(s.arr)],
     ['Active subscriptions', fmtInt(s.active)],
     ['Active without a term', fmtInt(s.activeOther)],
     ['Average price paid', fmtMoney(s.arpu)],
     ['Refunds', fmtMoney(s.refunds) + ' over ' + fmtInt(s.refundedCount)],
     ['Annual share of new MRR', fmtPct(s.annualMrrShare)],
     ['Annual share of units', fmtPct(s.annualUnitShare)]].forEach(function (m) {
      L.push(pad2(m[0], 28) + padL(m[1], 18));
    });

    L.push('');
    L.push('By plan (in window):');
    L.push(pad2('  plan', 14) + padL('units', 8) + padL('bookings', 12) + padL('new mrr', 11) + padL('active', 9));
    Sales.PLAN_KEYS.forEach(function (k) {
      var p = s.byPlan[k];
      if (!p.units && !s.activeByPlan[k].count) return;
      L.push(pad2('  ' + ((Sales.PLANS[k] || {}).label || k), 14) + padL(fmtInt(p.units), 8) +
        padL(fmtMoney(p.bookings), 12) + padL(fmtMoney(p.mrr), 11) + padL(fmtInt(s.activeByPlan[k].count), 9));
    });

    L.push('');
    L.push('By store (in window):');
    Object.keys(s.byPlatform).forEach(function (k) {
      var p = s.byPlatform[k];
      L.push(pad2('  ' + (PLATFORMS[k] || k), 14) + padL(fmtInt(p.units), 8) +
        padL(fmtMoney(p.bookings), 12) + padL(fmtMoney(p.mrr), 11));
    });

    /* Days-to-purchase only ever counts purchases that carry an install date.
       A row without one is not a zero and not an average — it is left out, and
       the share it is of the whole is stated rather than implied. */
    var ages = Sales.purchaseAges(ix, r.from, r.to);
    if (ages && ages.total) {
      L.push('');
      L.push('Days from install to purchase — drawn from ' + fmtInt(ages.total) + ' of ' +
        fmtInt(ages.total + ages.withoutCohort) + ' purchases (' + fmtPct(ages.coverage) + ').');
      L.push('The rest carry no install date and are LEFT OUT rather than averaged in: an');
      L.push('aggregated row cannot have one, since several buyers do not share an install day.');
      L.push('Median ' + fmtInt(ages.median) + ' days; the median rather than the mean, because one');
      L.push('buyer who installed a year ago and finally paid drags a mean past the wall.');
      (ages.buckets || []).forEach(function (b) {
        if (!b.count) return;
        L.push(pad2('  ' + b.label, 16) + padL(fmtInt(b.count), 8));
      });
    }

    /* Every row in the window, verbatim. This is the point of "exhaustive": a
       ledger summarised is a ledger you cannot re-derive anything from. */
    var inWindow = rows.filter(function (x) { return x.date >= r.from && x.date <= r.to; })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    if (inWindow.length) {
      L.push('');
      /* The one cap in the export, and it says so out loud. A silent
         truncation reads as "that is all the purchases there were", which is
         the single most misleading thing a ledger dump could do. */
      var shown = inWindow;
      if (inWindow.length > MAX_LEDGER_ROWS) {
        shown = inWindow.slice(-MAX_LEDGER_ROWS);
        L.push('The most recent ' + fmtInt(MAX_LEDGER_ROWS) + ' of ' + fmtInt(inWindow.length) +
          ' purchases in the window — the older ' + fmtInt(inWindow.length - MAX_LEDGER_ROWS) +
          ' are counted in every total above but not listed here:');
      } else {
        L.push('Every purchase in the window:');
      }
      L.push(pad2('  date', 14) + pad2('store', 9) + pad2('plan', 10) + padL('price', 9) +
        padL('qty', 5) + '  ' + pad2('installed', 12) + pad2('cancelled', 12) + 'note');
      shown.forEach(function (x) {
        L.push(pad2('  ' + x.date, 14) + pad2(PLATFORMS[x.platform] || x.platform, 9) +
          pad2(x.refunded ? x.plan + ' (refunded)' : x.plan, 10) + padL(fmtMoney(x.price), 9) +
          padL(fmtInt(x.qty || 1), 5) + '  ' + pad2(x.cohort || '–', 12) +
          pad2(x.cancelled || '–', 12) + (x.note || ''));
      });
    }

    /* The unattached churn ledger, verbatim and all time rather than windowed:
       the MRR drag on the figures above is cumulative, so listing only the
       window's rows would leave the reader unable to reconstruct the book. */
    var churn = Sales.normalizeChurnAll(churnList());
    if (churn.length) {
      L.push('');
      L.push('Unattached churn — every row, all time. These reduce MRR, ARR, the active count');
      L.push('and the churn rate from their date forward, and nothing else.');
      L.push(pad2('  date', 14) + pad2('store', 11) + pad2('plan', 10) +
        padL('mrr lost', 11) + padL('subs', 7) + '  note');
      churn.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (c) {
        L.push(pad2('  ' + c.date, 14) + pad2(c.platform ? (PLATFORMS[c.platform] || c.platform) : 'unattributed', 11) +
          pad2(c.plan, 10) + padL(fmtMoney(c.mrr), 11) +
          padL(c.units ? fmtInt(c.units) : '–', 7) + '  ' + (c.note || ''));
      });
      if (s.churnFloored) {
        L.push('');
        L.push('NOTE: the churn entered is worth more MRR than the purchase ledger holds, so');
        L.push('the book above is floored at zero rather than reported negative. Either some');
        L.push('purchases are missing from the ledger or a churn estimate is too high.');
      }
    }
  }

  function exportCosts(L, r) {
    var spend = spendList();
    if (!spend.length) return;
    var d = CS.daily(spend, r.from, r.to);
    if (!d.total && !ads().length) return;

    L.push('');
    L.push('## What it costs to run');
    L.push('A cost lands on the day it is CHARGED, never smeared across the days between');
    L.push('charges: a yearly developer fee is one whole charge on one day, not a twelfth of');
    L.push('itself every month. An ad spot is one line item bought once, so its whole price');
    L.push('lands on its start date — the end date describes the booking, not the money.');
    L.push('');
    L.push('By category, in the window:');
    CS.CATEGORY_KEYS.forEach(function (k) {
      var v = d.totals[k];
      if (!v) return;
      L.push(pad2('  ' + ((CS.CATEGORIES[k] || {}).label || k), 22) + padL(fmtMoney(v), 12) +
        (CS.isMarketing(k) ? '   marketing' : ''));
    });
    L.push(pad2('  Total', 22) + padL(fmtMoney(d.total), 12));
    if (d.capex) {
      /* Cuts ACROSS the categories above rather than being one of them — a
         build arrives as hardware, as a contractor, as a one-off licence — so
         it is stated as its own line and never as a category row that the
         total would then double-count. */
      L.push(pad2('  of which one-off build', 22) + padL(fmtMoney(d.capex), 12) +
        '   cuts across the categories above; out of every per-customer rate');
      L.push(pad2('  running costs only', 22) + padL(fmtMoney(d.operating), 12));
    }

    var perAd = CS.perAd(ads(), r.from, r.to);
    if (perAd && perAd.rows.length) {
      L.push('');
      L.push('Ad spots whose money landed in the window. Impressions / clicks / installs are');
      L.push('what the NETWORK reported — the network marking its own homework — so the cost per');
      L.push('install here is REPORTED, not blended, and the two are never mixed.');
      L.push(pad2('  spot', 24) + pad2('network', 14) + padL('spend', 10) +
        padL('impr', 10) + padL('clicks', 9) + padL('installs', 10) + padL('cpi', 9));
      perAd.rows.forEach(function (a) {
        L.push(pad2('  ' + String(a.name || '').slice(0, 22), 24) + pad2(String(a.platform || '–').slice(0, 12), 14) +
          padL(fmtMoney(a.spend), 10) + padL(fmtInt(a.impressions), 10) + padL(fmtInt(a.clicks), 9) +
          padL(fmtInt(a.installs), 10) + padL(a.cpi === null ? '–' : fmtMoney(a.cpi), 9));
      });
    }

    var ledger = costList().filter(function (c) { return c && c.date >= r.from && c.date <= r.to; })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    if (ledger.length) {
      L.push('');
      L.push('Cost ledger rows dated in the window (recurring rows are listed once, at the row');
      L.push('you entered; their later occurrences are in the category totals above):');
      ledger.forEach(function (c) {
        L.push(pad2('  ' + c.date, 14) + pad2((CS.CATEGORIES[c.category] || {}).label || c.category, 16) +
          padL(fmtMoney(c.amount), 11) + '  ' + (c.label || '') +
          (c.recurrence ? ' (' + c.recurrence + ')' : ''));
      });
    }
  }

  function exportUsage(L, r) {
    if (!pings.report) return;
    var ix = A.index(pings.report, 'all');
    if (!ix.last) return;

    var days = A.range(r.from < ix.first ? ix.first : r.from, r.to > ix.last ? ix.last : r.to);
    if (!days.length) return;

    L.push('');
    L.push('## App usage (the app\'s own anonymous counter, not the stores)');
    L.push('Each install asks a counter to add one, at most once per US Eastern day, carrying');
    L.push('nothing but the day that install FIRST ran and one letter for its store. There is no');
    L.push('device id, so COUNTS CAN BE COMPARED ACROSS DAYS BUT NEVER SUMMED INTO ONE: adding');
    L.push('seven daily numbers counts the same person seven times. There is no weekly or');
    L.push('monthly active figure below for exactly that reason. A first run is the closest');
    L.push('thing to a live download here; the store\'s own download number arrives a day late');
    L.push('in a CSV and the two are never added together.');
    L.push('');

    var active = 0, fresh = 0, back = 0, subs = 0, acts = 0;
    days.forEach(function (d) {
      active += A.activeOn(ix, d);
      fresh += A.newOn(ix, d);
      back += A.returningOn(ix, d);
      subs += A.purchasesOn(ix, d);
      acts += A.activationsOn(ix, d);
    });
    var measured = A.measureRate(ix, days);
    var n = days.length;
    L.push(pad2('Newest day counted', 26) + padL(labelFull(ix.last), 16));
    L.push(pad2('Active on that day', 26) + padL(fmtInt(A.activeOn(ix, ix.last)), 16));
    L.push(pad2('Active per day (mean)', 26) + padL(fmtInt(Math.round(active / n)), 16));
    L.push(pad2('First runs per day (mean)', 26) + padL(fmtInt(Math.round(fresh / n)), 16));
    L.push(pad2('Returning per day (mean)', 26) + padL(fmtInt(Math.round(back / n)), 16));
    L.push(pad2('First runs in window', 26) + padL(fmtInt(fresh), 16) +
      '   (a sum of DISTINCT people: each is born once)');
    L.push(pad2('Subscribe pings in window', 26) + padL(fmtInt(subs), 16) +
      '   (the app notices a purchase on its NEXT launch, so this lags the ledger)');
    L.push(pad2('First readings in window', 26) + padL(fmtInt(acts), 16) +
      '   (activation: one per install, ever — so this IS a count of people)');
    if (measured.available) {
      L.push(pad2('Readings in window', 26) + padL(fmtInt(measured.readings), 16) +
        '   (install-DAYS carrying a reading, one per install per day)');
      L.push(pad2('Measured per active day', 26) + padL(fmtPct(measured.pct), 16) +
        '   (' + fmtInt(measured.readings) + ' of ' + fmtInt(measured.active) +
        ' install-days on the app' +
        (measured.blind ? '; ' + measured.blind + ' earlier days predate the counter' : '') + ')');
    }

    /* The reading counter beside the open one, by install age. Retention says
       somebody launched the app; this says they used it. The gap between the
       two columns is the part of the userbase drifting out while still showing
       up, which is invisible in every other figure here. */
    if (ix.hrvFirst) {
      L.push('');
      L.push('Opened vs measured, by install age. The second column is the share of the same cohorts');
      L.push('that saved a READING on that day — both counters fire once per install per Eastern day,');
      L.push('so the gap between them is people opening the app without using it. A cohort whose day N');
      L.push('fell before the reading counter shipped (' + labelFull(ix.hrvFirst) + ') is left out of it, not');
      L.push('counted as a zero.');
      L.push(pad2('  day', 8) + padL('opened', 9) + padL('measured', 11) + '   over');
      [0, 1, 7, 14, 30].forEach(function (k) {
        var o = A.retentionAt(ix, ix.cohorts, k);
        var m = A.measuringAt(ix, ix.cohorts, k);
        if (!o.available && !m.available) return;
        L.push(pad2('  D' + k, 8) + padL(o.available ? fmtPct(o.pct) : '–', 9) +
          padL(m.available ? fmtPct(m.pct) : '–', 11) + '   ' +
          (m.available ? fmtInt(m.kept) + ' of ' + fmtInt(m.of) + ' installs' : 'not knowable yet') +
          (m.blind ? ' · ' + m.blind + ' cohorts before the counter' : ''));
      });
    }

    L.push('');
    L.push('Retention, exact rather than modelled — day N\'s count over the cohort\'s day 0:');
    [1, 3, 7, 14, 30, 60, 90].forEach(function (k) {
      var rr = A.retentionAt(ix, ix.cohorts, k);
      if (!rr || rr.pct === null) return;
      L.push(pad2('  D' + k, 8) + padL(fmtPct(rr.pct), 9) + '   ' + fmtInt(rr.kept) + ' of ' + fmtInt(rr.of) +
        (rr.immature ? ' · ' + rr.immature + ' cohorts too young to count' : ''));
    });

    [7, 30].forEach(function (k) {
      var c = A.conversion(ix, ix.cohorts, k);
      if (!c || c.pct === null) return;
      L.push(pad2('  Convert by D' + k, 18) + padL(fmtPct(c.pct), 9) + '   ' + fmtInt(c.kept) + ' of ' + fmtInt(c.of));
    });

    /* Activation is the step BEFORE retention, and it is the one onboarding
       owns: an install with no first reading has no score and no reason to
       return, so a retention number read without this one blames the product
       for a wizard that never finished. */
    L.push('');
    L.push('Activation — the share of a cohort that ever saved a FIRST HRV reading. Fires once');
    L.push('per install, so these rows count people. Day 0 is the onboarding\'s own number;');
    L.push('anything later is someone coming back for it.');
    [0, 1, 7, 30].forEach(function (k) {
      var a = A.activation(ix, ix.cohorts, k);
      if (!a || a.pct === null) return;
      L.push(pad2('  ' + (k === 0 ? 'On day 0' : 'By D' + k), 18) + padL(fmtPct(a.pct), 9) +
        '   ' + fmtInt(a.kept) + ' of ' + fmtInt(a.of) +
        (a.immature ? ' · ' + a.immature + ' cohorts too young to count' : ''));
    });
    var mSplit = A.methodsOver(ix, days);
    var mKeys = A.METHOD_ORDER.filter(function (k) { return mSplit[k]; });
    if (mKeys.length) {
      L.push('Which sensor those FIRST readings used (Apple Watch is offered on iOS only):');
      mKeys.forEach(function (k) {
        L.push(pad2('  ' + A.methodName(k), 18) + padL(fmtInt(mSplit[k]), 9) +
          '   ' + fmtPct((mSplit[k] / acts) * 100));
      });
    }

    /* And the same question of the DAILY counter: not what people start on, but
       what they keep measuring with. One ping per install per Eastern day, so a
       row counts install-days and names each day's first reading. */
    var rSplit = A.hrvMethodsOver(ix, days);
    var rKeys = A.METHOD_ORDER.filter(function (k) { return rSplit[k]; });
    var rTotal = rKeys.reduce(function (a, k) { return a + rSplit[k]; }, 0);
    if (rTotal) {
      L.push('');
      L.push('What the DAILY readings were taken with — install-days, one per install per Eastern');
      L.push('day, so each row names that day\'s first reading rather than every sensor used:');
      rKeys.forEach(function (k) {
        L.push(pad2('  ' + A.methodName(k), 18) + padL(fmtInt(rSplit[k]), 9) +
          '   ' + fmtPct((rSplit[k] / rTotal) * 100));
      });
    }

    var live = A.lifecycleActive(ix, ix.last);
    L.push('');
    L.push('Where the people active on ' + labelFull(ix.last) + ' are in the lifecycle:');
    L.push(pad2('  In trial (day 0–' + trialDays() + ')', 26) + padL(fmtInt(live.inTrial), 9));
    L.push(pad2('  Past the trial', 26) + padL(fmtInt(live.postTrial), 9));

    /* The store split is always unfiltered, and a ping that names no store is
       an install whose store we failed to record — a build older than the
       platform marker — rather than an install on a third platform. */
    var split = A.platformsOn(ix, ix.last);
    L.push('');
    L.push('Store split on ' + labelFull(ix.last) + ': iOS ' + fmtInt(split.I || 0) +
      ' · Android ' + fmtInt(split.A || 0) +
      ((split.U || 0) ? ' · ' + fmtInt(split.U) + ' from builds that predate the store marker' : ''));

    L.push('');
    L.push('Day by day (active / first runs / returning / readings / subscribe pings):');
    L.push(pad2('  day', 14) + padL('active', 9) + padL('first', 8) + padL('return', 9) +
      padL('read', 7) + padL('subs', 7));
    days.forEach(function (d) {
      L.push(pad2('  ' + d, 14) + padL(fmtInt(A.activeOn(ix, d)), 9) + padL(fmtInt(A.newOn(ix, d)), 8) +
        padL(fmtInt(A.returningOn(ix, d)), 9) +
        padL(A.hrvKnown(ix, d) ? fmtInt(A.readingsOn(ix, d)) : '–', 7) +
        padL(fmtInt(A.purchasesOn(ix, d)), 7));
    });
  }

  function exportEvents(L, r) {
    var items = timelineItems().filter(function (e) { return e.date >= r.from && e.date <= r.to; })
      .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    if (!items.length) return;
    L.push('');
    L.push('## What happened in the window');
    L.push('Releases and ad spots flag themselves from the release log and the spend ledger;');
    L.push('everything else was entered by hand. This is the context a shape in the numbers');
    L.push('above needs before it is read as a trend.');
    items.forEach(function (e) {
      L.push(pad2('  ' + e.date, 14) + pad2(e.category || 'EVENT', 11) + (e.title || '') +
        (e.note ? ' — ' + e.note : ''));
    });
  }

  function exportForecast(L) {
    if (!salesList().length && !db.entries.length) return;
    L.push('');
    L.push('## Forecast');
    L.push('Modelled, not measured. Everything above this line happened; nothing below it has.');
    L.push('');
    L.push(fcExportText().split('\n').slice(1).join('\n'));
  }

  function exportWeekday(L, r) {
    if (!base().dates.length) return;
    L.push('');
    L.push('## By weekday, averaged across the window');
    L.push(pad2('  day', 12) + padL('downloads', 11) + padL('page views', 12) +
      padL('sales', 8) + padL('revenue', 11));
    var stats = {};
    ['downloads', 'pageViews', 'sales', 'revenue'].forEach(function (f) {
      stats[f] = weekdayStats('all', r.from, r.to, f);
    });
    var mean = function (w) { return w.count ? w.sum / w.count : 0; };
    WD_LONG.forEach(function (name, i) {
      L.push(pad2('  ' + name, 12) + padL(fmtInt(mean(stats.downloads[i])), 11) +
        padL(fmtInt(mean(stats.pageViews[i])), 12) + padL(fmtInt(mean(stats.sales[i])), 8) +
        padL(fmtMoney(mean(stats.revenue[i])), 11));
    });
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
      ok ? resolve() : reject(new Error('copy blocked'));
    });
  }

  function syncExportUI() {
    var lbl = document.getElementById('exportScopeLabel');
    if (lbl) lbl.textContent = exportScopeText();
    var n = document.getElementById('exportN');
    if (n && n !== document.activeElement) n.value = Math.max(1, Math.round(num(state.exportN) || 1));
    var host = document.getElementById('exportUnit');
    if (host) Array.prototype.forEach.call(host.children, function (c) {
      c.setAttribute('aria-pressed', c.dataset.v === state.exportUnit ? 'true' : 'false');
    });
    var rng = document.getElementById('exportRange');
    if (rng) {
      var r = exportRange();
      rng.textContent = r.from === r.to ? labelFull(r.to) : labelFull(r.from) + ' → ' + labelFull(r.to);
    }
  }

  function wireExport() {
    var pop = document.getElementById('exportPop');
    var toggle = document.getElementById('exportToggle');

    function setOpen(open) {
      pop.classList.toggle('hidden', !open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    document.getElementById('exportMain').addEventListener('click', function () {
      /* Purchases are data too: a book with sales and no store CSV pasted in
         yet still has a range worth copying. */
      if (!db.entries.length && !salesList().length) { toast('No data to export yet.'); return; }
      var r = exportRange();
      var scope = r.from === r.to ? labelFull(r.to) : labelFull(r.from) + ' → ' + labelFull(r.to);
      copyText(buildExportText())
        .then(function () { toast('Copied ' + exportScopeText() + ' (' + scope + ') to the clipboard.'); })
        .catch(function () { toast('Could not reach the clipboard — check the browser permission.'); });
      setOpen(false);
    });

    toggle.addEventListener('click', function (ev) {
      ev.stopPropagation();
      setOpen(pop.classList.contains('hidden'));
      syncExportUI();
    });
    pop.addEventListener('click', function (ev) { ev.stopPropagation(); });
    document.addEventListener('click', function () { setOpen(false); });
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') setOpen(false); });

    pop.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-step]');
      if (b) {
        state.exportN = Math.min(999, Math.max(1, Math.round(num(state.exportN) || 1) + (+b.dataset.step)));
        saveUI(); syncExportUI(); return;
      }
      var u = ev.target.closest('#exportUnit button');
      if (u) { state.exportUnit = u.dataset.v; saveUI(); syncExportUI(); }
    });
    document.getElementById('exportN').addEventListener('input', function () {
      state.exportN = Math.min(999, Math.max(1, Math.round(+this.value || 1)));
      saveUI(); syncExportUI();
    });

    syncExportUI();
  }

  /* ------------------------------------------------------------- refresh

     The header's refresh, which exists so reading a new number never costs a
     page reload (and with it the sign-in round trip and every open card).

     It does three things in order. Push first: pulling the server's copy over
     the top of unsaved local edits would lose them, and `Sync.flush` resolves
     once there is nothing outstanding. Then pull and hydrate, keeping the
     current view rather than adopting whatever another device last looked at.
     Then re-fetch the view's own source — the ping counter is a separate call
     with its own cache, and a refresh that left it stale would be a lie on the
     two views that read it.

     The spin runs for at least MIN_SPIN_MS even when the network answers in
     40ms: a control that flashes reads as broken rather than fast. */

  var MIN_SPIN_MS = 480;
  /* How long the checkmark holds before it turns back into the arrows. */
  var CHECK_HOLD_MS = 1100;
  var refreshing = false;

  /**
   * Spin the refresh button until `p` — and everything else handed to this
   * while it runs — has settled, then turn it into a checkmark and back.
   *
   * One owner for the button, because a refresh is several loads that finish
   * at different times: the boot pull, the ping counter `init` starts beside
   * it, a refresh's push-pull-render chain. Each one counts itself in, and the
   * wheel stops only when the count reaches zero, so it never goes still while
   * a load it stands for is still arriving. A load that FAILED leaves the
   * arrows with no check: the check says "everything is current", and the
   * failure has its own words (the refresh toast, the ping view's status).
   * There is no "Refreshed." toast any more — the check is the confirmation.
   */
  var spin = { n: 0, failed: false, startedAt: 0, holdTimer: 0 };

  function setSpin(v) {
    var btn = document.getElementById('btnRefresh');
    if (btn) btn.dataset.busy = v;
  }

  function spinWhile(p) {
    if (!spin.n) {
      spin.failed = false;
      spin.startedAt = Date.now();
      clearTimeout(spin.holdTimer);
    }
    spin.n += 1;
    setSpin('true');
    var settle = function (ok) {
      if (!ok) spin.failed = true;
      /* A load that answers in 40ms still spins for MIN_SPIN_MS: a control
         that flashes reads as broken rather than fast. */
      var wait = Math.max(0, MIN_SPIN_MS - (Date.now() - spin.startedAt));
      setTimeout(function () {
        spin.n -= 1;
        if (spin.n > 0) return;
        if (spin.failed) { setSpin('false'); return; }
        setSpin('done');
        spin.holdTimer = setTimeout(function () { if (!spin.n) setSpin('false'); }, CHECK_HOLD_MS);
      }, wait);
    };
    Promise.resolve(p).then(function () { settle(true); }, function () { settle(false); });
    return p;
  }

  /* `pingLoad` never rejects — a failed fetch is recorded in `pings.status`
     for the view to show — so the spinner asks that instead. */
  function pingLoadSpun(force) {
    return spinWhile(pingLoad(force).then(function () {
      if (pings.status === 'error') throw new Error(pings.error);
    }));
  }

  /**
   * `opts.silent` is what the five-minute auto-refresh below passes, and all it
   * changes now is that the store versions come from the Lambda's cache rather
   * than a forced check. There is no "Refreshed." toast on any path any more:
   * the button's checkmark is the confirmation (`spinWhile`). A refresh that
   * FAILS still says so however it was started — that one is worth
   * interrupting for, and it can only appear once per cycle.
   *
   * `opts.keepScreen` pulls and hydrates without re-rendering, and exists for
   * exactly one case: an unattended refresh landing on **Edit data**. That view
   * is not a dashboard, it is a set of forms, and `renderData` rebuilds the
   * purchase form from its defaults — so a timer firing while you were halfway
   * through typing a sale would empty the fields under your hands, or throw
   * away an edit-in-progress by replacing the form with a blank one. The store
   * is still updated, the counter is still fetched and the alerts still fire;
   * only the repaint waits until you leave. A refresh you PRESSED always
   * renders, on every view, because you asked for it.
   */
  function refreshView(opts) {
    if (refreshing) return;
    var silent = !!(opts && opts.silent);
    var keepScreen = !!(opts && opts.keepScreen);
    refreshing = true;
    lastAutoAt = Date.now();

    /* `settle`, not `flush`: it waits out a push already in flight. And
       whatever is STILL unsent after it (a push that failed) is taken before
       the pull and laid back over its result, because the pull replaces the
       store wholesale and adopting it made the loss permanent — an entry added
       while a push was failing vanished from the server and from this browser
       at the next five-minute tick. */
    var local = null;
    var work = Promise.resolve(window.Sync ? window.Sync.settle() : null)
      .then(function () {
        local = window.Sync ? window.Sync.outstanding() : null;
        return window.Sync ? window.Sync.pull() : null;
      })
      .then(function (remote) {
        hydrate(remote, true);
        var store = { db: db, state: state };
        if (window.Sync) window.Sync.adopt(store.db, store.state);
        // After the adopt, never before — see the note in hydrate().
        reapply(local);
        migrateSales();
        migrateAdSpots();
      });

    /* The counter is refetched on EVERY view, not only on the two that draw
       it. It is the source the live alerts are computed from, and gating the
       fetch on the view meant a sale that landed while you were reading the
       Costs page was announced whenever you next happened to open App usage —
       by which time it was not news, and the confetti was for something that
       had happened an hour ago. It is one small GET every five minutes. */
    var pingsOk = true;
    work = work.then(function () {
      return pingLoad(true).then(function () { pingsOk = pings.status !== 'error'; });
    });

    /* The stores, on the view that shows them. A refresh you PRESSED forces a
       real check; the five-minute one takes whatever the Lambda's half-hour
       cache holds, because a store that publishes a few times a month does not
       need asking every five minutes from every open device. */
    if (state.view === 'timeline') {
      work = work.then(function () { return storeLoad(!silent); });
    }

    /* The wheel runs until the repaint is done, not until the fetches are:
       "completely set" means the numbers on screen are the new ones. */
    var done = work.then(function () {
      if (!keepScreen) renderAll();
    });
    spinWhile(done.then(function () {
      if (!pingsOk) throw new Error(pings.error);
    }));
    done.catch(function (err) {
      toast('Could not refresh: ' + ((err && err.message) || 'no answer from the server') + '.');
    }).then(function () { refreshing = false; });
  }

  /* -------------------------------------------------------- auto-refresh

     The dashboard refetches itself every FIVE minutes while it is ON SCREEN,
     on every view, so a tab left open beside your work keeps up on its own —
     and so `alerts.js` has a new ping report to compare with the last one. Two
     conditions, both load-bearing:

     - **Visible only.** `document.hidden` is checked on every tick rather than
       relied on through `setInterval` throttling: a backgrounded tab that is
       still allowed to run would otherwise burn a full pull-and-hydrate every
       five minutes for a screen nobody is looking at. Coming back to the tab
       checks immediately, so a laptop reopened after an hour is current within
       a frame rather than up to five minutes stale. (A notification, unlike the
       confetti, is deliberately allowed to fire into a window that is on screen
       but not focused — see pwa.js.)
     - **Signed in only.** The gate is up before any of this exists; a pull
       behind it would 401 and toast at somebody who has not typed their code
       yet.

     It used to be gated on the view as well — the counter being the only source
     that changes on its own, the other views had nothing to say. That was true
     of the CHARTS and false of the alerts: a sale arriving while the Costs view
     was open went unannounced until you wandered onto App usage. Every view
     refetches everything now, and `refreshView` fetches the counter regardless
     of what is on screen. Edit data is the one view where the refresh happens
     without a repaint (`keepScreen`), because a timer must not rebuild a form
     you are typing into — see the note on `refreshView`.

     The clock is a timestamp compared on a 30-second tick, not a five-minute
     interval, because an interval cannot be paused for the hours the tab spent
     in the background — it would fire the moment it came back and then again on
     its old cadence. Any refresh, including one you pressed, resets it. */

  var AUTO_REFRESH_MS = 5 * 60 * 1000;
  var AUTO_TICK_MS = 30 * 1000;
  var lastAutoAt = 0;

  function autoRefreshDue() {
    if (document.hidden) return false;
    if (document.body.classList.contains('gated')) return false;
    return Date.now() - lastAutoAt >= AUTO_REFRESH_MS;
  }

  function autoRefreshTick() {
    if (!autoRefreshDue()) return;
    refreshView({ silent: true, keepScreen: state.view === 'data' });
  }

  function initAutoRefresh() {
    lastAutoAt = Date.now();
    setInterval(autoRefreshTick, AUTO_TICK_MS);
    document.addEventListener('visibilitychange', autoRefreshTick);
  }

  /* ------------------------------------------------------------ skeleton

     What a view looks like before its data has arrived.

     The honest thing to say about this is that it should almost never be seen.
     Every view except App usage and Timeline is drawn from `db`, which is in
     localStorage before the page finishes parsing, so the ordinary open paints
     real numbers in one frame and skips this entirely. The skeleton is for the
     two cases where there genuinely is nothing yet: a browser signing in for
     the first time (or after "Delete all data"), and the two ping-fed views on
     a device that has never fetched the counter.

     It reproduces a view's SHAPE — the tile strip, the wide charts, the
     two-column grid — and nothing else. It is deliberately not a rebuild of
     each card's interior: a placeholder that guesses at content is a
     placeholder that jumps when the content lands, and the shape is the whole
     of what the reader needs to know that the page is not broken. */

  var SKELETON = {
    overview:  { tiles: 10, wide: [320, 260], half: 5 },
    ping:      { tiles: 9,  wide: [300, 260], half: 8 },
    timeline:  { tiles: 0,  wide: [340, 240], half: 1 },
    trial:     { tiles: 6,  wide: [300, 260], half: 2 },
    cohorts:   { tiles: 4,  wide: [300], half: 2 },
    platforms: { tiles: 6,  wide: [280], half: 4 },
    sales:     { tiles: 9,  wide: [260, 300, 280], half: 4 },
    costs:     { tiles: 8,  wide: [300, 260], half: 3 },
    forecast:  { tiles: 4,  wide: [320, 240], half: 0 },
    pings:     { tiles: 5,  wide: [420], half: 0 },
    data:      { tiles: 0,  wide: [200, 200], half: 0 }
  };

  var skeletonOn = false;

  function skeletonHTML(view) {
    var s = SKELETON[view] || SKELETON.overview;
    var out = [];
    if (s.tiles) {
      out.push('<div class="grid cards">');
      for (var i = 0; i < s.tiles; i++) out.push('<div class="skel-tile"><span class="skel-bar sm"></span><span class="skel-bar lg"></span><span class="skel-bar md"></span></div>');
      out.push('</div>');
    }
    (s.wide || []).forEach(function (h) {
      out.push('<div class="skel-card" style="margin-bottom:14px"><span class="skel-bar title"></span>' +
        '<span class="skel-plot" style="height:' + h + 'px"></span></div>');
    });
    if (s.half) {
      out.push('<div class="grid two-col">');
      for (var j = 0; j < s.half; j++) {
        out.push('<div class="skel-card"><span class="skel-bar title"></span><span class="skel-plot" style="height:200px"></span></div>');
      }
      out.push('</div>');
    }
    return out.join('');
  }

  function showSkeleton(on) {
    var host = document.getElementById('skeleton');
    if (!host) return;
    skeletonOn = !!on;
    if (skeletonOn) {
      host.innerHTML = skeletonHTML(state.view);
      /* The views are markup, not a template: `#view-overview` ships its card
         shells in body.html and is visible until something hides it. Before
         `renderAll` has ever run — which is exactly when the boot skeleton is
         up — that means a page of empty headed cards sitting underneath it. */
      document.querySelectorAll('.view').forEach(function (v) { v.classList.add('hidden'); });
    }
    host.classList.toggle('hidden', !skeletonOn);
  }

  /**
   * Is there nothing to draw yet?
   *
   * Two conditions, and neither is "the network is busy" — a refetch over data
   * we already hold never brings the skeleton back, or every five minutes the
   * whole page would blink.
   */
  function needsSkeleton() {
    if (bootPending) return true;
    if ((state.view === 'ping' || state.view === 'timeline' || state.view === 'pings'
         || state.view === 'faults') &&
        !pings.report && pings.status !== 'error') return true;
    return false;
  }

  /* ------------------------------------------------------------- render */

  var VIEW_TITLES = {
    overview: 'Overview', ping: 'App usage', timeline: 'Timeline', trial: 'Trial & conversion', cohorts: 'Cohorts',
    platforms: 'iOS vs Android', sales: 'Sales', costs: 'Costs', forecast: 'Forecast',
    faults: 'Failures', pings: 'Pings', links: 'Links', giveaway: 'Giveaway', codes: 'Codes', data: 'Edit data'
  };

  function renderAll() {
    invalidate();
    if (!VIEW_TITLES[state.view]) state.view = 'overview';
    document.title = (VIEW_TITLES[state.view] || 'Overview') + ' | Autonomic';
    // don't clobber a field the user is currently typing into
    [['fTrial', trialDays()],
      ['fStoreCut', storeCut()], ['fCurrency', db.settings.currency || '$']].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el && el !== document.activeElement) el.value = pair[1];
    });
    /* Neither Edit data nor Links reads a range or a platform: one is a set of
       forms, the other is a list of URLs. A filter bar over either is a control
       that changes nothing. */
    document.getElementById('filterbar').classList.toggle('hidden',
      state.view === 'data' || state.view === 'links' || state.view === 'giveaway' ||
      state.view === 'codes');
    // the forecast is driven by its own assumptions — only the platform filter applies
    ['fgRange', 'fgGrain'].forEach(function (id) {
      var g = document.getElementById(id);
      if (g) g.classList.toggle('hidden', state.view === 'forecast');
    });
    // App usage is per-day by nature: daily actives can't be added into a week
    // without knowing who is who, which is exactly what the ping refuses to
    // carry. Hiding the grain is more honest than silently ignoring it.
    var grainGroup = document.getElementById('fgGrain');
    if (grainGroup && (state.view === 'ping' || state.view === 'timeline' || state.view === 'pings'
        || state.view === 'faults')) {
      grainGroup.classList.add('hidden');
    }
    /* Costs are not per-store — a hosting bill belongs to neither, and no ad
       network reports spend split the way the stores report downloads. The view
       always reads both combined, so the filter is hidden rather than ignored. */
    var platGroup = document.getElementById('fgPlatform');
    if (platGroup) platGroup.classList.toggle('hidden', state.view === 'costs');
    /* The day cursor moves the day the PING counters describe, which is a
       question only App usage asks. Everywhere else it would be a control that
       silently reshapes a view built from a different source — the store's
       ledger, the cost sheet — so it is absent rather than ignored. */
    var dayGroup = document.getElementById('fgDay');
    if (dayGroup) dayGroup.classList.toggle('hidden', state.view !== 'ping');
    document.getElementById('btnEditData').textContent =
      state.view === 'data' ? '← Back' : 'Edit data';
    syncExportUI();
    syncSegments();

    document.querySelectorAll('.view').forEach(function (v) {
      v.classList.toggle('hidden', v.id !== 'view-' + state.view);
    });
    document.querySelectorAll('.tab').forEach(function (t) {
      t.setAttribute('aria-selected', t.dataset.view === state.view ? 'true' : 'false');
    });

    /* Nothing to draw yet — the shape of the view, and the fetch that will fill
       it, are already running. The ping-fed views still ask for their counter
       from here, or the skeleton would be all there ever was. */
    if (needsSkeleton()) {
      showSkeleton(true);
      document.getElementById('view-' + state.view).classList.add('hidden');
      document.getElementById('emptyState').classList.add('hidden');
      if (state.view === 'ping' || state.view === 'timeline' || state.view === 'pings'
          || state.view === 'faults') pingLoad();
      return;
    }
    showSkeleton(false);

    // App usage and Timeline have their own data sources, so both stand up with
    // no store CSVs at all.
    /* Sales stands up with no store CSVs for the same reason Costs does: the
       ledger is entered here, not pasted from a store report, so a dashboard
       with purchases and no downloads has plenty to show. */
    /* Links stands up on a dashboard with no store data at all, for the same
       reason Edit data does: it is not a reading of the numbers. A campaign
       link is usually the FIRST thing set up, before there is anything to
       count. */
    var empty = !db.entries.length && !salesList().length && state.view !== 'data' &&
      state.view !== 'ping' && state.view !== 'timeline' && state.view !== 'costs' &&
      state.view !== 'sales' && state.view !== 'pings' && state.view !== 'faults' &&
      state.view !== 'links' && state.view !== 'giveaway' && state.view !== 'codes';
    document.getElementById('emptyState').classList.toggle('hidden', !empty);
    if (empty) {
      document.getElementById('view-' + state.view).classList.add('hidden');
      document.getElementById('filterbar').classList.add('hidden');
      return;
    }

    if (state.view === 'overview') renderOverview();
    else if (state.view === 'ping') { pingLoad(); renderPing(); }
    else if (state.view === 'timeline') { pingLoad(); storeLoad(); renderTimelineView(); }
    else if (state.view === 'trial') renderTrial();
    else if (state.view === 'cohorts') renderCohorts();
    else if (state.view === 'platforms') renderPlatforms();
    else if (state.view === 'sales') renderSales();
    else if (state.view === 'costs') renderCosts();
    else if (state.view === 'forecast') renderForecast();
    else if (state.view === 'faults') { pingLoad(); renderFaults(); }
    else if (state.view === 'pings') { pingLoad(); renderPings(); }
    else if (state.view === 'links') renderLinks();
    else if (state.view === 'giveaway') { giveawayLoad(); renderGiveaway(); }
    else if (state.view === 'codes') { codesLoad(); renderCodes(); }
    else if (state.view === 'data') renderData();

    layoutTiles();
  }

  /* ------------------------------------------------ view: failures --------
   *
   * What is going wrong out there, and on which build.
   *
   * The only view on this dashboard fed by something that is not a counter.
   * `/ping/err` — the "Installs reporting a failure" row over in App usage —
   * fires ONCE PER INSTALL EVER and carries no tag, so it is a population and
   * permanently unable to say what broke: a phone that hiccuped in March spent
   * its ping and stayed silent through every bug shipped since. `/fault` is the
   * answer to the next question, and it is stored by SIGNATURE (day, call site,
   * failure) rather than by cohort, because a bug is a thing and not a property
   * of an install age.
   *
   * TWO SENTENCES THIS VIEW HAS TO KEEP SAYING, because both are easy and
   * expensive to misread:
   *
   *   a count is INSTALL-DAYS, not occurrences — the app reports a signature at
   *   most once per install per day, so a phone in a retry loop counts once;
   *
   *   and there is no identifier anywhere in this system, so nine install-days
   *   might be nine phones once each or one phone for nine days.
   *
   * The grouping, ranking and version arithmetic are all in analytics.js. This
   * function draws them.
   */

  var FLT_MAX_ROWS = 300;

  /* ---- fault coverage: unknown is not zero ----

     The fault read can stop short of the range (the server's old 4,000-row
     cap kept the OLDEST rows, so every day after about Nov 20 came back
     empty), and an empty day is exactly what a perfect day looks like. Every
     fault-fed number below asks `faultKnown` first and draws "–" / "not
     loaded" for a day the read never returned. analytics.faultCoverage
     prefers the server's own `faultCoverage` record and falls back to judging
     the rows. */
  function faultCov(r) { return A.faultCoverage(pings.report, r && r.to); }

  function faultGap(cov, days) {
    var unknown = (days || []).filter(function (d) { return !A.faultDayKnown(cov, d); });
    return { unknown: unknown, all: !!days && days.length > 0 && unknown.length === days.length,
      some: unknown.length > 0 };
  }

  /** The sentence that says WHICH days are missing and why. Empty when every
   *  day in view was read. */
  function faultGapText(cov, gap) {
    if (!gap.some) return '';
    var why = cov.reason === 'cap' ? 'the ' + fmtInt(A.FAULT_READ_CAP) + '-row read cap'
      : cov.reason === 'truncated' ? 'the server\'s ' + fmtInt(cov.rows || 0) + '-row read limit'
      : cov.reason === 'failed' ? 'the server\'s fault read failed'
      : 'no fault rows arrived after that day';
    if (cov.reason === 'failed') {
      return 'Fault data not loaded for this range: ' + why + '. This is unknown, not zero.';
    }
    if (cov.firstKnown) {
      return 'Fault data not loaded before ' + labelDay(cov.firstKnown) + ': ' + why + '. This is unknown, not zero.';
    }
    return 'Fault data not loaded after ' + labelDay(cov.lastKnown) + ': ' + why + '. This is unknown, not zero.';
  }

  function faultGapHTML(cov, gap) {
    var t = faultGapText(cov, gap);
    if (!t) return '';
    return '<div class="card warn-note" style="margin-bottom:14px"><p><b>' + esc(t) + '</b></p>' +
      '<p class="hint">' + fmtInt(gap.unknown.length) + ' of the days in this range ' +
      (gap.unknown.length === 1 ? 'is' : 'are') + ' drawn as “–” rather than as a quiet day.</p></div>';
  }

  /** The part of a range that WAS read, for a tile's meta line. */
  function faultPartialNote(cov, gap) {
    if (!gap.some || gap.all) return '';
    if (cov.firstKnown) return 'only from ' + labelDay(cov.firstKnown) + ' · ';
    if (cov.lastKnown) return 'only through ' + labelDay(cov.lastKnown) + ' · ';
    return '';
  }

  var NOT_LOADED = '<span class="na">–</span>';

  /** The signatures in view, after the sort control. Grouping and the platform
   *  filter are analytics' job; this only reorders. */
  function faultRows(r) {
    var groups = A.faultGroups(pings.report, pingPlatform(), r && r.from, r && r.to);
    var last = r && r.to;
    if (pingUI.fltSort === 'often') {
      /* Ranked by occurrences rather than by breadth. The default is breadth,
         because that is what decides a hotfix; this is the view for finding a
         loop — a failure firing hundreds of times on a handful of phones is a
         battery and data problem for those users even when the headline count
         is small. */
      groups = groups.slice().sort(function (a, b) {
        if (a.occurrences !== b.occurrences) return b.occurrences - a.occurrences;
        return b.installDays - a.installDays;
      });
    } else if (pingUI.fltSort === 'recent') {
      groups = groups.slice().sort(function (a, b) {
        if (a.lastDay !== b.lastDay) return a.lastDay < b.lastDay ? 1 : -1;
        return b.installDays - a.installDays;
      });
    } else if (pingUI.fltSort === 'new') {
      /* Not a sort but a FILTER, and deliberately so: "new" is the question
         "did today's release break something", and a list that merely floated
         new rows to the top still buries the answer under a backlog of known
         failures the moment there are more than a screenful. */
      groups = groups.filter(function (g) { return last && g.firstDay === last; });
    } else if (pingUI.fltSort === 'fatal') {
      groups = groups.filter(function (g) { return g.fatal; });
    } else if (pingUI.fltSort === 'bg') {
      /* Everything from a process iOS launched in the background (HealthKit
         delivery, a BGTask), including one opened later. A filter, like New:
         these are few and would otherwise sit under the foreground backlog. */
      groups = groups.filter(function (g) { return A.faultLaunch(g); });
    }
    return groups;
  }

  function faultTiles(groups, r, ix, cov, gap) {
    var last = r && r.to;
    var s = A.faultSummary(groups, last);
    var lastKnown = !last || A.faultDayKnown(cov, last);
    var partial = faultPartialNote(cov, gap);
    /* Against the people who were in the app, because a count of failures is
       not a rate. The denominator is the same `open` counter every other rate
       on this dashboard uses, so this number is comparable with them — which is
       also why the numerator is install-days and not occurrences: one phone can
       contribute hundreds of the latter, and the ratio would exceed 100%. */
    var actives = ix && last ? A.activeOn(ix, last) : 0;
    var todayFaults = A.faultsOn(pings.report, pingPlatform(), last);
    /* A tile over a day or a range the read never returned is "–", never 0:
       a quiet day and an unread one look identical as a number. */
    var unread = 'not loaded — unknown, not zero';

    document.getElementById('fltTiles').innerHTML = [
      gap.all ? tile({ label: 'Distinct failures', value: NOT_LOADED, meta: unread }) : tile({
        label: 'Distinct failures', value: fmtInt(s.signatures),
        meta: partial + (s.signatures ? fmtInt(s.occurrences) + ' time'
          + (s.occurrences === 1 ? '' : 's') + ', across ' + fmtInt(s.installDays)
          + ' install-day' + (s.installDays === 1 ? '' : 's')
          : 'nothing reported in this range')
      }),
      !lastKnown ? tile({ label: 'New on ' + labelDay(last), value: NOT_LOADED, meta: unread }) : tile({
        label: 'New on ' + (last ? labelDay(last) : 'the last day'),
        value: fmtInt(s.fresh), color: s.fresh ? COLOR.red : COLOR.muted,
        /* The number worth alerting on. Forty known failures is a backlog;
           one that appeared this morning on the build that shipped yesterday
           is a release going wrong, and a total cannot tell them apart. */
        meta: 'first seen that day'
      }),
      !lastKnown ? tile({ label: 'Still happening', value: NOT_LOADED, meta: unread }) : tile({
        label: 'Still happening', value: fmtInt(s.live),
        meta: last ? 'reported on ' + labelDay(last) : ''
      }),
      gap.all ? tile({ label: 'Crashes', value: NOT_LOADED, meta: unread }) : tile({
        label: 'Crashes', value: fmtInt(s.fatal),
        color: s.fatal ? COLOR.red : COLOR.muted,
        /* A fatal reached the global handler rather than a catch block, so it
           took the app down in front of somebody. It is a different severity
           from a swallowed error and is never pooled with one. */
        meta: partial + 'uncaught — the app went down'
          + (s.bgFatal ? ' · ' + fmtInt(s.bgFatal) + ' in a background launch' : '')
      }),
      !lastKnown ? tile({ label: 'Failing installs on ' + labelDay(last), value: NOT_LOADED, meta: unread }) : tile({
        label: 'Failing installs on ' + (last ? labelDay(last) : 'the last day'),
        value: fmtInt(todayFaults),
        meta: actives ? fmtPct((todayFaults / actives) * 100) + ' of the ' + fmtInt(actives)
          + ' in the app' + ' · install-days, not phones' : 'no opens that day to compare with'
      })
    ].join('');
  }

  function renderFaults() {
    document.getElementById('fltStatus').innerHTML = pingStatusHTML();
    var retry = document.getElementById('pgRetry');
    if (retry) retry.addEventListener('click', function () { pingLoad(true); });

    var ready = pings.status === 'ready' || !!pings.report;
    var hosts = ['fltTiles', 'fltTable'];
    if (!ready) {
      hosts.forEach(function (id) {
        var n = document.getElementById(id);
        if (n) n.innerHTML = '';
      });
      drawChart('fltDaily', { x: [], series: [], emptyText: 'Reading the counter…' });
      return;
    }

    var ix = A.index(pings.report, pingPlatform());
    var r = ix.days && ix.days.length ? pingRange(ix) : null;
    var days = r ? A.range(r.from, r.to) : [];
    var groups = faultRows(r);
    var cov = faultCov(r);
    var gap = faultGap(cov, days);
    document.getElementById('fltStatus').innerHTML = pingStatusHTML() + faultGapHTML(cov, gap);
    retry = document.getElementById('pgRetry');
    if (retry) retry.addEventListener('click', function () { pingLoad(true); });

    faultTiles(groups, r, ix, cov, gap);

    /* Failures beside opens. Two axes would be a lie of scale here — the whole
       point is that one line is normally a rounding error against the other,
       and a chart that normalises them hides the only thing worth seeing. */
    drawChart('fltDaily', {
      x: days.map(dayX), height: 240, format: fmtInt, xLabel: 'Day',
      series: [
        {
          key: 'open', name: 'Opened the app', color: PC.active, type: 'line',
          values: days.map(function (d) { return A.activeOn(ix, d); })
        },
        {
          key: 'fault', name: 'Reported a failure', color: COLOR.red, type: 'line',
          values: days.map(function (d) {
            return A.faultDayKnown(cov, d) ? A.faultsOn(pings.report, pingPlatform(), d) : null;
          })
        }
      ],
      emptyText: gap.all ? 'Fault data not loaded for this range.' : 'No failures reported in this range.'
    });

    var shown = groups.slice(0, FLT_MAX_ROWS);
    if (!shown.length && gap.some) {
      /* Nothing in the rows is not "nothing failed" when some of the range was
         never read: say which, rather than the reassuring empty state. */
      document.getElementById('fltTable').innerHTML = '<div class="empty">' +
        (gap.all ? 'Fault data not loaded for this range, so this list is unknown, not empty.'
          : 'Nothing in the days that were read. ' + esc(faultGapText(cov, gap))) + '</div>';
      return;
    }
    if (!shown.length) {
      document.getElementById('fltTable').innerHTML =
        '<div class="empty">' + (pingUI.fltSort === 'new'
          ? 'Nothing new on the last day — every failure in this range was already known.'
          : pingUI.fltSort === 'fatal'
            ? 'No crashes in this range. Every failure here was caught and handled.'
            : pingUI.fltSort === 'bg'
              ? 'Nothing from a background launch in this range.'
              : 'No failures reported in this range.') + '</div>';
      return;
    }

    var last = r && r.to;
    document.getElementById('fltTable').innerHTML =
      '<table><thead><tr>' +
      '<th>What failed</th><th>Where</th><th class="num">Installs</th>' +
      '<th class="num">Times</th><th class="num">Days</th>' +
      '<th>Build</th><th>Platform</th><th>Last seen</th>' +
      '</tr></thead><tbody>' +
      shown.map(function (g) {
        var v = A.faultTopVersion(g);
        /* One build carrying nearly all of a failure is a regression that
           shipped, and it is called out rather than left to be spotted in a
           percentage. The share is of the reports that NAMED a version — an
           old build cannot — so `unknown` is stated beside it and never folded
           in either direction. The unknown line is drawn WHENEVER there are
           unknowns, including on a row where no version was named at all:
           there "not stated" alone reads as a missing field rather than as a
           real population of old builds. */
        var concentrated = v.version && v.share !== null && v.share >= 80 && v.known >= 3;
        var build = (!v.version ? '<span class="note">not stated</span>'
          : '<b>' + esc(v.version) + '</b> <span class="note">'
            + (v.share === null ? '' : fmtPct(v.share)) + '</span>'
            + (concentrated ? ' <span class="pill warn">only this build</span>' : ''))
          + (v.unknown ? '<br><span class="note">' + fmtInt(v.unknown) + ' from builds too old to say</span>' : '');
        var plat = Object.keys(g.platforms).sort().map(function (p) {
          return esc(A.platformName(p)) + ' ' + fmtInt(g.platforms[p]);
        }).join(' · ') || '<span class="note">unknown</span>';
        /* Times per install is the difference between "everybody hit this once"
           and "one device is in a retry loop" — two completely different bugs
           that either number alone cannot tell apart, which is exactly why both
           columns are here. It is only called out when it is high enough to
           mean something. */
        var intensity = A.faultIntensity(g);
        var loop = intensity !== null && intensity >= 5
          ? '<br><span class="note">' + fmtInt(Math.round(intensity)) + '× per install</span>' : '';
        return '<tr>' +
          '<td><code>' + esc(g.msg) + '</code>' +
          (g.fatal ? ' <span class="pill bad">crash</span>' : '') +
          (A.faultLaunch(g) === 'background' ? ' <span class="pill" title="iOS launched the app in the background and it was never opened">background</span>'
            : A.faultLaunch(g) === 'opened' ? ' <span class="pill" title="Launched in the background, opened later">bg launch</span>' : '') +
          (last && g.firstDay === last ? ' <span class="pill warn">new</span>' : '') + '</td>' +
          '<td><code class="note">' + esc(g.tag) + '</code></td>' +
          '<td class="num"><b>' + fmtInt(g.installDays) + '</b></td>' +
          '<td class="num">' + fmtInt(g.occurrences) + loop + '</td>' +
          '<td class="num">' + fmtInt(g.days) + '</td>' +
          '<td>' + build + '</td>' +
          '<td>' + plat + '</td>' +
          '<td>' + esc(labelDay(g.lastDay)) +
          (g.firstDay !== g.lastDay ? '<br><span class="note">since ' + esc(labelDay(g.firstDay)) + '</span>' : '') +
          '</td></tr>';
      }).join('') +
      '</tbody></table>' +
      (groups.length > shown.length
        ? '<p class="hint">Showing the first ' + fmtInt(shown.length) + ' of ' + fmtInt(groups.length)
          + ' — the export carries all of them.</p>'
        : '');
  }

  /* ------------------------------------------------------- view: pings ----
   *
   * The counter with nothing done to it.
   *
   * Every other ping-fed card on the dashboard is an ANSWER — retention pooled
   * over mature cohorts, activation rates, a weekday shape. This one is the
   * evidence those answers are computed from, one row per stored key, because
   * the question "is that number wrong, or was that day genuinely strange?" has
   * no answer anywhere else on the page. It is also the only place a route that
   * has stopped firing is visible as a route rather than as a flat line.
   *
   * It is deliberately not a chart. A diagnostic view that rounds, buckets or
   * pools has reintroduced exactly the layer you opened it to look underneath.
   */

  var RAW_KINDS = [
    { key: 'open', label: 'Open', color: PC.active, note: 'app launched' },
    { key: 'sub', label: 'Subscribe', color: PC.subs, note: 'a purchase (older builds: any entitlement seen)' },
    { key: 'rst', label: 'Restored', color: PC.subs, note: 'an existing subscription on a new install' },
    { key: 'lap', label: 'Lapsed', color: COLOR.muted, note: 'a subscription this install held lapsed' },
    { key: 'act', label: 'Activation', color: PC.activation, note: 'first HRV reading saved' },
    { key: 'hrv', label: 'Reading', color: PC.reading, note: 'a reading saved that day' },
    { key: 'cap', label: 'Started', color: PC.active, note: 'a reading begun that day' },
    { key: 'pay', label: 'Paywall', color: PC.wall, note: 'met the paywall that day' },
    { key: 'not', label: 'Notification', color: COLOR.s4, note: 'turned one on that day' },
    { key: 'pot', label: 'POTS', color: COLOR.s3, note: 'a POTS capture finished' },
    { key: 'see', label: 'View', color: COLOR.s7, note: 'opened a gated view' },
    /* NOT the fault log: `/ping/err` fires once per install EVER, on the
       first logged error of any kind, and carries no tag. Labelled so that
       a count here can never be read as crashes. */
    { key: 'err', label: 'First failure (once per install, ever)', color: COLOR.red, note: 'once per install, ever — not crashes; the fault log is the Failures tab' },
    { key: 'osh', label: 'Offer shown', color: ENTITY.sales, note: 'an offer was shown' },
    { key: 'odm', label: 'Offer dismissed', color: COLOR.muted, note: 'and turned down' },
    { key: 'oac', label: 'Offer accepted', color: COLOR.green, note: 'buy button tapped' },
    { key: 'log', label: 'Logged', color: COLOR.s1, note: 'logged something by hand' },
    { key: 'use', label: 'Feature', color: COLOR.s3, note: 'Milestones opened or protocol saved' },
    { key: 'fnd', label: 'Finding', color: COLOR.s7, note: 'opened a finding\'s deep dive' },
    { key: 'rpt', label: 'AI report', color: COLOR.s4, note: 'built an AI report' },
    { key: 'rdg', label: 'Reading kind', color: PC.reading, note: 'morning baseline, later baseline or training' },
    { key: 'mbp', label: 'Morning card', color: COLOR.s5, note: 'shown, took it, closed' },
    { key: 'stp', label: 'Strap card', color: COLOR.s6, note: 'shown after failed readings, Amazon tapped' },
    { key: 'rvw', label: 'Review asked', color: COLOR.green, note: 'store review prompt requested (not necessarily shown)' },
    { key: 'rvc', label: 'Review card', color: COLOR.s2, note: 'shown, reviewed, note sent, dismissed' },
    { key: 'cxl', label: 'Cancel survey', color: COLOR.red, note: 'S opened, a reason (E N T A M O B R W), X closed, then P promo / D reminder / H email / C store' },
    { key: 'hdy', label: 'Heard from', color: COLOR.s1, note: 'how they heard of us: F Facebook, A App Store / Google Play (by platform), G Google Search, T TikTok, I Instagram, E Reddit, D doctor or clinic, R friend, O other (S asked, X closed)' }
  ];

  /**
   * Flatten the report into one row per (route, arrival day, cohort key).
   *
   * The range filter is applied to the ARRIVAL day, not to the cohort: this
   * view is a log of what came in, so "last 30 days" has to mean the pings that
   * arrived in the last 30 days. That is the opposite of `scopeToRange` above,
   * where the question is about the installs themselves — and the difference is
   * worth keeping straight, because the two windows genuinely disagree (a ping
   * that arrived today can belong to a cohort from March).
   */
  /* The letter on a route that is neither a capture nor a paywall, in words.
     On the three subscription routes it is the PLAN, and a `sub` row with none
     is an older build's ping (which meant "found a subscription") — said as
     such rather than as a blank, since the blank is the interesting part. */
  function slotLabel(kind, c) {
    if (c.method || c.surface) return '';
    if (kind === 'sub' || kind === 'rst' || kind === 'lap') {
      var plan = c.plan || c.slot;
      return plan ? A.planName(plan) : (kind === 'sub' ? 'Plan unknown (older build)' : '');
    }
    return c.slot ? A.slotName(kind, c.slot) : '';
  }

  function rawPingRows(r) {
    var letter = { ios: 'I', android: 'A' }[state.platform] || null;
    var out = [];
    RAW_KINDS.forEach(function (k) {
      if (pingUI.rawKind !== 'all' && pingUI.rawKind !== k.key) return;
      var rows = (pings.report && pings.report[k.key]) || [];
      rows.forEach(function (day) {
        if (r && r.from && day.day < r.from) return;
        if (r && r.to && day.day > r.to) return;
        (day.cohorts || []).forEach(function (c) {
          if (letter && c.platform !== letter) return;
          out.push({
            kind: k.key, kindLabel: k.label, color: k.color,
            arrived: day.day,
            key: c.key,
            cohort: c.cohort,
            platform: c.platform,
            /* The 8th character means different things on different routes —
               a sensor on the reading ones, a surface on the paywall one — so
               the row carries both under the names the endpoint gives them,
               and the table prints whichever the row actually has. */
            method: c.method,
            surface: c.surface,
            /* Whatever the letter is called on this route — the endpoint
               resolves it, so the table can print a name without holding a copy
               of every alphabet. */
            label: c.label || slotLabel(k.key, c),
            plan: c.plan || null,
            slotLetter: c.slot || null,
            tier: c.tier,
            /* Age can legitimately be negative by a day: the cohort date is the
               install's own local day and the arrival day is stamped US
               Eastern, so an install west of Eastern that opens the app late
               can stamp tomorrow's cohort onto today's arrival. Shown as it is
               rather than clamped — this is the view where an oddity should be
               visible, not tidied. */
            age: A.ageBetween ? A.ageBetween(c.cohort, day.day) : diffDays(c.cohort, day.day),
            count: c.count
          });
        });
      });
    });
    /* Newest arrival first, then biggest count — a diagnostic list is read from
       the top and the top should be the most recent thing that happened. */
    out.sort(function (a, b) {
      if (a.arrived !== b.arrived) return a.arrived < b.arrived ? 1 : -1;
      if (a.count !== b.count) return b.count - a.count;
      return a.key < b.key ? -1 : 1;
    });
    return out;
  }

  /* ------------------------------------------ a subscribe ping as a sale

     A `sub` row already holds everything a purchase record needs except the
     money: the day it arrived, the store, the plan letter and the install date.
     `recordSaleFromPing` drafts that purchase into the Edit data form and leaves
     the price for you, because the ping never carries one — the promo and
     founder years are sold below the list price, and a guessed price would be a
     wrong number in every revenue figure. Nothing is written until Add.

     The ping's plan letter is finer than the ledger's: Y, P and F are all a
     year. The ledger records the TERM (it is what MRR is computed from), so
     all three become `annual` and the note keeps which one it was.

     A saved draft is TIED to its ping: the purchase stores `ping`, the row's
     own identity (`pingRef`: arrival day + stored cohort key, which already
     carries platform, plan and tier), and the row reads Recorded once that
     many purchases point at it. A tie rather than a match on date, store and
     install date, because the store's date can land a day either side of the
     arrival day and correcting it must not un-record the row, and because a
     purchase typed in by hand for the same buyer must not record it either.
     Deleting the purchase unties it. */
  var PING_PLAN_TO_SALE = { Y: 'annual', P: 'annual', F: 'annual', M: 'monthly' };

  function pingRef(x) { return x.arrived + '|' + x.key; }

  function salesForPing(x) {
    var ref = pingRef(x);
    return salesList().reduce(function (n, raw) {
      return raw && raw.ping === ref ? n + Math.max(1, +raw.qty || 1) : n;
    }, 0);
  }

  function lastPriceFor(platform, plan) {
    var best = null;
    salesList().forEach(function (raw) {
      if (!raw || raw.refunded || raw.platform !== platform || raw.plan !== plan) return;
      if (!(+raw.price > 0)) return;
      if (!best || raw.date > best.date) best = raw;
    });
    return best;
  }

  function recordSaleFromPing(x) {
    var planLetter = x.plan || x.slotLetter || null;
    var plan = PING_PLAN_TO_SALE[planLetter] || 'unknown';
    var platform = x.platform === 'A' ? 'android' : 'ios';
    var ref = plan === 'unknown' ? null : lastPriceFor(platform, plan);
    var hint = '<b>Drafted from a subscribe ping</b> that arrived ' + esc(labelFull(x.arrived)) +
      ' from an install of ' + esc(labelFull(x.cohort)) + '. Enter the <b>price paid</b> and press Add.';
    if (x.platform !== 'A' && x.platform !== 'I') hint += ' The ping named no store, so check it.';
    if (!planLetter) {
      hint += ' It came from an older build, whose subscribe ping also fired on a restore or a second phone — ' +
        'make sure this was a sale, and set the plan.';
    } else if (planLetter === 'P' || planLetter === 'F') {
      hint += ' This was the <b>' + esc(A.planName(planLetter).toLowerCase()) + '</b>, sold below the list price.';
    } else if (ref) {
      hint += ' The last ' + esc(planLabel(plan).toLowerCase()) + ' ' + PLATFORMS[platform] +
        ' purchase on record was ' + fmtMoney(+ref.price) + '.';
    }
    if (x.remaining > 1) {
      hint += ' This row holds <b>' + fmtInt(x.remaining) + '</b> unrecorded purchases from that install day; ' +
        'add them one at a time.';
    }
    hint += ' The store can date a purchase a day either side of when the ping arrived; correct the date ' +
      'freely, the purchase stays tied to this ping.';
    salePrefill = {
      date: x.arrived,
      platform: platform,
      plan: plan,
      price: '',
      cohort: x.cohort,
      note: 'From subscribe ping' + (planLetter ? ' · ' + A.planName(planLetter) : ''),
      ping: pingRef(x),
      hint: hint
    };
    setView('data');
    window.requestAnimationFrame(function () {
      var form = document.getElementById('slSaleForm');
      if (!form) return;
      var acc = form.closest('details');
      if (acc) acc.open = true;
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      var price = document.getElementById('slPrice');
      if (price) price.focus();
    });
  }

  function renderPings() {
    document.getElementById('pgRawStatus').innerHTML = pingStatusHTML();
    var retry = document.getElementById('pgRetry');
    if (retry) retry.addEventListener('click', function () { pingLoad(true); });

    var ready = pings.status === 'ready' || !!pings.report;
    if (!ready) {
      document.getElementById('pgRawTiles').innerHTML = '';
      document.getElementById('pgRawTable').innerHTML = '';
      return;
    }

    var ix = A.index(pings.report, pingPlatform());
    var r = ix.days && ix.days.length ? pingRange(ix) : null;
    var rows = rawPingRows(r);

    /* Tiles count PINGS, not installs: a row's `count` is how many pings shared
       that key, so summing them is the only figure here that is not a rate. */
    var byKind = {};
    RAW_KINDS.forEach(function (k) { byKind[k.key] = 0; });
    var keys = {};
    rows.forEach(function (x) { byKind[x.kind] = (byKind[x.kind] || 0) + x.count; keys[x.key] = true; });

    document.getElementById('pgRawTiles').innerHTML = [
      tile({
        label: 'Ping rows', value: fmtInt(rows.length), smallValue: true,
        meta: r ? labelFull(r.from) + ' → ' + labelFull(r.to) : 'all time'
      }),
      tile({ label: 'Open pings', color: PC.active, value: fmtInt(byKind.open), meta: 'app launches counted' }),
      tile({ label: 'Subscribe pings', color: PC.subs, value: fmtInt(byKind.sub),
        meta: 'purchases reported by the app, unverified; older builds sent one per install ever, restores included' }),
      tile({ label: 'Restore pings', color: PC.subs, value: fmtInt(byKind.rst), meta: 'an existing subscription arriving on a new install — not a sale' }),
      tile({ label: 'Lapse pings', color: COLOR.muted, value: fmtInt(byKind.lap), meta: 'a subscription this install held lapsed' }),
      tile({ label: 'Activation pings', color: PC.activation, value: fmtInt(byKind.act), meta: 'first HRV reading saved' }),
      tile({ label: 'Reading pings', color: PC.reading, value: fmtInt(byKind.hrv), meta: 'once per install per day' }),
      tile({ label: 'Paywall pings', color: PC.wall, value: fmtInt(byKind.pay), meta: 'once per install per day' }),
      tile({
        label: 'Distinct cohort keys', value: fmtInt(Object.keys(keys).length), smallValue: true,
        meta: 'cohort day + platform'
          + (pingUI.rawKind === 'act' || pingUI.rawKind === 'hrv' ? ' + sensor' : '')
          + (pingUI.rawKind === 'pay' ? ' + surface' : '')
          + (pingUI.rawKind === 'sub' || pingUI.rawKind === 'rst' || pingUI.rawKind === 'lap' ? ' + plan' : '')
          + ' + tier'
      })
    ].join('');

    var host = document.getElementById('pgRawTable');
    /* The err route sits one tab away from the fault log and is easy to read
       as crashes. Said wherever its rows (or its filter) are on screen. */
    var errHint = pingUI.rawKind === 'err' || rows.some(function (x) { return x.kind === 'err'; })
      ? '<p class="hint" style="margin-top:8px"><b>First failure</b> fires once per install, ever. ' +
        'This route is not the fault log. Crashes and what broke are on the Failures tab.</p>'
      : '';
    if (!rows.length) {
      host.innerHTML = '<div class="empty">No pings in this range' +
        (state.platform === 'ios' || state.platform === 'android' ? ' for this platform' : '') + '.</div>' + errHint;
      return;
    }

    /* Capped, and the cap is SAID. A year of opens is thousands of rows, and a
       table that silently stops at 500 reads as "that is all there is" — which
       on a diagnostic view is the one lie that matters. */
    var CAP = 500;
    var shown = rows.slice(0, CAP);

    /* Subscribe rows get a Record button that drafts the purchase into Edit
       data; a row the ledger already covers says so instead. */
    var hasSub = shown.some(function (x) { return x.kind === 'sub'; });
    shown.forEach(function (x) {
      if (x.kind !== 'sub') return;
      x.recorded = Math.min(x.count, salesForPing(x));
      x.remaining = x.count - x.recorded;
    });
    function saleCell(x, i) {
      if (x.kind !== 'sub') return '';
      if (!x.remaining) return '<span class="pill green">Recorded</span>';
      return '<button class="btn sm" data-ping-sale="' + i + '">Record sale' +
        (x.count > 1 ? ' (' + fmtInt(x.remaining) + ' left)' : '') + '</button>';
    }

    host.innerHTML =
      '<div class="table-scroll"><table><thead><tr>' +
      '<th style="text-align:left">Route</th><th>Arrived</th><th>Cohort</th><th>Age</th>' +
      '<th style="text-align:left">Platform</th><th style="text-align:left">Sensor / surface / plan</th>' +
      '<th style="text-align:left">Tier</th><th style="text-align:left">Key</th><th>Count</th>' +
      (hasSub ? '<th></th>' : '') +
      '</tr></thead><tbody>' +
      shown.map(function (x, i) {
        return '<tr>' +
          '<td style="text-align:left"><span class="swatch" style="background:' + x.color + '"></span>' + esc(x.kindLabel) + '</td>' +
          '<td>' + esc(labelDay(x.arrived)) + '</td>' +
          '<td>' + esc(labelDay(x.cohort)) + '</td>' +
          '<td>D' + x.age + '</td>' +
          '<td style="text-align:left">' + esc(A.platformName(x.platform)) + '</td>' +
          '<td style="text-align:left">' +
            (x.method ? esc(A.methodName(x.method))
              : x.surface ? esc(A.surfaceName(x.surface))
              : x.label ? esc(x.label)
              : '<span class="na">–</span>') + '</td>' +
          '<td style="text-align:left">' +
            (x.tier ? esc(A.tierName(x.tier)) : '<span class="na">–</span>') + '</td>' +
          '<td style="text-align:left"><code>' + esc(x.key) + '</code></td>' +
          '<td>' + fmtInt(x.count) + '</td>' +
          (hasSub ? '<td>' + saleCell(x, i) + '</td>' : '') +
          '</tr>';
      }).join('') +
      '</tbody></table></div>' +
      (rows.length > CAP
        ? '<p class="hint" style="margin-top:8px">Showing the ' + fmtInt(CAP) + ' most recent of ' +
          fmtInt(rows.length) + ' rows. Narrow the range, or export the CSV for all of them.</p>'
        : '') + errHint;

    host.querySelectorAll('[data-ping-sale]').forEach(function (b) {
      b.addEventListener('click', function () { recordSaleFromPing(shown[+b.dataset.pingSale]); });
    });
  }


  /* ------------------------------------------------------- view: links ----
   *
   * Campaign download links.
   *
   * This is the only view on the dashboard that WRITES to the public site.
   * Everything else here reads numbers; saving a campaign here publishes a real
   * page at autonomic.care/download/<slug> — the API renders it and puts it in
   * the bucket, with both destination URLs baked in, the moment the sync lands.
   * See sls/lambdas/api/links.js.
   *
   * The slug is the identity, not a generated id, which is what makes editing
   * the path a delete-and-create rather than a rename. The form says so, and
   * the confirm says the old link stops working: a campaign link is printed in
   * a video description or under a QR code, where a dead URL is not
   * recoverable.
   */

  function linkList() { return db.links || (db.links = []); }

  function linkBySlug(slug) {
    return linkList().filter(function (l) { return l.slug === slug; })[0] || null;
  }

  var LINK_SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
  /* `index` is the object /download itself is served from. The rest are what a
     browser or a crawler asks for underneath a path. */
  var LINK_RESERVED = ['index', 'index.html', 'favicon.ico', 'robots.txt', 'sitemap.xml'];

  function linkUrl(slug) { return 'https://autonomic.care/download/' + slug; }

  /* Mirrors storeUrl() in landing/src/lib/site.ts. Duplicated rather than
     imported — that file is TypeScript inside a Vite build and this dashboard
     has no build step — so if the app id or the provider token ever change,
     both copies move. Apple attributes a campaign only when `pt` AND `ct` are
     both present; Play has no account token and carries the whole campaign in
     one URL-encoded `referrer`. */
  var APPLE_PROVIDER_TOKEN = '126963570';
  var APPLE_APP_ID = '6789786971';
  var PLAY_PACKAGE = 'com.autonomic.journal';

  /* Apple's campaign token is free-form and capped at 40 characters, so it can
     be the campaign's real name. Google's is a utm triple parsed out of one
     referrer string, and a utm value with spaces and punctuation in it is a
     mess in every report that groups on it — so the two are fed different
     things on purpose: Apple gets the name, Play and GA get the slug. */
  function suggestedIosUrl(name) {
    return 'https://apps.apple.com/app/apple-store/id' + APPLE_APP_ID +
      '?pt=' + APPLE_PROVIDER_TOKEN + '&ct=' + encodeURIComponent(name.slice(0, 40)) + '&mt=8';
  }

  function suggestedAndroidUrl(tag) {
    var referrer = 'utm_source=' + tag + '&utm_medium=referral&utm_campaign=' + tag;
    return 'https://play.google.com/store/apps/details?id=' + PLAY_PACKAGE +
      '&referrer=' + encodeURIComponent(referrer);
  }

  function suggestedWebUrl(tag) {
    return 'https://autonomic.care/?utm_source=' + tag +
      '&utm_medium=referral&utm_campaign=' + tag;
  }

  /* A campaign name reduced to something that can sit in a URL unencoded. Also
     what the New link form offers as a path when only a name has been typed. */
  function slugify(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  }

  function validLinkUrl(v) {
    return v === '' || /^https?:\/\/[^\s"'<>]+$/i.test(v);
  }

  function putLink(link) {
    var list = linkList(), at = -1;
    list.forEach(function (l, i) { if (l.slug === link.slug) at = i; });
    if (at >= 0) list[at] = link; else list.push(link);
    list.sort(function (a, b) { return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0; });
    /* No invalidate(): a campaign link is not in any derived series. It moves
       the site, not the numbers. */
    save();
  }

  function removeLink(slug) {
    db.links = linkList().filter(function (l) { return l.slug !== slug; });
    save();
  }

  /* ------------------------------------------------ view: giveaway --------
   *
   * The awareness-month giveaway sign-ups, straight from the table: one row per
   * address, its entry days and the install it last wrote from. Fetched on
   * opening the view (and by its Refresh button), never by the five-minute
   * tick and never cached to localStorage — these are email addresses, and a
   * dashboard's browser storage is not where they should sit.
   */
  var giveaway = { data: null, status: 'idle', error: '' };
  var GV_SENSORS = { W: 'Apple Watch', B: 'Strap', F: 'Camera', G: 'Garmin' };
  var GV_TIERS = { F: 'Free', T: 'Trial', P: 'Pro' };
  var GV_PLATFORMS = { I: 'iOS', A: 'Android', U: 'Unknown' };

  function giveawayLoad(force) {
    if (giveaway.status === 'loading') return Promise.resolve();
    if (giveaway.data && !force) return Promise.resolve();
    giveaway.status = 'loading';
    if (state.view === 'giveaway') renderGiveaway();
    return window.Api.call('GIVEAWAY').then(function (res) {
      giveaway.data = res || { rows: [] };
      giveaway.status = 'ready';
      giveaway.error = '';
    }).catch(function (err) {
      giveaway.status = 'error';
      giveaway.error = (err && err.message) || 'Could not load the sign-ups.';
    }).then(function () {
      if (state.view === 'giveaway') renderGiveaway();
    });
  }

  function giveawayRows() {
    var rows = (giveaway.data && giveaway.data.rows) || [];
    var dev = document.getElementById('gvShowDev');
    return dev && dev.checked ? rows : rows.filter(function (r) { return !r.dev; });
  }

  function renderGiveaway() {
    var host = document.getElementById('gvTable');
    var tiles = document.getElementById('gvTiles');
    if (!host || !tiles) return;
    var d = giveaway.data;
    var max = (d && d.maxEntries) || 10;
    if (d && d.start && d.end) {
      document.getElementById('gvWindow').textContent =
        labelFull(d.start) + ' → ' + labelFull(d.end) + ' · one entry per day with a reading, up to ' + max;
    }
    if (!d) {
      tiles.innerHTML = '';
      host.innerHTML = '<div class="empty">' + (giveaway.status === 'error'
        ? esc(giveaway.error) : 'Loading sign-ups…') + '</div>';
      return;
    }

    var rows = giveawayRows();
    var entries = rows.reduce(function (a, r) { return a + r.entryCount; }, 0);
    var full = rows.filter(function (r) { return r.entryCount >= max; }).length;
    var byPlat = {};
    var byTier = {};
    rows.forEach(function (r) {
      byPlat[r.platform] = (byPlat[r.platform] || 0) + 1;
      var t = r.tier || '?';
      byTier[t] = (byTier[t] || 0) + 1;
    });
    tiles.innerHTML = [
      tile({ label: 'Sign-ups', value: fmtInt(rows.length),
        meta: Object.keys(byPlat).map(function (p) { return (GV_PLATFORMS[p] || p) + ' ' + byPlat[p]; }).join(' · ') || 'none yet' }),
      tile({ label: 'Entries', value: fmtInt(entries),
        meta: rows.length ? (entries / rows.length).toFixed(1) + ' per person' : '–' }),
      tile({ label: 'Maxed out', value: fmtInt(full), meta: 'reached ' + max + ' entries' }),
      tile({ label: 'By tier', value: fmtInt(byTier.P || 0), smallValue: true,
        meta: 'Pro · ' + (byTier.T || 0) + ' trial · ' + (byTier.F || 0) + ' free' })
    ].join('');

    if (!rows.length) {
      host.innerHTML = '<div class="empty">No sign-ups yet.</div>';
      return;
    }
    host.innerHTML = '<table><thead><tr><th>Email</th><th>Entries</th><th>Days · sensor</th>' +
      '<th>Cohort</th><th>Platform</th><th>Tier</th><th>Build</th><th>Signed up</th><th>Updated</th></tr></thead><tbody>' +
      rows.map(function (r) {
        var days = r.entries.map(function (e) {
          return '<span class="note" title="' + esc(GV_SENSORS[e.m] || 'No live sensor') + '">' +
            esc(String(e.d).slice(5)) + ' ' + esc(e.m || '–') + '</span>';
        }).join(' ');
        return '<tr><td>' + esc(r.email) + (r.dev ? ' <span class="na">dev</span>' : '') + '</td>' +
          '<td><b>' + r.entryCount + '</b> / ' + max + '</td>' +
          '<td>' + (days || '<span class="na">none yet</span>') + '</td>' +
          '<td>' + esc(r.cohort ? labelFull(r.cohort) : '–') + '</td>' +
          '<td>' + esc(GV_PLATFORMS[r.platform] || r.platform) + '</td>' +
          '<td>' + esc(GV_TIERS[r.tier] || '–') + '</td>' +
          '<td>' + esc(r.version || '–') + '</td>' +
          '<td>' + esc(r.firstAt ? relTime(Date.parse(r.firstAt)) : '–') + '</td>' +
          '<td>' + esc(r.lastAt ? relTime(Date.parse(r.lastAt)) : '–') + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function giveawayCsv() {
    var q = function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; };
    var lines = [['email', 'entries', 'days', 'sensors', 'cohort', 'platform', 'tier', 'version', 'dev', 'signed_up', 'updated'].join(',')];
    giveawayRows().forEach(function (r) {
      lines.push([
        r.email, r.entryCount,
        r.entries.map(function (e) { return e.d; }).join(' '),
        r.entries.map(function (e) { return e.m || '-'; }).join(' '),
        r.cohort, GV_PLATFORMS[r.platform] || r.platform, GV_TIERS[r.tier] || '', r.version, r.dev ? 'yes' : '',
        r.firstAt, r.lastAt
      ].map(q).join(','));
    });
    return lines.join('\n');
  }

  /* --------------------------------------------------- view: codes --------
   *
   * Access codes: days of full access handed to one person at a time. The list
   * is fetched on opening the view and after a create, never by the five-minute
   * tick. A code works once. There is a create and no edit or delete, on
   * purpose: the grant lives on the phone once a code is redeemed (see sls/lambdas/ping/codes.js).
   */
  var codes = { data: null, status: 'idle', error: '' };
  var CD_FOREVER = 999;

  function codeLength(days, kind, pct) {
    if (kind === 'promo') return '$24.99/year';
    if (kind === 'discount') return (pct || 0) + '% off at /pro';
    return days >= CD_FOREVER ? 'Forever' : days + (days === 1 ? ' day' : ' days');
  }

  /* A Stripe-bought Pro code (kind 'paid', sls/lambdas/pay). Up to `maxUses`
     redemptions, and the clock starts at the first one: `expiresAt` is unset
     until then. Every field may be missing on a row from an older server, so
     each one falls back rather than throwing. */
  var CD_PLANS = { m1: '1 month', m3: '3 months', y1: '1 year' };
  function cdDate(iso) {
    var ms = iso ? Date.parse(iso) : NaN;
    if (!isFinite(ms)) return '';
    var d = new Date(ms);
    return MON[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear();
  }
  function cdCents(c) {
    if (typeof c !== 'number' || !isFinite(c)) return '';
    return '$' + (c % 100 ? (c / 100).toFixed(2) : String(c / 100));
  }
  function paidCode(r, now) {
    now = now === undefined ? Date.now() : now;
    var uses = Number(r.uses) || 0;
    var max = Number(r.maxUses) || 5;
    var exp = r.expiresAt ? Date.parse(r.expiresAt) : NaN;
    var status = uses >= max ? 'used up'
      : isFinite(exp) && exp <= now ? 'expired'
      : uses > 0 || r.activatedAt ? 'active' : 'unused';
    return {
      plan: CD_PLANS[r.plan] || (r.days ? codeLength(r.days) : 'Pro'),
      amount: cdCents(r.amountCents),
      email: r.email || '',
      uses: uses + ' of ' + max,
      first: cdDate(r.activatedAt),
      expires: cdDate(r.expiresAt),
      status: status
    };
  }
  function paidSummary(rows) {
    var paid = rows.filter(function (r) { return r.kind === 'paid'; });
    return {
      sold: paid.length,
      cents: paid.reduce(function (a, r) { return a + (Number(r.amountCents) || 0); }, 0),
      redeemed: paid.filter(function (r) { return (Number(r.uses) || 0) > 0 || r.activatedAt; }).length
    };
  }

  function codesLoad(force) {
    if (codes.status === 'loading') return Promise.resolve();
    if (codes.data && !force) return Promise.resolve();
    codes.status = 'loading';
    if (state.view === 'codes') renderCodes();
    return window.Api.call('CODES').then(function (res) {
      codes.data = res || { rows: [] };
      codes.status = 'ready';
      codes.error = '';
    }).catch(function (err) {
      codes.status = 'error';
      codes.error = (err && err.message) || 'Could not load the codes.';
    }).then(function () {
      if (state.view === 'codes') renderCodes();
    });
  }

  function renderCodes() {
    var host = document.getElementById('cdTable');
    var tiles = document.getElementById('cdTiles');
    if (!host || !tiles) return;
    var d = codes.data;
    if (!d) {
      tiles.innerHTML = '';
      host.innerHTML = '<div class="empty">' + (codes.status === 'error'
        ? esc(codes.error) : 'Loading codes…') + '</div>';
      return;
    }
    var rows = d.rows || [];
    var used = rows.filter(function (r) { return r.used; }).length;
    var promo = rows.filter(function (r) { return r.kind === 'promo'; }).length;
    var disc = rows.filter(function (r) { return r.kind === 'discount'; });
    var paid = paidSummary(rows);
    var forever = rows.filter(function (r) { return r.kind !== 'promo' && r.kind !== 'paid' && r.kind !== 'discount' && r.days >= CD_FOREVER; }).length;
    tiles.innerHTML = [
      tile({ label: 'Codes', value: fmtInt(rows.length), meta: forever + ' forever · ' + (rows.length - forever - promo - paid.sold - disc.length) + ' timed · ' + promo + ' $24.99/yr' +
        (paid.sold ? ' · ' + paid.sold + ' paid' : '') + (disc.length ? ' · ' + disc.length + ' discount' : '') }),
      tile({ label: 'Used', value: fmtInt(used), meta: 'redeemed, cannot be entered again' }),
      tile({ label: 'Unused', value: fmtInt(rows.length - used), meta: 'still waiting to be entered' })
    ].concat(paid.sold ? [
      tile({ label: 'Paid codes', value: fmtInt(paid.sold), meta: cdCents(paid.cents) + ' revenue · ' + paid.redeemed + ' redeemed' })
    ] : []).join('');

    if (!rows.length) {
      host.innerHTML = '<div class="empty">No codes yet. Create one above.</div>';
      return;
    }
    host.innerHTML = '<table><thead><tr><th>Code</th><th>Gives</th><th>For</th><th>Status</th>' +
      '<th>Redeemed</th><th>Created</th><th></th></tr></thead><tbody>' +
      rows.map(function (r) {
        if (r.kind === 'discount') {
          var uses = (Number(r.uses) || 0) + (r.maxUses ? ' of ' + r.maxUses : '') + ' used';
          var dpill = r.status === 'ok' ? 'pill green' : 'pill';
          return '<tr><td><code>' + esc(r.code) + '</code> <span class="pill">Website</span></td>' +
            '<td>' + esc(codeLength(0, 'discount', r.percentOff)) + '</td>' +
            '<td>' + (r.note ? esc(r.note) : '<span class="na">–</span>') + '</td>' +
            '<td><span class="' + dpill + '">' + esc(r.status === 'ok' ? 'active' : r.status) + '</span> <span class="note">' + esc(uses) + '</span></td>' +
            '<td>' + (r.redeemedAt ? esc('Last ' + relTime(Date.parse(r.redeemedAt))) : '<span class="na">–</span>') +
              (r.endsAt ? ' <span class="note">' + esc('ends ' + cdDate(r.endsAt)) + '</span>' : '') + '</td>' +
            '<td>' + esc(r.createdAt ? relTime(Date.parse(r.createdAt)) : '–') + '</td>' +
            '<td><button class="btn sm" data-copy-code="' + esc(r.code) + '">Copy</button></td></tr>';
        }
        if (r.kind === 'paid') {
          var p = paidCode(r);
          var pill = p.status === 'active' ? 'pill green' : 'pill';
          return '<tr><td><code>' + esc(r.code) + '</code> <span class="pill">Stripe</span></td>' +
            '<td>' + esc(p.plan) + (p.amount ? ' · ' + esc(p.amount) : '') +
              (r.discount ? ' <span class="note">' + esc(r.discount + ' ' + (r.percentOff || 0) + '% off') + '</span>' : '') + '</td>' +
            '<td>' + (p.email ? esc(p.email) : '<span class="na">–</span>') + '</td>' +
            '<td><span class="' + pill + '">' + esc(p.status) + '</span> <span class="note">' + esc(p.uses) + ' uses</span></td>' +
            '<td>' + (p.first
              ? esc('First ' + p.first + (p.expires ? ' · expires ' + p.expires : ''))
              : '<span class="na">Not redeemed yet</span>') + '</td>' +
            '<td>' + esc(r.createdAt ? relTime(Date.parse(r.createdAt)) : '–') + '</td>' +
            '<td><button class="btn sm" data-copy-code="' + esc(r.code) + '">Copy</button></td></tr>';
        }
        var last = r.redeemedAt
          ? relTime(Date.parse(r.redeemedAt)) + ' · ' + (GV_PLATFORMS[r.redeemedPlatform] || '–') +
            (r.redeemedVersion ? ' ' + r.redeemedVersion : '')
          : '';
        return '<tr><td><code>' + esc(r.code) + '</code></td>' +
          '<td>' + esc(codeLength(r.days, r.kind)) + '</td>' +
          '<td>' + (r.note ? esc(r.note) : '<span class="na">–</span>') + '</td>' +
          '<td>' + (r.used ? '<b>Used</b>' : '<span class="na">Unused</span>') + '</td>' +
          '<td>' + (last ? esc(last) : '<span class="na">–</span>') + '</td>' +
          '<td>' + esc(r.createdAt ? relTime(Date.parse(r.createdAt)) : '–') + '</td>' +
          '<td><button class="btn sm" data-copy-code="' + esc(r.code) + '">Copy</button></td></tr>';
      }).join('') + '</tbody></table>';
  }

  function codeCreate() {
    var status = document.getElementById('cdStatus');
    var btn = document.getElementById('cdCreate');
    var kv = document.getElementById('cdKind').value;
    var kind = kv === 'promo' || kv === 'discount' ? kv : 'days';
    var days = Math.round(Number(document.getElementById('cdDays').value));
    if (kind === 'days' && !(days >= 1 && days <= CD_FOREVER)) {
      status.textContent = 'Days must be a whole number from 1 to ' + CD_FOREVER + '.';
      return;
    }
    var payload = {
      kind: kind,
      days: kind === 'days' ? days : 0,
      code: document.getElementById('cdCode').value,
      note: document.getElementById('cdNote').value
    };
    if (kind === 'discount') {
      payload.percentOff = Math.round(Number(document.getElementById('cdPercent').value));
      if (!(payload.percentOff >= 1 && payload.percentOff <= 90)) {
        status.textContent = 'Percent off must be a whole number from 1 to 90.';
        return;
      }
      payload.maxUses = document.getElementById('cdMaxUses').value;
      payload.validDays = document.getElementById('cdValidDays').value;
    }
    btn.disabled = true;
    status.textContent = 'Creating…';
    window.Api.call('CODE_CREATE', payload).then(function (res) {
      if (!res || !res.ok) {
        status.textContent = (res && res.error) || 'Could not create the code.';
        return;
      }
      var made = res.code;
      if (codes.data) codes.data.rows = [made].concat(codes.data.rows || []);
      document.getElementById('cdCode').value = '';
      document.getElementById('cdNote').value = '';
      status.textContent = 'Created ' + made.code + ' · ' + codeLength(made.days, made.kind, made.percentOff).toLowerCase();
      copyText(made.code).then(function () {
        status.textContent += ' · copied to the clipboard';
      }).catch(function () { /* the code is on screen either way */ });
      renderCodes();
    }).catch(function (err) {
      status.textContent = (err && err.message) || 'Could not create the code.';
    }).then(function () { btn.disabled = false; });
  }

  function renderLinks() {
    var list = linkList();
    var host = document.getElementById('lkTable');
    if (!host) return;
    if (!list.length) {
      host.innerHTML = '<div class="empty">No campaign links yet. ' +
        '<code>/download</code> still works on its own — add one here when a campaign needs its own attribution.</div>';
      return;
    }
    host.innerHTML = '<table><thead><tr><th>Link</th><th>Campaign</th>' +
      '<th>iPhone</th><th>Android</th><th>Desktop</th><th></th></tr></thead><tbody>' +
      list.map(function (l) {
        var cell = function (v, fallback) {
          return v
            ? '<span class="note" title="' + esc(v) + '">' + esc(v.length > 44 ? v.slice(0, 44) + '…' : v) + '</span>'
            : '<span class="na">' + fallback + '</span>';
        };
        return '<tr><td><a href="' + esc(linkUrl(l.slug)) + '" target="_blank" rel="noreferrer">/download/' +
            esc(l.slug) + '</a></td>' +
          '<td>' + esc(l.label || '–') +
            (l.note ? '<br><span class="note">' + esc(l.note) + '</span>' : '') + '</td>' +
          '<td>' + cell(l.ios, 'default') + '</td>' +
          '<td>' + cell(l.android, 'default') + '</td>' +
          '<td>' + cell(l.web, 'home page') + '</td>' +
          '<td><button class="btn sm" data-link-copy="' + esc(l.slug) + '">Copy</button> ' +
            '<button class="btn sm" data-link-edit="' + esc(l.slug) + '">Edit</button></td></tr>';
      }).join('') + '</tbody></table>';

    host.querySelectorAll('[data-link-edit]').forEach(function (b) {
      b.addEventListener('click', function () { openLinkForm(b.dataset.linkEdit); });
    });
    host.querySelectorAll('[data-link-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        copyText(linkUrl(b.dataset.linkCopy)).then(function () { toast('Link copied.'); });
      });
    });
  }

  function openLinkForm(slug) {
    var link = slug ? linkBySlug(slug) : null;
    var host = revealCard(document.getElementById('lkForm'));
    host.classList.remove('hidden');
    var v = function (x) { return x || ''; };

    host.innerHTML = '<div class="event-form">' +
      '<div class="field"><label for="lkSlug">Path (after /download/)</label>' +
      '<input type="text" id="lkSlug" maxlength="48" placeholder="facebook" value="' + esc(v(link && link.slug)) + '"></div>' +
      '<div class="field grow"><label for="lkLabel">Campaign name</label>' +
      '<input type="text" id="lkLabel" maxlength="120" placeholder="Facebook ads — August" value="' + esc(v(link && link.label)) + '"></div>' +
      '<div class="field full"><label for="lkIos">iPhone / iPad goes to</label>' +
      '<input type="text" id="lkIos" placeholder="blank = /download, the site default" value="' + esc(v(link && link.ios)) + '"></div>' +
      '<div class="field full"><label for="lkAndroid">Android goes to</label>' +
      '<input type="text" id="lkAndroid" placeholder="blank = /download, the site default" value="' + esc(v(link && link.android)) + '"></div>' +
      '<div class="field full"><label for="lkWeb">Desktop / anything else goes to</label>' +
      '<input type="text" id="lkWeb" placeholder="blank = autonomic.care" value="' + esc(v(link && link.web)) + '"></div>' +
      '<div class="field full"><label for="lkNote">Notes</label>' +
      '<textarea id="lkNote" rows="2" maxlength="2000">' + esc(v(link && link.note)) + '</textarea></div>' +
      '<div class="event-form-actions">' +
      '<button class="btn primary" id="lkSave">' + (link ? 'Save & publish' : 'Publish link') + '</button>' +
      '<button class="btn" id="lkFill">Fill in tagged store URLs</button>' +
      '<button class="btn" id="lkCancel">Cancel</button>' +
      (link ? '<span class="spacer"></span><button class="btn danger" id="lkDelete">Delete</button>' : '') +
      '</div>' +
      '<p class="hint full" id="lkPreview"></p>' +
      '</div>';

    var slugEl = document.getElementById('lkSlug');
    var preview = document.getElementById('lkPreview');
    function drawPreview() {
      var s = slugEl.value.trim().toLowerCase();
      preview.innerHTML = s
        ? 'Publishes at <b>' + esc(linkUrl(s)) + '</b>'
        : 'Enter a path to see the link.';
    }
    /* Typing a name fills the path in, until the path is typed in by hand.
       The path is the thing that has to be right — it is the printed URL — so
       it is offered rather than derived: once touched it is never rewritten
       under the reader, and an existing link's path is never touched at all. */
    var slugTouched = !!link;
    slugEl.addEventListener('input', function () { slugTouched = true; drawPreview(); });
    document.getElementById('lkLabel').addEventListener('input', function () {
      if (slugTouched) return;
      slugEl.value = slugify(this.value);
      drawPreview();
    });
    drawPreview();

    /* Builds the store URLs the site would build for a campaign of this name,
       so the ordinary case is a name and one press rather than two URLs
       assembled by hand in App Store Connect's own format. Fills only what is
       empty — it must never quietly overwrite a URL that was pasted in. */
    document.getElementById('lkFill').addEventListener('click', function () {
      var name = document.getElementById('lkLabel').value.trim() || slugEl.value.trim();
      var tag = slugify(slugEl.value.trim() || name);
      if (!name || !tag) { toast('Give the campaign a name or a path first.'); return; }
      var pairs = [['lkIos', suggestedIosUrl(name)], ['lkAndroid', suggestedAndroidUrl(tag)],
        ['lkWeb', suggestedWebUrl(tag)]];
      var filled = 0;
      pairs.forEach(function (pair) {
        var el = document.getElementById(pair[0]);
        if (el.value.trim()) return;
        el.value = pair[1];
        filled += 1;
      });
      toast(filled ? 'Filled in ' + filled + ' tagged URL' + (filled === 1 ? '' : 's') + '.'
        : 'Every destination is already set — clear one to refill it.');
    });

    document.getElementById('lkCancel').addEventListener('click', closeLinkForm);

    if (link) {
      document.getElementById('lkDelete').addEventListener('click', function () {
        if (!confirm('Delete ' + linkUrl(link.slug) + '?\n\nThe page comes down. Anyone who follows the link after that gets an error, so only do this if it is not printed anywhere.')) return;
        removeLink(link.slug);
        closeLinkForm();
        renderAll();
        toast('Link deleted. The page is coming down.');
      });
    }

    document.getElementById('lkSave').addEventListener('click', function () {
      var next = slugEl.value.trim().toLowerCase();
      if (!LINK_SLUG.test(next)) {
        toast('The path can hold lowercase letters, numbers and hyphens, and cannot start with one.');
        return;
      }
      if (LINK_RESERVED.indexOf(next) >= 0) { toast('"' + next + '" is reserved. Pick another path.'); return; }
      var clash = linkBySlug(next);
      if (clash && (!link || clash.slug !== link.slug)) { toast('/download/' + next + ' is already taken.'); return; }

      var urls = {};
      var bad = false;
      [['ios', 'lkIos'], ['android', 'lkAndroid'], ['web', 'lkWeb']].forEach(function (pair) {
        var raw = document.getElementById(pair[1]).value.trim();
        if (!validLinkUrl(raw)) { bad = true; return; }
        if (raw) urls[pair[0]] = raw;
      });
      if (bad) { toast('Destinations must be full http:// or https:// URLs.'); return; }

      /* Editing the path is a delete and a create, because the slug IS the
         URL: the old page has to come down or a retired campaign keeps
         redirecting. Said out loud rather than done quietly — the old link may
         be printed under a QR code. */
      if (link && link.slug !== next) {
        if (!confirm('Change the path from /download/' + link.slug + ' to /download/' + next + '?\n\nThe old link stops working immediately. If it is already printed anywhere, add a second link instead.')) return;
        removeLink(link.slug);
      }

      putLink({
        slug: next,
        label: document.getElementById('lkLabel').value.trim() || undefined,
        ios: urls.ios,
        android: urls.android,
        web: urls.web,
        note: document.getElementById('lkNote').value.trim() || undefined,
        created: (link && link.created) || today()
      });
      closeLinkForm();
      renderAll();
      toast(link ? 'Saved. The page is being republished.' : 'Published at /download/' + next + '.');
    });

    slugEl.focus();
  }

  function closeLinkForm() {
    var host = document.getElementById('lkForm');
    if (!host) return;
    host.classList.add('hidden');
    host.innerHTML = '';
  }

  /* The repair button. The stored campaigns are the record and the pages are a
     rendering of them, so rewriting every page is always safe — which is what
     makes it the answer to a page that has gone missing. */
  function republishLinks() {
    var status = document.getElementById('lkRepublishStatus');
    if (!linkList().length) { if (status) status.textContent = 'No links to publish.'; return; }
    if (status) status.textContent = 'Publishing…';
    /* Flush first: a link saved seconds ago is still in the debounce window,
       and republishing what the server has not been told about yet would
       report a page it never wrote. */
    var wait = window.Sync ? window.Sync.flush() : Promise.resolve();
    wait.then(function () {
      return window.Api.call('LINKS_REPUBLISH');
    }).then(function (res) {
      if (!status) return;
      status.textContent = res && res.configured === false
        ? 'The server has no site bucket configured, so nothing was published.'
        : 'Republished ' + (res && res.published) + ' page' + ((res && res.published) === 1 ? '' : 's') + '.';
    }).catch(function (err) {
      if (status) status.textContent = 'Could not republish: ' + (err && err.message ? err.message : 'request failed');
    });
  }

  /**
   * Back to the top, and make it stick.
   *
   * `renderAll()` has just replaced the document, so the page is a different
   * height a millisecond after the scroll is asked for — and a smooth scroll
   * started against the OLD height is clamped against the new one and lands
   * somewhere down the page, which is how changing tab from halfway down a
   * long view could leave you halfway down a short one. The second call, one
   * frame later, runs against the height that is actually there.
   *
   * Animated unless the reader has asked for less motion, where a jump is the
   * whole point.
   */
  function scrollToTop() {
    var reduce = false;
    try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* older browser */ }
    var opts = { top: 0, left: 0, behavior: reduce ? 'auto' : 'smooth' };
    var go = function () {
      try { window.scrollTo(opts); } catch (e) { window.scrollTo(0, 0); }
    };
    go();
    window.requestAnimationFrame(go);
  }

  function setView(v) {
    if (v === 'data' && state.view !== 'data') state.lastView = state.view;
    state.view = v; saveUI();
    renderAll();
    scrollToTop();
  }

  /* ---------------------------------------------------------------- I/O */

  function toCSV() {
    var cols = ['date', 'platform', 'downloads', 'impressions', 'pageViews', 'updates', 'notes'];
    var lines = [cols.join(',')];
    db.entries.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (e) {
      lines.push(cols.map(function (c) {
        var v = e[c];
        if (v === null || v === undefined) v = '';
        v = String(v);
        return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      }).join(','));
    });
    return lines.join('\n');
  }

  function parseCSV(text) {
    var rows = [], row = [], cell = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (ch !== '\r') cell += ch;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(function (r) { return r.some(function (c) { return c.trim() !== ''; }); });
  }

  function importCSV(text) {
    var rows = parseCSV(text);
    if (!rows.length) return 0;
    var head = rows[0].map(function (h) { return h.trim().toLowerCase().replace(/[^a-z]/g, ''); });
    var idx = function (names) {
      for (var i = 0; i < names.length; i++) {
        var j = head.indexOf(names[i]);
        if (j !== -1) return j;
      }
      return -1;
    };
    var map = {
      date: idx(['date', 'day']),
      platform: idx(['platform', 'os', 'store']),
      downloads: idx(['downloads', 'firsttimedownloads', 'installs', 'firsttime']),
      impressions: idx(['impressions']),
      pageViews: idx(['pageviews', 'productpageviews', 'views']),
      updates: idx(['updates']),
      sales: idx(['sales', 'salescount', 'purchases', 'paid']),
      revenue: idx(['revenue', 'amount', 'salesamount', 'proceeds']),
      notes: idx(['notes', 'note'])
    };
    if (map.date === -1) throw new Error('CSV needs a "date" column.');
    var count = 0, legacySales = [];
    rows.slice(1).forEach(function (r) {
      var date = normalizeDate((r[map.date] || '').trim());
      if (!date) return;
      var rawP = ((map.platform !== -1 ? r[map.platform] : '') || '').trim().toLowerCase();
      var plat = /and|goog|play/.test(rawP) ? 'android' : 'ios';
      var rec = { date: date, platform: plat, notes: map.notes !== -1 ? (r[map.notes] || '') : '' };
      ['downloads', 'impressions', 'pageViews', 'updates'].forEach(function (f) {
        rec[f] = map[f] !== -1 ? cleanNum(r[map[f]]) : 0;
      });
      upsertQuiet(rec); count++;
      /* A store export still carries sales columns, and dropping them on the
         floor because the dashboard's own shape moved would lose real money
         without saying so. They land in the ledger as unclassified purchases —
         the same thing the migration made of the old daily columns — so they
         count everywhere except MRR, and the Sales view says how many there
         are and how to classify them. */
      var n = Math.round(map.sales !== -1 ? cleanNum(r[map.sales]) : 0);
      var amount = map.revenue !== -1 ? cleanNum(r[map.revenue]) : 0;
      if (n || amount) {
        var qty = Math.max(1, n || 1);
        legacySales.push({
          id: 'sale-csv-' + date + '-' + plat, date: date, platform: plat,
          plan: 'unknown', price: amount / qty, qty: qty,
          note: 'Imported from a CSV sales column'
        });
      }
    });
    /* Keyed by day and store so re-importing the same export corrects those
       days rather than adding a second copy of every sale on them. */
    var have = {};
    salesList().forEach(function (x, i) { have[x.id] = i; });
    legacySales.forEach(function (row) {
      if (have[row.id] !== undefined) salesList()[have[row.id]] = row;
      else salesList().push(row);
    });
    if (legacySales.length) sortSales();
    finishBulk();
    return count;
  }

  var bulkDirty = false;
  function upsertQuiet(rec) {
    var e = findEntry(rec.date, rec.platform);
    if (e) Object.assign(e, rec); else db.entries.push(rec);
    bulkDirty = true;
  }
  function finishBulk() {
    if (!bulkDirty) return;
    db.entries.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : a.platform < b.platform ? -1 : 1; });
    save(); invalidate(); bulkDirty = false;
  }

  function cleanNum(v) {
    if (v === null || v === undefined) return 0;
    var s = String(v).replace(/[^0-9.\-]/g, '');
    var n = parseFloat(s);
    return isNaN(n) ? 0 : n;
  }
  function normalizeDate(s) {
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    var m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); // US m/d/y
    if (m) return m[3] + '-' + pad(+m[1]) + '-' + pad(+m[2]);
    var d = new Date(s);
    return isNaN(d) ? null : toISO(d);
  }

  function download(name, text, type) {
    var blob = new Blob([text], { type: type || 'text/plain' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  /**
   * Demo data, in the shape the dashboard actually reads.
   *
   * Store days carry only what a store report carries. The money is a LEDGER,
   * one row per purchase, because that is the only place `base()` looks for it:
   * writing `sales` / `revenue` back onto the days — which this used to do —
   * produced a demo whose Overview, Costs, forecast and Sales view all read
   * zero, and did it silently, since the columns still parse and still sync.
   *
   * The rows are the fixture the Sales view exists for: a plan mix rather than
   * one price, install dates so days-to-purchase has something to draw, a few
   * cancellations so MRR is not a straight line, and the odd refund.
   */
  function loadDemo() {
    if ((db.entries.length || salesList().length || churnList().length) &&
        !confirm('Replace the current data — store days, purchases and churn — with demo data?')) return;
    db.entries = [];
    db.sales = [];
    db.churn = [];
    var days = 120;
    var start = addDays(reportDay(), -(days - 1));
    var seed = 7;
    function rnd() { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; }
    var saleNo = 0;
    for (var i = 0; i < days; i++) {
      var d = addDays(start, i);
      var dow = parseISO(d).getDay();
      var wk = (dow === 0 || dow === 6) ? 1.25 : 1;
      var growth = 1 + i / 90;
      ['ios', 'android'].forEach(function (p) {
        var scale = p === 'ios' ? 1 : 0.62;
        var impressions = Math.round((900 + rnd() * 500) * growth * wk * scale);
        var pageViews = Math.round(impressions * (0.16 + rnd() * 0.06));
        var downloads = Math.round(pageViews * (0.26 + rnd() * 0.1));
        db.entries.push({
          date: d, platform: p,
          downloads: downloads, impressions: impressions, pageViews: pageViews,
          updates: Math.round(downloads * (2 + rnd() * 3)),
          notes: ''
        });
        var buys = Math.round(downloads * (p === 'ios' ? 0.05 : 0.032) * (0.5 + rnd()));
        for (var s = 0; s < buys; s++) {
          var roll = rnd();
          var plan = roll < 0.62 ? 'monthly' : roll < 0.94 ? 'annual' : 'lifetime';
          var price = plan === 'monthly' ? (p === 'ios' ? 4.99 : 3.99)
            : plan === 'annual' ? (p === 'ios' ? 39.99 : 34.99)
              : 79.99;
          /* Most buyers decide inside the trial; a long tail comes back weeks
             later, which is the shape the days-to-purchase chart is for. A
             cohort earlier than the fixture's first day is left off rather than
             clamped onto day one, exactly like a buyer you cannot match. */
          var lag = Math.round(Math.pow(rnd(), 2) * 45);
          var cohort = addDays(d, -lag);
          var row = {
            id: 'sale-demo-' + (++saleNo),
            date: d, platform: p, plan: plan, price: price, qty: 1
          };
          if (cohort >= start) row.cohort = cohort;
          /* Churn is a date on the row, never something derived: the stores
             tell this dashboard nothing about it. */
          if (plan === 'monthly' && rnd() < 0.18) {
            var lived = 30 + Math.round(rnd() * 120);
            if (addDays(d, lived) <= reportDay()) row.cancelled = addDays(d, lived);
          }
          if (rnd() < 0.015) row.refunded = true;
          salesList().push(row);
        }
      });
    }
    /* A month-end churn figure of the kind a store report gives you: a total
       and a count, with no way back to which subscriptions ended. The demo
       carries a few so the Churn card has the case it exists for — the one the
       `cancelled` column above cannot express. */
    for (var mi = 1; mi <= 3; mi++) {
      var when = addDays(reportDay(), -(mi * 30));
      if (when < start) break;
      var lostSubs = 2 + Math.round(rnd() * 3);
      churnList().push({
        id: 'churn-demo-' + mi,
        date: when,
        mrr: +(lostSubs * (3.99 + rnd() * 1.5)).toFixed(2),
        units: lostSubs,
        plan: 'monthly',
        platform: mi === 2 ? 'android' : undefined,
        note: 'Store report, month end'
      });
    }
    db.entries.sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    sortSales();
    sortChurn();
    /* Nothing here is in the old shape, so there is nothing to migrate — and
       leaving the flag off would run the migration over the demo on the next
       render just to discover that. */
    db.settings.salesMigrated = true;
    save(); invalidate();
    toast('Loaded 120 days of demo data — ' + saleNo + ' purchases across both stores.');
    refreshBulk();
    renderSaleEntry();
    renderAll();
  }

  /* -------------------------------------------------------------- toast */

  /* A toast grows UPWARD, and it is allowed to grow until it reaches the
     header.

     It used to have a width cap and nothing else, so a long message — a paste
     that rejected nine rows, a storage failure naming what it could not write —
     wrapped past the top of the viewport and had its first lines clipped off
     the screen, which is to say the toast showed the END of a sentence whose
     beginning said what had happened. The ceiling is the sticky header's own
     bottom edge measured at the moment the toast opens (it moves with the safe
     area and with the tab row wrapping on a phone, so it is read rather than
     assumed), and a message too long even for that scrolls inside the toast
     instead of being cut. Scrolling needs the pointer back, so a toast that
     overflows takes its own events; a short one stays transparent to them, or
     it would eat a click on the card underneath for two and a half seconds. */
  var TOAST_BOTTOM = 22;   // matches .toast's bottom in styles.css
  var TOAST_GAP = 12;      // clear air under the header

  var toastTimer;
  function toast(msg) {
    var t = document.getElementById('toast');
    t.textContent = msg;
    var head = document.querySelector('.app-head');
    var top = head ? head.getBoundingClientRect().bottom : 0;
    var room = Math.max(80, window.innerHeight - Math.max(0, top) - TOAST_BOTTOM - TOAST_GAP);
    t.style.maxHeight = Math.round(room) + 'px';
    t.classList.add('on');
    /* Measured after the height cap is in force, so this asks the question the
       reader will actually meet. */
    t.style.pointerEvents = t.scrollHeight > t.clientHeight + 1 ? 'auto' : 'none';
    t.scrollTop = 0;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      t.classList.remove('on');
      t.style.pointerEvents = 'none';
    }, 2600);
  }

  /* ------------------------------------------------------ notifications

     The settings card under Edit data. `pwa.js` owns the capability and the
     honesty about what it can do; this is only the two buttons and the line of
     status under them, which is written to say what to do next in every state
     rather than to report an enum. */

  var NOTE_COPY = {
    granted: 'On. A download or a sale raises a notification while the dashboard is open and you are looking at something else.',
    denied: 'Blocked by the browser. Turn notifications back on for autonomic.care in your browser or system settings — the page cannot ask twice.',
    'default': 'Not asked yet.',
    'needs-install': 'Add the dashboard to your home screen first (Safari → Share → Add to Home Screen), then open it from there and come back here. iOS only allows an installed app to ask.',
    unsupported: 'This browser has no notification support.'
  };

  function syncNotifyUI() {
    var host = document.getElementById('ntStatus');
    if (!host || !window.Pwa) return;
    var st = window.Pwa.state();
    host.textContent = NOTE_COPY[st] || NOTE_COPY.unsupported;
    var enable = document.getElementById('ntEnable');
    var test = document.getElementById('ntTest');
    if (enable) {
      enable.disabled = st === 'granted' || st === 'denied' || st === 'unsupported';
      /* The LABEL carries the state, as it does on the background button below.
         Disabling alone left a button reading "Enable notifications" sitting
         under a line reading "On." — which reads as a button that has stopped
         working rather than as one whose job is done. */
      enable.textContent = st === 'granted' ? 'Notifications are on' : 'Enable notifications';
    }
    /* A test button that only works in a window you are not looking at would
       be untestable, so the test passes `force` — it is the one notification
       allowed to appear over the page that asked for it. */
    if (test) test.classList.toggle('hidden', st !== 'granted');
  }

  /* ------------------------------------------------- background alerts
   *
   * The half that reaches a closed phone. Three states worth telling apart,
   * and the copy names the next action in each rather than reporting an enum:
   *
   *   the server has no keys        nothing can subscribe; say so plainly, and
   *                                 do not offer a button that cannot work
   *   this browser cannot           a desktop tab, or iOS Safari not installed
   *   subscribed / not subscribed   the only two that are about a choice
   *
   * A CONFIGURED `bgKey` is fetched once and cached for the session. It is the
   * VAPID PUBLIC key — the thing `pushManager.subscribe` signs against, meant
   * to be handed to the browser — and asking for it again on every render would
   * be a round trip per settings open for a value that changes when the keypair
   * is rotated and never otherwise.
   *
   * An UNCONFIGURED answer is not cached, for the same reason the lambda
   * re-reads the parameter while it is dark: "there are no keys" is the one
   * answer that goes stale the moment somebody acts on the line below it. A
   * session that cached it would keep telling its reader to set the parameter
   * they had just set, and the only way out would be a reload — which is how a
   * card that is merely behind gets read as a parameter that did not take.
   */
  var bgKey = null;          // { configured, publicKey } — the last answer
  var bgSubscribed = false;  // does THIS browser hold a subscription

  function bgLoadKey() {
    if (bgKey && bgKey.configured) return Promise.resolve(bgKey);
    return window.Api.call('PUSH_KEY').then(function (r) {
      bgKey = { configured: !!r.configured, publicKey: r.publicKey || '' };
      return bgKey;
    }).catch(function () {
      /* A failed lookup is not the same as "not configured", and must not be
         reported as it — the difference is whether Austin has a key to set. */
      return null;
    });
  }

  function bgSay(msg) {
    var host = document.getElementById('bgStatus');
    if (host) host.textContent = msg;
  }

  function bgSyncUI() {
    var enable = document.getElementById('bgEnable');
    var test = document.getElementById('bgTest');
    var off = document.getElementById('bgOff');
    if (!enable || !window.Pwa) return;

    var canPush = window.Pwa.pushSupported();
    var st = window.Pwa.state();

    /* Order matters: the most actionable blocker wins the line. Telling
       somebody on an iPhone that their browser "has no push support" when the
       real answer is "add it to your home screen" is the difference between a
       fixable state and a dead end. */
    if (st === 'needs-install') {
      enable.disabled = true;
      test.classList.add('hidden');
      off.classList.add('hidden');
      bgSay('Add the dashboard to your home screen first (Safari → Share → Add to Home Screen), then open it from there. iOS only delivers push to an installed app.');
      return;
    }
    if (!canPush) {
      enable.disabled = true;
      test.classList.add('hidden');
      off.classList.add('hidden');
      bgSay('This browser has no push support.');
      return;
    }
    if (bgKey && !bgKey.configured) {
      enable.disabled = true;
      test.classList.add('hidden');
      off.classList.add('hidden');
      bgSay('The server has no push keys set, so nothing can subscribe yet. See sls/README.md — one SSM parameter, no redeploy. Come back to Edit data a minute after setting it.');
      return;
    }
    if (st === 'denied') {
      enable.disabled = true;
      test.classList.add('hidden');
      off.classList.add('hidden');
      bgSay('Notifications are blocked for autonomic.care. Turn them back on in Settings → Notifications and reopen this page — the page cannot ask twice.');
      return;
    }

    enable.disabled = bgSubscribed;
    enable.textContent = bgSubscribed ? 'Background alerts are on' : 'Turn on background alerts';
    test.classList.toggle('hidden', !bgSubscribed);
    off.classList.toggle('hidden', !bgSubscribed);
    bgSay(bgSubscribed
      ? 'On for this device. The counter is checked hourly and one notification is sent per hour that brought a sale or a new install.'
      : 'Off for this device. Nothing is sent until you turn it on here, on each device you want woken.');
  }

  function bgRefresh() {
    if (!window.Pwa || !window.Pwa.pushSupported()) { bgSyncUI(); return; }
    /* The BROWSER is the source of truth for whether this device is
       subscribed, never our own remembered flag: a subscription is revoked by
       deleting the PWA or withdrawing the permission, neither of which tells
       the page anything. */
    window.Pwa.currentSubscription().then(function (sub) {
      bgSubscribed = !!sub;
      return bgLoadKey();
    }).then(bgSyncUI).catch(bgSyncUI);
  }

  function wireBackgroundAlerts() {
    var enable = document.getElementById('bgEnable');
    var test = document.getElementById('bgTest');
    var off = document.getElementById('bgOff');
    if (!enable || !window.Pwa) return;

    enable.addEventListener('click', function () {
      enable.disabled = true;
      bgSay('Asking…');
      bgLoadKey().then(function (key) {
        if (!key || !key.configured) { bgSyncUI(); return null; }
        return window.Pwa.subscribePush(key.publicKey).then(function (res) {
          if (!res.ok) {
            bgSubscribed = false;
            bgSyncUI();
            if (res.reason === 'dismissed') bgSay('The permission prompt was dismissed — press the button again to retry.');
            else if (res.reason === 'failed') bgSay('Could not subscribe: ' + (res.message || 'the browser refused.'));
            return null;
          }
          /* The row is written server-side BEFORE the UI claims success. A
             browser holding a subscription the server never stored is the one
             state that looks on and is silent forever. */
          return window.Api.call('PUSH_SUBSCRIBE', {
            subscription: res.subscription,
            ua: window.navigator.userAgent
          }).then(function (r) {
            if (!r.ok) throw new Error(r.error || 'The server refused the subscription.');
            bgSubscribed = true;
            bgSyncUI();
            toast('Background alerts on for this device.');
          });
        });
      }).catch(function (e) {
        bgSubscribed = false;
        bgSyncUI();
        bgSay('Could not turn these on: ' + ((e && e.message) || 'unknown error') + '.');
      });
    });

    off.addEventListener('click', function () {
      bgSay('Turning off…');
      window.Pwa.unsubscribePush().then(function (res) {
        /* Tell the server even when the browser's own unsubscribe failed: the
           endpoint is what it keys on, and a row left behind is an hourly send
           to a device that has stopped listening. */
        if (!res.endpoint) return null;
        return window.Api.call('PUSH_UNSUBSCRIBE', { endpoint: res.endpoint });
      }).then(function () {
        bgSubscribed = false;
        bgSyncUI();
        toast('Background alerts off for this device.');
      }).catch(function () {
        bgRefresh();
        bgSay('Could not fully turn these off — try again, or remove the permission in your browser settings.');
      });
    });

    test.addEventListener('click', function () {
      bgSay('Sending…');
      /* Through the SERVER, not through `Pwa.notify`. A local notification
         proves the permission and nothing else; the failure this button exists
         to catch is a keypair that does not match the stored subscription, and
         only a real encrypted send from the sender can surface that.
         THIS DEVICE'S endpoint goes with it, so the answer is about the device
         holding the button. Without it the server tested every device on the
         account and reported success if any one of them took the push — so a
         laptop that received it answered for a phone that did not, under a
         line telling the reader to lock their screen. */
      window.Pwa.currentSubscription().then(function (sub) {
        return window.Api.call('PUSH_TEST', { endpoint: (sub && sub.endpoint) || '' });
      }).then(function (r) {
        if (!r.ok) { bgSay('Not sent: ' + (r.error || 'the push service rejected it.')); return; }
        /* A push service that ACCEPTED it and a device that then shows nothing
           is the one outcome this card must not paper over: Apple returns the
           same 201 for a payload it cannot decrypt as for one it can, so
           "accepted" is the honest word and the next move belongs to the
           reader. */
        bgSay('Accepted by the push service for this device — it should arrive within a few seconds; ' +
          'lock the screen to see it as a banner. If nothing arrives, this device’s subscription is stale: ' +
          'turn these off and on again here.');
      }).catch(function (e) {
        bgSay('Not sent: ' + ((e && e.message) || 'the request failed.'));
      });
    });

    bgRefresh();
  }

  function wireNotifications() {
    var enable = document.getElementById('ntEnable');
    var test = document.getElementById('ntTest');
    if (!enable || !window.Pwa) return;

    enable.addEventListener('click', function () {
      window.Pwa.enable().then(function (p) {
        syncNotifyUI();
        if (p === 'granted') toast('Notifications on.');
        else if (p === 'denied') toast('The browser said no — turn them on in its settings.');
        else toast('Notifications were not enabled.');
      });
    });

    if (test) {
      test.addEventListener('click', function () {
        window.Pwa.notify({
          title: 'Autonomic', body: 'Notifications are working.', tag: 'autonomic-test', force: true
        }).then(function (ok) {
          if (!ok) toast('Could not show a notification — check the browser permission.');
        });
      });
    }

    syncNotifyUI();
    wireBackgroundAlerts();
  }

  /* -------------------------------------------------------------- wiring */

  /* segmented controls live inside re-rendered cards, so clicks are delegated */
  var SEGMENTS = {
    fPlatform: 'platform', fGrain: 'grain', ovMode: 'ovMode',
    cohGrain: 'cohGrain', dowMetric: 'dowMetric'
  };

  function syncSegments() {
    Object.keys(SEGMENTS).forEach(function (id) {
      var host = document.getElementById(id);
      if (!host) return;
      Array.prototype.forEach.call(host.children, function (c) {
        c.setAttribute('aria-pressed', c.dataset.v === state[SEGMENTS[id]] ? 'true' : 'false');
      });
    });
  }

  function wireSegments() {
    document.body.addEventListener('click', function (ev) {
      var b = ev.target.closest('.segmented button');
      if (!b) return;
      var host = b.parentElement;
      var key = SEGMENTS[host.id];
      if (!key) return;
      state[key] = b.dataset.v;
      saveUI();
      renderAll();
    });
  }

  function init() {
    /* The counter's last answer, so App usage and Timeline open on numbers
       rather than on "Reading the counter…". It is refetched immediately below
       whatever this finds. */
    loadPingCache();
    loadStoreCache();
    bootPending = false;

    /* The one-shot move of sales out of the daily columns and into the ledger.
       It runs HERE because boot.js calls `Sync.adopt` before `Dashboard.start`,
       so by now the server's own shape is the sync baseline and the rewrite
       below reads as a real change that gets pushed. Run any earlier — inside
       hydrate, say — and the adopt would swallow it and the migration would
       repeat, invisibly, on every device forever. The same is true of the move
       from campaigns to ad spots. */
    migrateSales();
    migrateAdSpots();

    var gvRefresh = document.getElementById('gvRefresh');
    if (gvRefresh) gvRefresh.addEventListener('click', function () { giveawayLoad(true); });
    var gvShowDev = document.getElementById('gvShowDev');
    if (gvShowDev) gvShowDev.addEventListener('change', renderGiveaway);
    var gvExport = document.getElementById('gvExport');
    if (gvExport) gvExport.addEventListener('click', function () {
      download('giveaway-' + today() + '.csv', giveawayCsv(), 'text/csv');
    });

    var cdCreate = document.getElementById('cdCreate');
    if (cdCreate) cdCreate.addEventListener('click', codeCreate);
    var cdRefresh = document.getElementById('cdRefresh');
    if (cdRefresh) cdRefresh.addEventListener('click', function () { codesLoad(true); });
    var cdKind = document.getElementById('cdKind');
    if (cdKind) cdKind.addEventListener('change', function () {
      // A price code is worth no days, so the length controls do nothing.
      var promo = cdKind.value !== 'days';
      document.getElementById('cdDays').disabled = promo;
      document.querySelectorAll('#cdPresets button').forEach(function (b) { b.disabled = promo; });
      document.querySelectorAll('.cd-discount').forEach(function (f) { f.hidden = cdKind.value !== 'discount'; });
    });
    var cdPresets = document.getElementById('cdPresets');
    if (cdPresets) cdPresets.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-days]');
      if (b) document.getElementById('cdDays').value = b.dataset.days;
    });
    var cdTable = document.getElementById('cdTable');
    if (cdTable) cdTable.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-copy-code]');
      if (!b) return;
      copyText(b.dataset.copyCode)
        .then(function () { toast('Copied ' + b.dataset.copyCode + '.'); })
        .catch(function () { toast('Could not reach the clipboard — check the browser permission.'); });
    });

    document.querySelector('.tabs').addEventListener('click', function (ev) {
      var t = ev.target.closest('.tab');
      if (t) setView(t.dataset.view);
    });

    /* The day cursor. Arrows step; the chip jumps back to the newest day, which
       stepping forward would also reach and which is exactly why one tap has
       to exist. The arrow KEYS work too, but only while App usage is the view
       and only when the press is not going into a field — a dashboard that
       swallows Left and Right inside a date input is worse than one with no
       shortcut at all. */
    var dayBack = document.getElementById('dayBack');
    if (dayBack) dayBack.addEventListener('click', function () { stepDay(-1); });
    var dayFwd = document.getElementById('dayFwd');
    if (dayFwd) dayFwd.addEventListener('click', function () { stepDay(1); });
    var dayToday = document.getElementById('dayToday');
    if (dayToday) dayToday.addEventListener('click', function () {
      state.pingDay = ''; saveUI(); renderPing();
    });
    window.addEventListener('keydown', function (ev) {
      if (state.view !== 'ping') return;
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      var t = ev.target;
      var tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || (t && t.isContentEditable)) return;
      ev.preventDefault();
      stepDay(ev.key === 'ArrowLeft' ? -1 : 1);
    });

    var rangeSel = document.getElementById('fRange');
    rangeSel.value = state.range;
    rangeSel.addEventListener('change', function () {
      state.range = rangeSel.value;
      document.getElementById('customRange').classList.toggle('hidden', state.range !== 'custom');
      if (state.range === 'custom') {
        var b = base();
        if (!state.from) state.from = document.getElementById('fFrom').value || addDays(b.end, -29);
        if (!state.to) state.to = document.getElementById('fTo').value || b.end;
        document.getElementById('fFrom').value = state.from;
        document.getElementById('fTo').value = state.to;
      }
      saveUI(); renderAll();
    });
    document.getElementById('customRange').classList.toggle('hidden', state.range !== 'custom');
    if (state.from) document.getElementById('fFrom').value = state.from;
    if (state.to) document.getElementById('fTo').value = state.to;
    ['fFrom', 'fTo'].forEach(function (id) {
      document.getElementById(id).addEventListener('change', function () {
        state[id === 'fFrom' ? 'from' : 'to'] = this.value;
        saveUI(); renderAll();
      });
    });

    wireSegments();

    document.getElementById('goData').addEventListener('click', function () { setView('data'); });
    document.getElementById('goDemo').addEventListener('click', loadDemo);

    document.getElementById('fStoreCut').addEventListener('change', function () {
      var v = Number(this.value);
      if (!isFinite(v) || v < 0 || v > 100) { this.value = storeCut(); toast('Commission has to be between 0 and 100%.'); return; }
      db.settings.storeCutPct = v;
      save(); renderAll();
      toast('Store commission set to ' + v + '% — every profit figure now nets revenue down by it.');
    });
    document.getElementById('fCurrency').addEventListener('change', function () {
      var v = this.value.trim().slice(0, 4) || '$';
      db.settings.currency = v;
      this.value = v;
      save(); renderAll();
    });

    var trialInput = document.getElementById('fTrial');
    if (trialInput) trialInput.addEventListener('change', function () {
      db.settings.trialDays = Math.max(1, Math.round(+this.value || 1));
      save(); renderAll();
      toast('Trial ' + trialDays() + ' days — cohorts leave on day ' + trialExit() + '.');
    });

    /* table-view toggles (delegated — cards are re-rendered) */
    document.body.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-table-toggle]');
      if (!b) return;
      var id = b.dataset.tableToggle;
      var t = document.getElementById(id + '-table');
      if (!t) return;
      var showing = t.classList.toggle('hidden');
      b.textContent = showing ? 'Table' : 'Hide table';
      if (!showing && chartCfgs[id]) t.innerHTML = Chart.tableHTML(chartCfgs[id]);
    });

    document.getElementById('cohExport').addEventListener('click', function () {
      var r = activeRange();
      var main = isCompare() ? 'all' : platKeys()[0];
      var rows = buildBuckets(main, r.from, r.to, state.cohGrain).filter(function (x) { return x.downloads > 0; });
      var out = ['cohort,age_days,status,installs'];
      rows.forEach(function (x) {
        var age = diffDays(x.start, asOf());
        var st = age >= trialExit() ? 'past_trial' : 'in_trial';
        out.push([bucketLabel(x.key, state.cohGrain).full, age, st, x.downloads].join(','));
      });
      download('autonomic-cohorts.csv', out.join('\n'), 'text/csv');
    });

    wirePingView();
    wireCosts();
    wireLinks();
    wireAccordions();

    /* "Check now" on the store-versions card. It forces a real round trip to
       Apple and Google past the Lambda's cache, which is what you want from a
       button pressed right after hitting Release. */
    var storeBtn = document.getElementById('tlStoreRefresh');
    if (storeBtn) {
      storeBtn.addEventListener('click', function () {
        storeBtn.disabled = true;
        storeLoad(true).then(function () {
          storeBtn.disabled = false;
          if (stores.status === 'error') toast(stores.error);
        });
      });
    }

    /* Wrapped rather than passed straight in: the listener would hand the click
       event to `refreshView` as its options object. */
    document.getElementById('btnRefresh').addEventListener('click', function () { refreshView(); });
    if (window.Alerts) window.Alerts.init();
    initAutoRefresh();
    wireNotifications();

    /* A new worker means the document on disk is no longer the one running.
       Say so and let the reader choose the moment: an automatic reload here
       would throw away every open card, the scroll position and any half-typed
       row in the entry forms. */
    if (window.Pwa) {
      window.Pwa.onUpdate(function () { toast('A new version of the dashboard is ready — reload when you like.'); });
    }

    /* The counter, on whatever view we came up on. It is what the live alerts
       diff against, so it is fetched at boot everywhere rather than on arrival
       at App usage — otherwise the first thing a session hears about a sale is
       nothing at all. */
    pingLoadSpun();

    /* --- data entry --- */
    wireBulk();
    wireSales();
    wireExport();
    wireForecast();
    document.getElementById('eDate').value = asOf();

    document.getElementById('eSave').addEventListener('click', function () {
      var date = document.getElementById('eDate').value;
      if (!date) { toast('Pick a date first.'); return; }
      var rec = {
        date: date,
        platform: document.getElementById('ePlatform').value,
        downloads: cleanNum(document.getElementById('eDownloads').value),
        impressions: cleanNum(document.getElementById('eImpressions').value),
        pageViews: cleanNum(document.getElementById('ePageViews').value),
        updates: cleanNum(document.getElementById('eUpdates').value),
        notes: document.getElementById('eNotes').value
      };
      upsert(rec);
      document.getElementById('eStatus').textContent =
        'Saved ' + labelFull(date) + ' · ' + PLATFORMS[rec.platform];
      toast('Saved ' + labelFull(date) + ' (' + PLATFORMS[rec.platform] + ')');
      renderData();
    });

    document.getElementById('eClear').addEventListener('click', function () {
      ['eDownloads', 'eImpressions', 'ePageViews', 'eUpdates', 'eNotes']
        .forEach(function (id) { document.getElementById(id).value = ''; });
      document.getElementById('eStatus').textContent = '';
    });

    /* prefill the form when the date/platform pair already exists */
    ['eDate', 'ePlatform'].forEach(function (id) {
      document.getElementById(id).addEventListener('change', function () {
        var e = findEntry(document.getElementById('eDate').value, document.getElementById('ePlatform').value);
        var st = document.getElementById('eStatus');
        if (!e) { st.textContent = 'New entry'; return; }
        document.getElementById('eDownloads').value = e.downloads ?? '';
        document.getElementById('eImpressions').value = e.impressions ?? '';
        document.getElementById('ePageViews').value = e.pageViews ?? '';
        document.getElementById('eUpdates').value = e.updates ?? '';
        document.getElementById('eNotes').value = e.notes || '';
        st.textContent = 'Editing an existing entry — saving overwrites it.';
      });
    });

    document.getElementById('btnEditData').addEventListener('click', function () {
      if (state.view === 'data') { setView(state.lastView || 'overview'); return; }
      setView('data');
      document.getElementById('eDate').value = asOf();
      document.getElementById('eDate').dispatchEvent(new Event('change'));
    });

    /* --- import / export --- */
    document.getElementById('ioExportCsv').addEventListener('click', function () {
      download('autonomic-data-' + today() + '.csv', toCSV(), 'text/csv');
    });
    document.getElementById('ioExportJson').addEventListener('click', function () {
      download('autonomic-backup-' + today() + '.json', JSON.stringify(db, null, 2), 'application/json');
    });
    document.getElementById('ioImport').addEventListener('click', function () {
      document.getElementById('ioFile').click();
    });
    document.getElementById('ioFile').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () {
        var text = String(reader.result);
        try {
          var n;
          if (/\.json$/i.test(f.name) || text.trim()[0] === '{') {
            var parsed = JSON.parse(text);
            var list = Array.isArray(parsed) ? parsed : parsed.entries;
            if (!Array.isArray(list)) throw new Error('JSON has no "entries" array.');
            list.forEach(function (e) {
              if (!e.date) return;
              e.date = normalizeDate(e.date);
              e.platform = e.platform === 'android' ? 'android' : 'ios';
              upsertQuiet(e);
            });
            if (parsed.settings) { Object.assign(db.settings, parsed.settings); migrateSettings(db.settings); }
            // A JSON backup is the whole store, so a restore has to bring the
            // ad spots, costs and purchases back too — not just the store days.
            // Merged by id, like every other collection, so restoring an old
            // backup over a newer ledger adds to it rather than truncating it.
            ['ads', 'costs', 'sales', 'churn', 'events'].forEach(function (name) {
              if (!Array.isArray(parsed[name])) return;
              var into = db[name] || (db[name] = []);
              parsed[name].forEach(function (row) {
                if (!row || !row.id) return;
                var at = -1;
                into.forEach(function (x, i) { if (x.id === row.id) at = i; });
                if (at >= 0) into[at] = row; else into.push(row);
              });
            });

            /* Campaign links merge by SLUG, not by id — they have none, the
               slug is the identity. Restored links republish themselves: the
               sync diff sees rows the server does not have and the save path
               writes their pages, the same as typing them in. */
            if (Array.isArray(parsed.links)) {
              var intoLinks = db.links || (db.links = []);
              parsed.links.forEach(function (row) {
                if (!row || !row.slug) return;
                var at = -1;
                intoLinks.forEach(function (x, i) { if (x.slug === row.slug) at = i; });
                if (at >= 0) intoLinks[at] = row; else intoLinks.push(row);
              });
            }

            /* THE ROLLBACK PATH. A backup taken before sales moved out of the
               daily columns holds entries that still carry `sales` / `revenue`
               and settings that carry no `salesMigrated` — and `base()` no
               longer reads those columns, so restoring one onto a migrated
               account would put the money back on disk and nowhere on screen.
               Clearing the flag when a restored entry still carries them makes
               the migration run again over exactly those rows, which is what
               turns the backup into a real undo rather than a file you cannot
               use. The migrated id is derived from the day and store, so a row
               already in the ledger is skipped rather than added twice — and a
               purchase you have since classified by hand keeps that
               classification instead of being reset to unclassified. */
            if (list.some(function (e) { return e && (e.sales !== undefined || e.revenue !== undefined); })) {
              db.settings.salesMigrated = false;
            }
            /* Same rollback path for the move off campaigns: a backup taken
               before it holds campaigns with no price and ADS cost rows that
               carry it, and restoring one onto a migrated account would list
               every campaign at $0.00. Re-running collapses exactly those rows,
               and a spot that already has an `amount` is left alone. */
            if ((parsed.costs || []).some(function (c) { return c && c.category === 'ADS'; }) ||
                (parsed.ads || []).some(function (a) { return a && a.amount === undefined; })) {
              db.settings.adSpotsMigrated = false;
            }
            finishBulk();
            var restored = migrateSales();
            if (restored) toast('Restored ' + restored + ' days of sales into the ledger as unclassified purchases.');
            migrateAdSpots();
            n = list.length;
          } else {
            n = importCSV(text);
          }
          document.getElementById('ioStatus').textContent = 'Imported ' + n + ' rows from ' + f.name + '.';
          refreshBulk();
          toast('Imported ' + n + ' rows.');
          renderAll();
        } catch (err) {
          document.getElementById('ioStatus').textContent = 'Import failed: ' + err.message;
          toast('Import failed: ' + err.message);
        }
      };
      reader.readAsText(f);
      this.value = '';
    });
    document.getElementById('ioDemo').addEventListener('click', loadDemo);
    document.getElementById('ioReset').addEventListener('click', function () {
      if (!confirm('Delete every store entry, every purchase and the churn ledger on your account? Costs, ad spots and events are kept. This cannot be undone — export a backup first if you want one.')) return;
      db.entries = [];
      /* Sales left behind by a wipe would come back as revenue with no
         downloads under it, which reads as a bug rather than as a choice. The
         churn ledger goes with them for the same reason and a stronger one: it
         is a claim ABOUT purchases, so left behind it would floor the empty
         book's MRR at zero and report churn against nothing. */
      db.sales = [];
      db.churn = [];
      save(); invalidate(); renderAll();
      refreshBulk();
      // A wipe is the one case where the server should be told outright rather
      // than handed a diff of two thousand deletes.
      if (window.Sync) window.Sync.replaceAll().catch(function () {});
      toast('All data deleted.');
    });

    /* Redraw charts on resize — but ONLY when the WIDTH moved.

       Every chart here is an SVG sized to its container's width, so a resize is
       worth a re-render when the page got wider or narrower and never when it
       only got shorter. On a phone that distinction is the whole thing: the
       address bar collapses as you scroll down, which fires `resize` with a
       new innerHeight, which re-rendered every chart on the page mid-scroll.
       The document's height changes under the scroll position while the
       browser is still settling it, and the reader gets thrown back up a
       quarter of the page — reliably, at the bottom of the longest views,
       which is exactly where the collapse happens. Height-only resizes are
       therefore ignored outright; nothing on this page is laid out against the
       viewport's height. */
    var rt;
    var lastWidth = window.innerWidth;
    window.addEventListener('resize', function () {
      if (window.innerWidth === lastWidth) return;
      lastWidth = window.innerWidth;
      clearTimeout(rt);
      rt = setTimeout(function () {
        if (state.view !== 'data') renderAll(); else layoutTiles();
      }, 180);
    });

    watchTileRows();
    renderAll();
  }

  /* The dashboard no longer boots itself: index.html resolves sign-in and pulls
     the server's copy first, then hands it here. Painting the localStorage
     cache before the pull would flash stale numbers on a second device. */
  /**
   * Swap in the server's copy.
   *
   * `keepUi` is set by the header's refresh: a mid-session refetch must not
   * yank the reader back to whichever view another device last looked at.
   */
  function hydrate(remote, keepUi) {
    if (!remote) return;
    if (Array.isArray(remote.entries)) db.entries = remote.entries;
    if (Array.isArray(remote.events)) db.events = remote.events;
    if (Array.isArray(remote.ads)) db.ads = remote.ads;
    if (Array.isArray(remote.costs)) db.costs = remote.costs;
    if (Array.isArray(remote.sales)) db.sales = remote.sales;
    if (Array.isArray(remote.churn)) db.churn = remote.churn;
    if (Array.isArray(remote.links)) db.links = remote.links;
    if (remote.settings) { Object.assign(db.settings, remote.settings); migrateSettings(db.settings); }
    if (remote.ui && !keepUi) Object.assign(state, remote.ui);
    if (state.platform === 'compare') state.platform = 'combined';
    // A session saved before Explore was replaced still names it. An unknown
    // view hides every section and leaves a blank page with no way back.
    if (!VIEW_TITLES[state.view]) state.view = 'overview';
    if (!VIEW_TITLES[state.lastView]) state.lastView = 'overview';
    /* NOTE: the sales migration deliberately does NOT run here.
       Every caller of hydrate() follows it with `Sync.adopt`, which makes what
       is in memory the baseline the next push diffs against — so a migration
       run inside hydrate would be adopted as though the server had sent it, and
       the rewritten entries and the new ledger rows would never leave the
       browser. It runs in init() and in refreshView(), both of which are AFTER
       the adopt. */
    try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (e) {}
    try { localStorage.setItem(KEY + '.ui', JSON.stringify(state)); } catch (e) {}
    invalidate();
  }

  /**
   * The pull landed on a page that was already painted from the cache.
   *
   * Everything here has to happen AFTER `Sync.adopt` — the migrations for the
   * reason spelled out in hydrate(), the render because it is what puts the
   * server's copy on screen over the top of the cached one.
   */
  function adopted(local) {
    reapply(local);
    migrateSales();
    migrateAdSpots();
    renderAll();
  }

  /* Unsent edits laid back over a store the pull just replaced (sync.js
     `rebase`, which also schedules their push), then written to the cache —
     hydrate() wrote the server's copy there, and a reload before the push
     landed would otherwise find the edit missing from both. */
  function reapply(local) {
    if (!window.Sync || !window.Sync.rebase(local)) return;
    sortSales();
    try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (e) { /* the push still carries it */ }
    invalidate();
  }

  /** boot.js's half of the cache-first open: no cache, so draw the shape. */
  function skeleton(on) {
    bootPending = !!on;
    showSkeleton(!!on);
    /* The filter bar scopes data there is none of yet, and unlike the views it
       is never hidden by `renderAll` on the way in. Only the BOOT skeleton
       takes it down — a view-level one (App usage waiting on the counter) leaves
       it alone, since taking a row out and putting it back is a jump. */
    var bar = document.getElementById('filterbar');
    if (bar) bar.classList.toggle('hidden', !!on);
  }

  window.Dashboard = {
    hydrate: hydrate,
    /** What sync.js diffs against. */
    store: function () { return { db: db, state: state }; },
    start: init,
    /* alerts.js says the same line in the corner card and in the toast, and
       the toast is the one that works wherever the reader is on the page. */
    toast: toast,
    hasCache: hasCache,
    skeleton: skeleton,
    adopted: adopted,
    /* boot.js hands the first pull to the refresh button's spinner, so the
       wheel on first arrival runs until the pull AND the ping counter `start`
       kicks off beside it have both landed. */
    spinWhile: spinWhile
  };
})();
