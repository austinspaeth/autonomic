/* The Failures tab must never draw a plain 0 for days the fault read never
   returned.

   Reid, Dec 4: custom range Dec 1-4 read "0 crashes, 0 distinct failures, 0 of
   214 installs failing", while the Pings tab's "Failure" route showed 54. The
   server's fault read stopped at the OLDEST 4,000 rows, so the report ended
   around Nov 20 and every day after it looked like a perfect day. And the 54
   was `/ping/err`: once per install EVER, not crashes.

   Three reports, three answers:

     A  4,000 fault rows ending T-14 (the old cap), err pings T-3..T-0, range
        T-3..T-0.  -> a warning, "not loaded" tiles, a relabelled err route.
     B  a few fault rows, newest T-2, range T-5..T-3 (ends BEFORE the newest
        fault day), under the cap.  -> real zeros, no warning.
     C  the same rows as A's newest, but the server says its read is complete
        (`faultCoverage.truncated: false`).  -> the server is believed: zeros. */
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
const cohortRow = (day, count) => ({
  day, total: count,
  cohorts: [{
    key: T(40), cohort: T(40), cohortDate: '', platform: 'I',
    slot: null, method: null, surface: null, tier: 'F', count,
  }],
  builds: [],
});
const days = (from, to) => { const out = []; for (let b = from; b >= to; b -= 1) out.push(T(b)); return out; };

const fault = (day, i, fatal) => ({
  key: `${day}#hrv.refused#${String(i).padStart(8, '0')}${fatal ? '!' : ''}`,
  day, tag: fatal ? 'native.crash' : 'hrv.refused', msg: `m${i}`, fatal: !!fatal,
  installs: 1, occurrences: 1, firstAt: `${day}T08:00:00Z`, lastAt: `${day}T09:00:00Z`,
  platforms: { I: 1 }, occPlatforms: { I: 1 }, versions: { '2.1.0': 1 }, tiers: { F: 1 },
});

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = [b64u({ alg: 'RS256' }), b64u({ email: 'austinspaeth@msn.com', exp: Math.floor(Date.now() / 1000) + 3600 }), 'sig'].join('.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(report) {
  const dom = new JSDOM(fs.readFileSync(PAGE, 'utf8'), {
    url: 'https://autonomic.care/master/', runScripts: 'dangerously', pretendToBeVisual: true,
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
      return reply({ entries: [], events: [], settings: { trialDays: 7, wallDays: 14, currency: '$' }, ui: { view: 'ping' } });
    }
    if (body.action === 'PINGS') {
      return reply({
        since: body.payload.since, sub: [], act: [], hrv: [], cap: [], pay: [],
        not: [], pot: [], see: [], osh: [], odm: [], oac: [], ...report,
      });
    }
    return reply({ ok: true });
  };
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  await new Promise((r) => window.addEventListener('load', r));
  await sleep(200);
  const $ = (id) => window.document.getElementById(id);
  $('gateEmail').value = 'austinspaeth@msn.com';
  $('gateSubmit').click();
  await sleep(150);
  [...$('gateCodeRow').querySelectorAll('input')].forEach((el, i) => {
    el.value = '1234'[i];
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await sleep(300);
  const text = (id) => (($(id) && $(id).textContent) || '').replace(/\s+/g, ' ').trim();
  const flat = (id) => text(id).replace(/\s+/g, '');
  const range = async (from, to) => {
    const set = (id, v) => { $(id).value = v; $(id).dispatchEvent(new window.Event('change', { bubbles: true })); };
    set('fRange', 'custom'); set('fFrom', from); set('fTo', to);
    await sleep(300);
  };
  const view = async (v) => {
    window.document.querySelector(`.tab[data-view="${v}"]`).click();
    await sleep(400);
  };
  return { window, $, text, flat, range, view, errors };
}

/* ------------------------------------------------ A: the cap, live case */

{
  const faults = [];
  // 4,000 rows over T-30..T-14, the newest day T-14; a crash among them.
  const span = days(30, 14);
  for (let i = 0; i < 4000; i += 1) faults.push(fault(span[i % span.length], i, i === 3999));
  faults.sort((a, b) => a.key.localeCompare(b.key));
  const newest = faults[faults.length - 1].day;
  const a = await boot({
    open: days(30, 0).map((d) => cohortRow(d, 50)),
    err: days(3, 0).map((d, i) => cohortRow(d, [19, 10, 19, 6][i])),
    faults,
  });
  await a.range(T(3), T(0));
  await a.view('faults');

  check('A: the Failures tab says fault data is not loaded after the newest fault day',
    /Fault data not loaded after/.test(a.text('fltStatus')) && /unknown, not zero/.test(a.text('fltStatus')),
    a.text('fltStatus'));
  check('A: and names the cause',
    /4,000-row read cap/.test(a.text('fltStatus')), a.text('fltStatus'));
  const [, m, dd] = newest.split('-').map(Number);
  const label = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1] + ' ' + dd;
  check('A: and the day it stops (the newest fault row)',
    a.text('fltStatus').includes('not loaded after ' + label + ':'), a.text('fltStatus'));
  console.log('    warning reads: ' + a.text('fltStatus'));
  check('A: no tile claims 0 crashes',
    !/Crashes0/.test(a.flat('fltTiles')), a.text('fltTiles'));
  check('A: the crash tile reads as not loaded',
    /Crashes–/.test(a.flat('fltTiles')) && /not loaded/.test(a.text('fltTiles')), a.text('fltTiles'));
  check('A: no "0 distinct failures"',
    !/Distinctfailures0/.test(a.flat('fltTiles')), a.text('fltTiles'));
  check('A: the empty table does not say nothing failed',
    !/No failures reported in this range/.test(a.text('fltTable')) && /not loaded/.test(a.text('fltTable')),
    a.text('fltTable'));

  await a.view('ping');
  check('A: App usage crash tiles read as not loaded too',
    /not loaded/.test(a.text('pgFaultTiles')) && !/Crashesinrange0/.test(a.flat('pgFaultTiles')),
    a.text('pgFaultTiles'));
  check('A: and its section note says why',
    /not loaded/i.test(a.text('pgFaultHeadNote')), a.text('pgFaultHeadNote'));
  check('A: the first-failure row says it is not crashes',
    /once per install, ever/.test(a.text('pgEventNote')) && /not crashes/.test(a.text('pgEventNote')),
    a.text('pgEventNote'));

  await a.view('pings');
  const raw = a.text('pgRawTable');
  check('A: the err route is relabelled for what it is',
    /First failure \(once per install, ever\)/.test(raw) && !/(^| )Failure /.test(raw.replace(/First failure/g, '')),
    raw.slice(0, 300));
  check('A: with the hint that it is not the fault log',
    /This route is not the fault log\. Crashes and what broke are on the Failures tab\./.test(raw),
    raw.slice(-400));
  if (a.errors.length) check('A: no page errors', false, a.errors.slice(0, 3).join(' | '));
}

/* --------------------------- B: range ends before the newest fault day */

{
  const faults = [fault(T(10), 1), fault(T(2), 2)];
  const b = await boot({
    open: days(10, 3).map((d) => cohortRow(d, 40)),
    err: [cohortRow(T(4), 3)],
    faults,
  });
  await b.range(T(5), T(3));
  await b.view('faults');
  check('B: no warning when the fault rows reach past the range',
    !/not loaded/.test(b.text('fltStatus')), b.text('fltStatus'));
  check('B: and its zeros are real zeros',
    /Crashes0/.test(b.flat('fltTiles')) && /Distinctfailures0/.test(b.flat('fltTiles')), b.text('fltTiles'));
  if (b.errors.length) check('B: no page errors', false, b.errors.slice(0, 3).join(' | '));
}

/* ----------------------------------- C: the server's word beats a guess */

{
  const faults = [fault(T(20), 1), fault(T(14), 2)];
  const c = await boot({
    open: days(20, 0).map((d) => cohortRow(d, 40)),
    err: [],
    faults,
    faultCoverage: { truncated: false, rows: 2, oldestDay: T(20), newestDay: T(14) },
  });
  await c.range(T(3), T(0));
  await c.view('faults');
  check('C: a server that read to the end is believed: no warning',
    !/not loaded/.test(c.text('fltStatus')), c.text('fltStatus'));
  check('C: and real zeros', /Crashes0/.test(c.flat('fltTiles')), c.text('fltTiles'));
}

/* ------------------------- D: a server-truncated read loses OLD days */

{
  const faults = days(8, 0).map((d, i) => fault(d, i));
  const d = await boot({
    open: days(20, 0).map((x) => cohortRow(x, 40)),
    err: [],
    faults,
    faultCoverage: { truncated: true, rows: faults.length, oldestDay: T(8), newestDay: T(0) },
  });
  await d.range(T(12), T(0));
  await d.view('faults');
  check('D: a newest-first cut warns about the days BEFORE it',
    /Fault data not loaded before/.test(d.text('fltStatus')), d.text('fltStatus'));
  check('D: and the last-day tiles stay real, since that day was read',
    /Stillhappening1/.test(d.flat('fltTiles')), d.text('fltTiles'));
}

let failed = 0;
results.forEach((r) => {
  if (!r.ok) failed += 1;
  console.log((r.ok ? '  ok  ' : '  FAIL') + '  ' + r.name + (r.ok || !r.detail ? '' : '   <- ' + r.detail));
});
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
