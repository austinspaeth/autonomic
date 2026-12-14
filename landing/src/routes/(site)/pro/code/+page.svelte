<!-- /pro/code/: where Stripe Checkout sends a buyer back. Reads `session_id`,
     polls GET /pay/code until the payment has settled (202 means not yet) and
     shows the code. noindex: every visit is one person's receipt.

     No framework runtime (csr = false), so the states below are plain markup
     switched by `hidden` from an inline script at the foot of the page. -->
<script lang="ts">
  import { PRO_PLANS, PRO_API, PRO_HELP_EMAIL } from '$lib/proCodes';

  const CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>';
  const help = `mailto:${PRO_HELP_EMAIL}?subject=${encodeURIComponent('Help with my Autonomic Pro code')}`;
  const labels = JSON.stringify(Object.fromEntries(PRO_PLANS.map((p) => [p.id, p.label])));

  /* var only, no backticks, no apostrophes inside JS strings. */
  const script = `<script>
(function () {
  var API = ${JSON.stringify(PRO_API)};
  var LABELS = ${labels};
  var EVERY_MS = 1500, GIVE_UP_MS = 30000;
  var q = new URLSearchParams(location.search);
  var h = location.hostname;
  if ((h === 'localhost' || h === '127.0.0.1') && q.get('api')) API = q.get('api').replace(/\\/+$/, '');
  var sid = q.get('session_id') || '';
  function $(id) { return document.getElementById(id); }
  function state(name) {
    ['loading', 'ready', 'pending', 'missing', 'error'].forEach(function (s) {
      var el = $('pcs-' + s); if (el) el.hidden = s !== name;
    });
  }
  function label(d) {
    if (d.plan && LABELS[d.plan]) return LABELS[d.plan];
    if (d.days) return d.days + ' days';
    return 'your time';
  }
  function money(c) {
    if (typeof c !== 'number') return '';
    return c % 100 === 0 ? '$' + (c / 100) : '$' + (c / 100).toFixed(2);
  }
  function ready(d) {
    var l = label(d);
    $('pcCode').textContent = d.code;
    $('pcPlan').textContent = l;
    $('pcPlan2').textContent = l + ' of Pro';
    if (d.email) { $('pcEmail').textContent = d.email; $('pcSent').hidden = false; }
    var m = money(d.amountCents);
    if (m) { $('pcPaid').textContent = 'Paid ' + m; $('pcPaid').hidden = false; }
    document.title = 'Your Autonomic Pro code is ready';
    state('ready');
  }
  if (!/^cs_[A-Za-z0-9_]+$/.test(sid)) { state('missing'); return; }
  var started = Date.now();
  function poll() {
    fetch(API + '/pay/code?session_id=' + encodeURIComponent(sid), { cache: 'no-store' }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { s: r.status, j: j || {} }; });
    }).then(function (x) {
      if (x.s === 200 && x.j.ok && x.j.code) return ready(x.j);
      if (x.s === 202 || x.j.pending) {
        if (Date.now() - started >= GIVE_UP_MS) return state('pending');
        return setTimeout(poll, EVERY_MS);
      }
      if (x.s === 404) return state('missing');
      state('error');
    }, function () {
      if (Date.now() - started < GIVE_UP_MS) return setTimeout(poll, EVERY_MS * 2);
      state('error');
    });
  }
  poll();
  var copy = $('pcCopy'), copyLabel = $('pcCopyLabel');
  copy.addEventListener('click', function () {
    var code = $('pcCode').textContent;
    function done() {
      copyLabel.textContent = 'Copied';
      setTimeout(function () { copyLabel.textContent = 'Copy code'; }, 2000);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(done, function () { selectCode(); });
    } else selectCode();
  });
  function selectCode() {
    var r = document.createRange(); r.selectNodeContents($('pcCode'));
    var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
    copyLabel.textContent = 'Press Copy';
  }
  $('pcReload').addEventListener('click', function () { location.reload(); });
})();
<\/script>`;
</script>

<svelte:head>
  <title>Your Autonomic Pro code</title>
  <meta name="robots" content="noindex, nofollow" />
  <meta name="referrer" content="no-referrer" />
</svelte:head>

<section class="cd">
  <div class="v2-wrap cd-wrap">
    <div id="pcs-loading" class="cd-state" role="status">
      <span class="cd-spin" aria-hidden="true"></span>
      <h1>Getting your code…</h1>
      <p class="cd-lead">This takes a few seconds while your payment is confirmed.</p>
    </div>

    <div id="pcs-ready" hidden>
      <div class="cd-ok" aria-hidden="true">{@html CHECK}</div>
      <h1>Your code is ready.</h1>
      <p class="cd-lead">Thanks for supporting Autonomic. Here’s your code for <span id="pcPlan">your time</span> of Pro.<span id="pcSent" hidden>&nbsp;We’ve also emailed it to <b id="pcEmail"></b>.</span></p>
      <div class="cd-card">
        <div class="cd-k">Your code</div>
        <div class="cd-row">
          <span class="cd-code" id="pcCode"></span>
          <button type="button" class="cd-copy" id="pcCopy">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 8h12v12H8zM4 16V4h12" /></svg>
            <span id="pcCopyLabel" aria-live="polite">Copy code</span>
          </button>
        </div>
        <div class="cd-meta"><span><b id="pcPlan2">Pro</b> · starts when you redeem</span><span id="pcPaid" hidden></span></div>
        <ol class="cd-steps">
          <li><span class="cd-num">1</span><span>Open Autonomic on your phone.</span></li>
          <li><span class="cd-num">2</span><span>Go to <b>Settings</b>, then <b>Subscription</b>, then <b>Redeem a code</b>.</span></li>
          <li><span class="cd-num">3</span><span>Paste your code. Pro turns on straight away.</span></li>
        </ol>
        <a class="cd-open" href="autonomic://">Open Autonomic</a>
        <p class="cd-fine">On a computer? Type the code into the app on your phone. It can be redeemed up to 5 times while its time lasts, so keep it for a reinstall or a new phone.</p>
      </div>
      <p class="cd-help">Lost the code later? It’s in your email from Autonomic. Still stuck? <a href={help}>Email us</a> and we’ll sort it out.</p>
    </div>

    <div id="pcs-pending" class="cd-state" hidden>
      <h1>Payment is still processing.</h1>
      <p class="cd-lead">Some payments take a minute to confirm. Refresh this page in a minute. Your code is also emailed to you as soon as it’s ready.</p>
      <button type="button" class="cd-open cd-btn" id="pcReload">Refresh</button>
      <p class="cd-help">Still nothing after a few minutes? <a href={help}>Email us</a> and we’ll sort it out.</p>
    </div>

    <div id="pcs-missing" class="cd-state" hidden>
      <h1>We couldn’t find that order.</h1>
      <p class="cd-lead">This link doesn’t match a checkout. If you paid, your code is in your email from Autonomic.</p>
      <p class="cd-help"><a href="/pro/">Buy a code</a> · <a href={help}>Email us</a> if you paid and can’t find it.</p>
    </div>

    <div id="pcs-error" class="cd-state" hidden>
      <h1>Something went wrong.</h1>
      <p class="cd-lead">We couldn’t load your code just now. If you paid, it’s safe: refresh in a minute, and it’s also emailed to you.</p>
      <p class="cd-help">Still stuck? <a href={help}>Email us</a> and we’ll sort it out.</p>
    </div>
  </div>
</section>

{@html script}

<style>
  .cd { padding: 72px 0 96px; }
  .cd-wrap { max-width: 760px; }
  [hidden] { display: none !important; }
  h1 { font-size: clamp(38px, 5vw, 54px); line-height: 1; font-weight: 800; letter-spacing: -.045em; margin: 0 0 14px; color: var(--ink); text-wrap: balance; }
  .cd-lead { font-size: 18px; line-height: 1.55; color: var(--mute); margin: 0 0 30px; text-wrap: pretty; }
  .cd-lead b { color: var(--ink); }
  .cd-ok { width: 56px; height: 56px; border-radius: 18px; background: #fff; border: 1px solid #e3dde2; display: flex; align-items: center; justify-content: center; margin-bottom: 20px; color: var(--red); }
  .cd-ok :global(svg) { width: 26px; height: 26px; }
  .cd-card { background: #fff; border-radius: 32px; padding: 28px; border: 1px solid #e3dde2; }
  .cd-k { font-size: 13px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--mute); margin-bottom: 12px; }
  .cd-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .cd-code { flex: 1; min-width: 240px; min-height: 72px; padding: 8px 16px; border-radius: 20px; background: var(--paper); border: 2px dashed #cbbfd3; display: flex; align-items: center; justify-content: center; font-family: 'Space Grotesk', ui-monospace, monospace; font-size: 32px; font-weight: 700; letter-spacing: .06em; color: var(--ink); user-select: all; word-break: break-all; text-align: center; }
  .cd-copy { height: 72px; padding: 0 26px; border: 0; border-radius: 20px; background: var(--plum); color: #fff; font: inherit; font-size: 16px; font-weight: 800; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; }
  .cd-copy svg { width: 18px; height: 18px; }
  .cd-copy:hover { background: #2f2538; }
  .cd-copy:focus-visible { outline: none; box-shadow: 0 0 0 3px #d3c8d6; }
  .cd-meta { display: flex; gap: 6px 20px; flex-wrap: wrap; margin-top: 14px; font-size: 14px; color: var(--mute); }
  .cd-meta b { color: var(--ink); }
  .cd-steps { list-style: none; margin: 22px 0 0; padding: 0; }
  .cd-steps li { display: flex; gap: 14px; align-items: flex-start; padding: 14px 0; border-top: 1px solid #e3dde2; font-size: 16px; line-height: 1.5; color: var(--ink); }
  .cd-steps li > span:last-child { padding-top: 4px; }
  .cd-num { flex: none; width: 32px; height: 32px; border-radius: 10px; background: var(--paper); color: var(--red); display: flex; align-items: center; justify-content: center; font-weight: 800; }
  .cd-open { margin-top: 14px; height: 56px; border-radius: 999px; background: var(--red); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 16.5px; font-weight: 800; }
  .cd-open:hover { background: #d63a27; }
  .cd-btn { border: 0; font: inherit; font-size: 16.5px; font-weight: 800; cursor: pointer; width: 100%; max-width: 320px; }
  .cd-fine { font-size: 13px; color: var(--mute); text-align: center; margin: 10px 0 0; line-height: 1.5; }
  .cd-help { font-size: 14.5px; line-height: 1.6; color: var(--mute); margin: 22px 0 0; }
  .cd-help a { color: var(--red); font-weight: 700; }
  .cd-spin { display: block; width: 40px; height: 40px; border-radius: 50%; border: 4px solid #e3dde2; border-top-color: var(--red); margin-bottom: 22px; animation: cd-spin 0.9s linear infinite; }
  @keyframes cd-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .cd-spin { animation-duration: 3s; } }
  @media (max-width: 900px) {
    .cd { padding: 36px 0 56px; }
    .cd-lead { font-size: 16.5px; }
    .cd-card { border-radius: 24px; padding: 20px; }
    .cd-code { font-size: 26px; min-width: 0; width: 100%; flex: none; }
    .cd-copy { width: 100%; height: 56px; }
  }
</style>
