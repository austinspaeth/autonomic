<!-- /pro/: buy Autonomic Pro as a one-time code, for anybody who cannot
     subscribe through the App Store or Google Play. Stripe Checkout takes the
     payment; /pro/code/ shows the code afterwards. Deliberately not in the main
     nav: it is linked from /pricing/ and from the app's paywall when the store
     cannot sell.

     The site ships no framework runtime (csr = false), so the plan picker and
     the checkout call are a plain inline script, emitted via {@html} at the foot
     of the page with the plans interpolated from $lib/proCodes. Without
     JavaScript the page still reads, and the button says what it needs.

     A promo code (created in the dashboards' Codes view, kind "discount",
     sls/lambdas/pay/discounts.js) is checked with GET /pay/discount and shown
     as reduced prices; checkout checks it again and prices the session itself,
     so nothing the page computes is ever charged. `?promo=CODE` applies one on
     arrival, for a link in a newsletter or a post. -->
<script lang="ts">
  import FeatureSeo from '$lib/v2/FeatureSeo.svelte';
  import Faq from '$lib/v2/Faq.svelte';
  import { PRO_PLANS, PRO_DEFAULT_PLAN, PRO_CODE_MAX_USES, PRO_API, PRO_HELP_EMAIL, proPrice } from '$lib/proCodes';

  const initial = PRO_PLANS.find((p) => p.id === PRO_DEFAULT_PLAN) ?? PRO_PLANS[PRO_PLANS.length - 1];
  const CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>';
  /* Accepted-payment marks: simple-icons paths (CC0) in each brand's own
     colour, in static/pay/. `w` fits a wordmark to the chip's width, `h` a
     square-ish mark to its height. */
  const CHIPS = [
    { f: 'visa', n: 'Visa', w: 34 },
    { f: 'mastercard', n: 'Mastercard', h: 18 },
    { f: 'americanexpress', n: 'American Express', h: 22 },
    { f: 'discover', n: 'Discover', w: 38 },
    { f: 'applepay', n: 'Apple Pay', h: 20 },
    { f: 'googlepay', n: 'Google Pay', w: 34 }
  ];
  const PRO_ROWS = ['Your daily pacing budget', 'Full history, every metric', 'Insights from your own log', 'POTS test results', 'AI and doctor reports'];
  const STEPS = [
    { t: 'Pick a plan and pay', b: 'Checkout is handled by Stripe. It takes about a minute.' },
    { t: 'Get your code', b: 'It shows on screen right away, and we email it to you too.' },
    { t: 'Redeem it in the app', b: 'Open Autonomic and go to Settings, then Subscription, then Redeem a code. Pro turns on straight away.' }
  ];

  const faq = [
    { q: 'Will it renew?', a: 'No. When your time is up, the app goes back to Free and keeps all your data. Buy another code whenever you like.' },
    { q: 'Do I need an account?', a: 'No. The code is all you need, just like the rest of Autonomic.' },
    { q: 'When does my time start?', a: 'When you redeem the code, not when you buy it.' },
    { q: 'Can I add time I already have?', a: 'Yes. Redeem a new code and the time is added to the end of what you have left.' },
    { q: 'Does it work on iPhone and Android?', a: `Yes, on both. While its time lasts, one code can be redeemed up to ${PRO_CODE_MAX_USES} times, so it still works after a reinstall or on a new phone.` },
    { q: 'What if I change my mind?', a: 'Email us within 14 days and we’ll refund a code that hasn’t been redeemed.' }
  ];

  const ld = [
    {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: 'Autonomic Pro code',
      description: 'A one-time code that unlocks Autonomic Pro for a set time. Nothing renews.',
      url: 'https://autonomic.care/pro/',
      brand: { '@type': 'Brand', name: 'Autonomic' },
      /* availability is what Search Console flagged as missing. A code is
         digital and minted on payment, so it is always InStock. No review or
         aggregateRating on purpose: the App Store stars are for the app, not
         this product, and are not shown on this page, and Google treats a
         rating that is not about the product or not visible as spam. Both are
         non-critical; offers alone qualifies for product snippets. */
      offers: PRO_PLANS.map((p) => ({
        '@type': 'Offer',
        name: `Autonomic Pro, ${p.label}`,
        price: p.price.toFixed(2),
        priceCurrency: 'USD',
        availability: 'https://schema.org/InStock',
        url: 'https://autonomic.care/pro/',
        seller: { '@id': 'https://autonomic.care/#organization' }
      }))
    }
  ];

  /* The picker and the checkout call. Rules for this string (see the
     mdsvex widget notes): var only, no backticks, no template holes beyond the
     ones below, no apostrophes inside JS strings. */
  const plansJson = JSON.stringify(PRO_PLANS.map((p) => ({ id: p.id, label: p.label, price: proPrice(p.price), cents: p.price * 100 })));
  const script = `<script>
(function () {
  var PLANS = ${plansJson};
  var API = ${JSON.stringify(PRO_API)};
  var q = new URLSearchParams(location.search);
  var h = location.hostname;
  if ((h === 'localhost' || h === '127.0.0.1') && q.get('api')) API = q.get('api').replace(/\\/+$/, '');
  var group = document.getElementById('pcPlans');
  var form = document.getElementById('pcForm');
  if (!group || !form) return;
  var btns = Array.prototype.slice.call(group.querySelectorAll('[data-plan]'));
  var nameEl = document.getElementById('pcName');
  var priceEl = document.getElementById('pcPrice');
  var email = document.getElementById('pcEmail');
  var err = document.getElementById('pcErr');
  var go = document.getElementById('pcGo');
  var goLabel = document.getElementById('pcGoLabel');
  var idle = goLabel.textContent;
  var plan = null;
  var promo = null;
  var wasEl = document.getElementById('pcWas');
  var pBox = document.getElementById('pcPromo');
  var pOpen = document.getElementById('pcPromoOpen');
  var pRow = document.getElementById('pcPromoRow');
  var pIn = document.getElementById('pcPromoIn');
  var pApply = document.getElementById('pcPromoApply');
  var pOk = document.getElementById('pcPromoOk');
  var pText = document.getElementById('pcPromoText');
  var pRemove = document.getElementById('pcPromoRemove');
  var pErr = document.getElementById('pcPromoErr');
  /* The server rounds the same way (sls/lambdas/pay/plans.js discountedCents). */
  function money(c) { return '$' + (c % 100 ? (c / 100).toFixed(2) : String(c / 100)); }
  function priceOf(p) { return promo ? money(Math.round(p.cents * (100 - promo.pct) / 100)) : p.price; }
  function find(id) { for (var i = 0; i < PLANS.length; i++) if (PLANS[i].id === id) return PLANS[i]; return null; }
  function pick(id, focus) {
    var p = find(id); if (!p) return;
    plan = p.id;
    btns.forEach(function (b) {
      var on = b.getAttribute('data-plan') === p.id;
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
    nameEl.textContent = p.label;
    priceEl.textContent = priceOf(p);
    wasEl.textContent = p.price;
    wasEl.hidden = !promo;
  }
  function reprice() {
    btns.forEach(function (b) {
      var p = find(b.getAttribute('data-plan'));
      var now = b.querySelector('.pc-plan-p');
      var was = b.querySelector('.pc-plan-was');
      if (!p || !now || !was) return;
      now.textContent = priceOf(p);
      was.textContent = p.price;
      was.hidden = !promo;
    });
    pick(plan, false);
  }
  function promoError(msg) { pErr.textContent = msg; pErr.hidden = !msg; }
  function setPromo(d) {
    promo = d;
    pOk.hidden = !d;
    pRow.hidden = !!d;
    pOpen.hidden = true;
    if (d) { pText.textContent = d.code + ': ' + d.pct + '% off'; promoError(''); }
    reprice();
  }
  function applyPromo(raw) {
    var v = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (v.length < 6) { promoError('That code is not valid. Please check it and try again.'); return; }
    promoError('');
    pApply.disabled = true;
    fetch(API + '/pay/discount?code=' + encodeURIComponent(v)).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { s: r.status, j: j || {} }; });
    }).then(function (x) {
      pApply.disabled = false;
      if (x.s === 200 && x.j.ok) { setPromo({ code: x.j.code, pct: x.j.percentOff }); return; }
      if (x.s === 409) promoError('That code has been used up or has ended.');
      else if (x.s === 404) promoError('That code is not valid. Please check it and try again.');
      else promoError('We could not check that code. Please try again in a moment.');
    }, function () {
      pApply.disabled = false;
      promoError('We could not check that code. Check your connection and try again.');
    });
  }
  pBox.hidden = false;
  pOpen.addEventListener('click', function () { pOpen.hidden = true; pRow.hidden = false; pIn.focus(); });
  pApply.addEventListener('click', function () { applyPromo(pIn.value); });
  pIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); applyPromo(pIn.value); } });
  pRemove.addEventListener('click', function () { setPromo(null); pIn.value = ''; pOpen.hidden = true; pRow.hidden = false; pIn.focus(); });
  btns.forEach(function (b, i) {
    b.addEventListener('click', function () { pick(b.getAttribute('data-plan'), false); });
    b.addEventListener('keydown', function (e) {
      var d = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : (e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      pick(btns[(i + d + btns.length) % btns.length].getAttribute('data-plan'), true);
    });
  });
  pick(find(q.get('plan')) ? q.get('plan') : (group.querySelector('[aria-checked="true"]') || btns[0]).getAttribute('data-plan'), false);
  if (q.get('canceled') === '1') { var n = document.getElementById('pcCanceled'); if (n) n.hidden = false; }
  if (q.get('promo')) { pIn.value = q.get('promo'); pOpen.hidden = true; pRow.hidden = false; applyPromo(q.get('promo')); }
  function show(msg, field) {
    err.textContent = msg; err.hidden = false;
    email.setAttribute('aria-invalid', field ? 'true' : 'false');
    if (field) email.focus();
  }
  function clear() { err.hidden = true; err.textContent = ''; email.removeAttribute('aria-invalid'); }
  function busy(on) {
    go.disabled = on;
    go.setAttribute('aria-busy', on ? 'true' : 'false');
    goLabel.textContent = on ? 'Opening checkout' : idle;
  }
  email.addEventListener('input', function () { if (email.getAttribute('aria-invalid') === 'true') clear(); });
  window.addEventListener('pageshow', function () { busy(false); });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    clear();
    var v = email.value.trim();
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(v)) { show('Please enter an email address we can send your code to.', true); return; }
    busy(true);
    fetch(API + '/pay/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(promo ? { plan: plan, email: v, discount: promo.code } : { plan: plan, email: v })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { s: r.status, j: j || {} }; });
    }).then(function (x) {
      if (x.s === 200 && x.j.ok && x.j.url) { location.href = x.j.url; return; }
      busy(false);
      if (x.s === 503) show('Checkout is not open yet. Please try again a little later.', false);
      else if (x.s === 409 || (x.s === 400 && /discount/i.test(String(x.j.error || '')))) {
        setPromo(null);
        pRow.hidden = false;
        promoError(x.s === 409 ? 'That code has been used up or has ended, so it was removed.' : 'That code is not valid any more, so it was removed.');
      }
      else if (x.s === 400 && /email/i.test(String(x.j.error || ''))) show('That email address does not look right. Please check it and try again.', true);
      else show('Something went wrong opening checkout. Please try again in a moment.', false);
    }, function () {
      busy(false);
      show('We could not reach checkout. Check your connection and try again.', false);
    });
  });
})();
<\/script>`;
</script>

<FeatureSeo
  name="Pro codes"
  path="/pro/"
  section={null}
  {faq}
  {ld}
  title="Get Autonomic Pro with a One-Time Code | Autonomic"
  description="Can’t subscribe through the App Store or Google Play? Buy Autonomic Pro for 1 month, 3 months or 1 year with one payment. Nothing renews, and there’s no account to make."
/>

<section class="pc-hero">
  <div class="v2-wrap">
    <div class="pc-intro">
      <p class="v2-eyebrow">Pro without a subscription</p>
      <h1>Get Pro with a one-time code.</h1>
      <p class="pc-lead">Can’t subscribe through the App Store or Google Play? Buy a code here instead. Pay once, redeem it in the app, and Pro is yours for the time you choose. Nothing renews, and there’s no account to make.</p>
    </div>

    <p class="pc-notice" id="pcCanceled" role="status" hidden>Checkout was canceled and nothing was charged. Pick a plan whenever you’re ready.</p>

    <div class="pc-buy">
      <div>
        <div class="pc-plans" id="pcPlans" role="radiogroup" aria-label="Choose how long">
          {#each PRO_PLANS as p}
            <button type="button" class="pc-plan" role="radio" data-plan={p.id} aria-checked={p.id === initial.id ? 'true' : 'false'} tabindex={p.id === initial.id ? 0 : -1}>
              <span class="pc-plan-top"><span class="pc-plan-n">{p.label}</span><span class="pc-dot" aria-hidden="true">{@html CHECK}</span></span>
              <span class="pc-plan-price"><span class="pc-plan-p">{proPrice(p.price)}</span><s class="pc-plan-was" hidden></s></span>
              <span class="pc-plan-s">One payment. Doesn’t renew.</span>
            </button>
          {/each}
        </div>
        <div class="pc-ticks">
          {#each ['Nothing renews', 'No account needed', 'iPhone and Android'] as t}<span>{@html CHECK}{t}</span>{/each}
        </div>
      </div>

      <form class="pc-sum" id="pcForm" novalidate>
        <div class="pc-sum-row"><span>Autonomic Pro, <span id="pcName">{initial.label}</span></span><span class="pc-sum-p"><s id="pcWas" class="pc-was" hidden></s><b id="pcPrice">{proPrice(initial.price)}</b></span></div>
        <div class="pc-promo" id="pcPromo" hidden>
          <button type="button" class="pc-link" id="pcPromoOpen">Have a promo code?</button>
          <div class="pc-promo-row" id="pcPromoRow" hidden>
            <input id="pcPromoIn" type="text" placeholder="Promo code" aria-label="Promo code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="32" aria-describedby="pcPromoErr" />
            <button type="button" class="pc-promo-apply" id="pcPromoApply">Apply</button>
          </div>
          <p class="pc-promo-ok" id="pcPromoOk" role="status" hidden>{@html CHECK}<span id="pcPromoText"></span><button type="button" class="pc-link" id="pcPromoRemove">Remove</button></p>
          <p class="pc-err" id="pcPromoErr" role="alert" hidden></p>
        </div>
        <label for="pcEmail">Where should we send your code?</label>
        <input id="pcEmail" name="email" type="email" placeholder="you@example.com" autocomplete="email" inputmode="email" required aria-describedby="pcEmailHelp pcErr" />
        <p class="pc-help" id="pcEmailHelp">We’ll email your code, and show it here as soon as you’ve paid. Buying it for someone? Use your own email and pass it on.</p>
        <p class="pc-err" id="pcErr" role="alert" hidden></p>
        <button class="pc-go" id="pcGo" type="submit">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4" /></svg>
          <span id="pcGoLabel">Continue to secure checkout</span>
        </button>
        <noscript><p class="pc-err">Checkout needs JavaScript. Please turn it on, or email <a href="mailto:{PRO_HELP_EMAIL}">{PRO_HELP_EMAIL}</a> and we’ll help.</p></noscript>
        <ul class="pc-chips" aria-label="Ways to pay">
          {#each CHIPS as c}<li><img src="/pay/{c.f}.svg" alt={c.n} title={c.n} style={c.w ? `width:${c.w}px` : `height:${c.h}px`} /></li>{/each}
        </ul>
        <p class="pc-help">Payments handled by Stripe. We never see your card.</p>
      </form>
    </div>
  </div>
</section>

<section class="v2-sec white">
  <div class="v2-wrap">
    <div class="pc-how">
      <div>
        <p class="v2-eyebrow">How it works</p>
        <h2 class="pc-h2">Three steps, no account.</h2>
        <ol class="pc-steps">
          {#each STEPS as s, i}
            <li><span class="pc-num">{i + 1}</span><b>{s.t}</b><span>{s.b}</span></li>
          {/each}
        </ol>
      </div>
      <div class="pc-pro">
        <b class="pc-pro-t">Everything in Pro</b>
        <p>The same Pro you’d get from a subscription. Your journal stays free either way.</p>
        <ul>{#each PRO_ROWS as r}<li>{@html CHECK}{r}</li>{/each}</ul>
        <a class="pc-pro-link" href="/pricing/">Compare Free and Pro</a>
      </div>
    </div>
  </div>
</section>

<Faq title="Questions" items={faq} />

{@html script}

<style>
  .pc-hero { padding: 72px 0 80px; }
  .pc-intro { max-width: 720px; }
  .pc-intro h1 { font-size: clamp(40px, 5.6vw, 64px); line-height: .98; font-weight: 800; letter-spacing: -.045em; margin: 0 0 18px; color: var(--ink); text-wrap: balance; }
  .pc-lead { font-size: 19px; line-height: 1.55; color: var(--mute); margin: 0 0 40px; text-wrap: pretty; }
  .pc-notice { margin: -16px 0 24px; padding: 14px 18px; border-radius: 16px; background: #fff; border: 1px solid #e3dde2; color: var(--ink); font-size: 15px; font-weight: 600; max-width: 720px; }
  .pc-notice[hidden] { display: none; }

  .pc-buy { display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 24px; align-items: start; }
  .pc-plans { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
  .pc-plan { text-align: left; font: inherit; background: #fff; color: var(--ink); border: 2px solid #e3dde2; border-radius: 28px; padding: 26px 24px; cursor: pointer; display: flex; flex-direction: column; gap: 10px; width: 100%; transition: border-color .15s, background .15s, color .15s; }
  .pc-plan:hover { border-color: #cbbfd3; }
  .pc-plan:focus-visible { outline: none; box-shadow: 0 0 0 3px #d3c8d6; }
  .pc-plan[aria-checked='true'] { background: var(--plum); color: #fff; border-color: var(--plum); }
  .pc-plan-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .pc-plan-n { font-size: 20px; font-weight: 800; }
  .pc-dot { width: 24px; height: 24px; flex: none; border-radius: 999px; border: 2px solid #e3dde2; display: flex; align-items: center; justify-content: center; color: #fff; }
  .pc-dot :global(svg) { width: 14px; height: 14px; opacity: 0; }
  .pc-plan[aria-checked='true'] .pc-dot { background: var(--red); border-color: var(--red); }
  .pc-plan[aria-checked='true'] .pc-dot :global(svg) { opacity: 1; }
  .pc-plan-price { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
  .pc-plan-was, .pc-was { font-size: 18px; font-weight: 700; color: var(--mute); }
  .pc-plan-was[hidden], .pc-was[hidden] { display: none; }
  .pc-plan[aria-checked='true'] .pc-plan-was { color: rgba(255,255,255,.6); }
  .pc-sum-p { display: flex; align-items: baseline; gap: 8px; }
  .pc-was { font-size: 15px; }
  .pc-promo { padding: 14px 0 0; }
  .pc-promo[hidden], .pc-promo-row[hidden], .pc-promo-ok[hidden], .pc-link[hidden] { display: none; }
  .pc-link { border: 0; background: none; padding: 0; font: inherit; font-size: 14px; font-weight: 700; color: var(--ink); text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
  .pc-promo-row { display: flex; gap: 8px; }
  .pc-sum .pc-promo-row input { height: 46px; min-width: 0; text-transform: uppercase; letter-spacing: .04em; }
  .pc-sum .pc-promo-row input::placeholder { text-transform: none; letter-spacing: 0; }
  .pc-promo-apply { flex: none; height: 46px; padding: 0 18px; border-radius: 14px; border: 1.5px solid var(--ink); background: #fff; color: var(--ink); font: inherit; font-size: 15px; font-weight: 800; cursor: pointer; }
  .pc-promo-apply:disabled { opacity: .6; cursor: progress; }
  .pc-promo-ok { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 14.5px; font-weight: 700; color: var(--ink); }
  .pc-promo-ok :global(svg) { width: 16px; height: 16px; flex: none; color: var(--red); }
  .pc-promo-ok .pc-link { margin-left: auto; font-weight: 600; color: var(--mute); }
  .pc-plan-p { font-size: 52px; font-weight: 800; letter-spacing: -.04em; line-height: 1; }
  .pc-plan-s { font-size: 13.5px; color: var(--mute); }
  .pc-plan[aria-checked='true'] .pc-plan-s { color: rgba(255,255,255,.72); }

  .pc-ticks { display: flex; gap: 22px; flex-wrap: wrap; margin-top: 20px; font-size: 14.5px; font-weight: 600; color: var(--mute); }
  .pc-ticks span { display: flex; align-items: center; gap: 8px; }
  .pc-ticks :global(svg), .pc-pro :global(svg) { width: 16px; height: 16px; flex: none; color: var(--red); }

  .pc-sum { background: #fff; border-radius: 32px; padding: 32px; border: 1px solid #e3dde2; margin: 0; }
  .pc-sum-row { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid #e3dde2; font-size: 16px; font-weight: 700; }
  .pc-sum-row b { font-size: 22px; font-weight: 800; }
  .pc-sum label { display: block; font-size: 14px; font-weight: 700; margin: 18px 0 8px; }
  .pc-sum input { width: 100%; height: 54px; border-radius: 16px; border: 1.5px solid #e3dde2; background: var(--paper); padding: 0 16px; font: inherit; font-size: 16px; color: var(--ink); outline: none; transition: border-color .15s, box-shadow .15s; }
  .pc-sum input::placeholder { color: #9a919f; }
  .pc-sum input:focus { border-color: #cbbfd3; box-shadow: 0 0 0 3px #ece6ee; }
  .pc-sum input:global([aria-invalid='true']) { border-color: var(--red); }
  .pc-help { font-size: 13px; color: var(--mute); margin: 8px 0 0; line-height: 1.5; }
  .pc-err { margin: 12px 0 0; padding: 12px 14px; border-radius: 14px; background: #fdeeeb; color: #b02a19; font-size: 14px; font-weight: 600; line-height: 1.45; }
  .pc-err[hidden] { display: none; }
  .pc-err a { color: inherit; text-decoration: underline; }
  .pc-go { margin-top: 20px; width: 100%; height: 58px; border: 0; border-radius: 999px; background: var(--red); color: #fff; font: inherit; font-size: 17px; font-weight: 800; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 10px; box-shadow: 0 0 0 0 #f3a598; transition: background .15s, box-shadow .32s cubic-bezier(.34,1.56,.64,1), opacity .15s; }
  .pc-go svg { width: 17px; height: 17px; flex: none; }
  .pc-go:hover { background: #d63a27; }
  .pc-go:focus-visible { outline: none; box-shadow: 0 0 0 3px #f3a598; }
  .pc-go:disabled { opacity: .7; cursor: progress; }
  .pc-chips { list-style: none; display: flex; gap: 6px; flex-wrap: wrap; margin: 16px 0 0; padding: 0; }
  .pc-chips li { width: 46px; height: 30px; border-radius: 6px; border: 1px solid #e3dde2; background: #fff; display: flex; align-items: center; justify-content: center; overflow: hidden; }
  .pc-chips img { display: block; max-width: 40px; max-height: 24px; }
  .pc-chips + .pc-help { margin-top: 10px; }

  .pc-how { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr); gap: 40px; align-items: start; }
  .pc-h2 { font-size: clamp(30px, 3.4vw, 40px); line-height: 1.08; font-weight: 800; letter-spacing: -.03em; margin: 0 0 22px; color: var(--ink); }
  .pc-steps { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
  .pc-steps li { background: #fff; border-radius: 24px; padding: 26px; border: 1px solid #e3dde2; display: flex; flex-direction: column; }
  .pc-steps b { font-size: 18px; font-weight: 800; margin-top: 14px; }
  .pc-steps li > span:last-child { font-size: 15px; line-height: 1.55; color: var(--mute); margin-top: 6px; }
  .pc-num { width: 38px; height: 38px; border-radius: 12px; background: var(--paper); color: var(--red); display: flex; align-items: center; justify-content: center; font-size: 16px; font-weight: 800; }
  .pc-pro { margin-top: 56px; background: var(--plum); color: #fff; border-radius: 32px; padding: 34px; }
  .pc-pro-t { display: block; font-size: 22px; font-weight: 800; margin-bottom: 6px; }
  .pc-pro p { font-size: 15px; color: rgba(255,255,255,.72); margin: 0 0 12px; line-height: 1.5; }
  .pc-pro ul { list-style: none; margin: 0; padding: 0; }
  .pc-pro li { display: flex; align-items: center; gap: 12px; padding: 9px 0; font-size: 16px; font-weight: 600; }
  .pc-pro :global(svg) { width: 18px; height: 18px; color: #ff9a8a; }
  .pc-pro-link { display: inline-block; margin-top: 14px; color: #fff; font-size: 14.5px; font-weight: 700; border-bottom: 1.5px solid rgba(255,255,255,.35); }
  .pc-pro-link:hover { border-bottom-color: #fff; }

  @media (max-width: 1060px) {
    .pc-buy { grid-template-columns: minmax(0, 1fr) 380px; }
    .pc-plan { padding: 22px; }
    .pc-plan-p { font-size: 44px; }
    .pc-how { grid-template-columns: 1fr; gap: 28px; }
    .pc-pro { margin-top: 0; }
  }
  @media (max-width: 900px) {
    .pc-hero { padding: 36px 0 44px; }
    .pc-lead { font-size: 16.5px; margin-bottom: 26px; }
    .pc-intro h1 { line-height: 1.02; margin-bottom: 14px; }
    .pc-buy { grid-template-columns: 1fr; gap: 12px; }
    .pc-plans { grid-template-columns: 1fr; gap: 10px; }
    .pc-plan { border-radius: 24px; padding: 20px; gap: 6px; }
    .pc-plan-n { font-size: 18px; }
    .pc-plan-p { font-size: 40px; }
    .pc-ticks { gap: 10px 18px; margin: 16px 0 4px; }
    .pc-sum { border-radius: 24px; padding: 22px; }
    .pc-chips { gap: 4px; }
    .pc-chips li { width: 44px; }
    .pc-steps { grid-template-columns: 1fr; gap: 10px; }
    .pc-steps li { padding: 20px; }
    .pc-pro { border-radius: 24px; padding: 24px; }
  }
</style>
