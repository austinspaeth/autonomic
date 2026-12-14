/* The Codes view: access codes are listed from the server, created through
   CODE_CREATE with exactly what the form holds, and a refusal is said beside
   the button rather than swallowed.

   Runs against the BUILT page, like the other master tests. */
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
const PAGE = new URL('../build/master/index.html', import.meta.url).pathname;
if (!fs.existsSync(PAGE)) { console.error('No built page — run `npm run build` first.'); process.exit(1); }
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = [b64u({alg:'RS256'}), b64u({email:'austinspaeth@msn.com', exp: Math.floor(Date.now()/1000)+3600}), 'sig'].join('.');
const dom = new JSDOM(fs.readFileSync(PAGE,'utf8'), { url:'https://autonomic.care/master/', runScripts:'dangerously', pretendToBeVisual:true });
const { window } = dom;
window.scrollTo = () => {}; window.Element.prototype.scrollIntoView = () => {};
const created = [];
let refuse = false;
window.fetch = (url, opts) => {
  const body = JSON.parse(opts.body);
  const target = (opts.headers['X-Amz-Target']||'').split('.').pop();
  const reply = (o) => Promise.resolve({ ok:true, status:200, text:()=>Promise.resolve(JSON.stringify(o)) });
  if (target==='InitiateAuth') return reply({Session:'s1',ChallengeName:'CUSTOM_CHALLENGE',ChallengeParameters:{USERNAME:'austinspaeth@msn.com'}});
  if (target==='RespondToAuthChallenge') return reply({AuthenticationResult:{IdToken:idToken,AccessToken:'at',RefreshToken:'rt'}});
  if (body.action==='LOAD') return reply({ entries:[], events:[], settings:{currency:'$'}, ui:{view:'overview'} });
  if (body.action==='PINGS') return reply({ open:[], sub:[], act:[], hrv:[] });
  if (body.action==='CODES') return reply({ foreverDays: 999, rows: [
    { code:'FRIEND2026', days:999, note:'Sam', createdAt:new Date(Date.now()-864e5).toISOString(), used:true, redeemedAt:new Date().toISOString(), redeemedPlatform:'I', redeemedVersion:'1.31.0' },
    { code:'K7WQM2XD', days:30, note:'', createdAt:new Date(Date.now()-2*864e5).toISOString(), used:false, redeemedAt:null, redeemedPlatform:null, redeemedVersion:null },
    // Stripe-bought codes (kind 'paid'): one in use, one waiting, one used up,
    // one expired, and one from a server that sent none of the new fields.
    { code:'PAIDACT1', kind:'paid', source:'stripe', days:90, plan:'m3', amountCents:2500, email:'ann@example.com', note:'Stripe m3',
      createdAt:new Date(Date.now()-5*864e5).toISOString(), used:false, uses:2, maxUses:5,
      activatedAt:'2026-03-04T12:00:00.000Z', expiresAt:new Date(Date.now()+30*864e5).toISOString(), redemptions:[], redeemedAt:null },
    { code:'PAIDNEW2', kind:'paid', source:'stripe', days:30, plan:'m1', amountCents:1000, email:'bo@example.com', note:'Stripe m1',
      createdAt:new Date().toISOString(), used:false, uses:0, maxUses:5, activatedAt:null, expiresAt:null, redemptions:[], redeemedAt:null },
    { code:'PAIDFUL3', kind:'paid', source:'stripe', days:365, plan:'y1', amountCents:6000, email:'cy@example.com', note:'Stripe y1',
      createdAt:new Date().toISOString(), used:true, uses:5, maxUses:5,
      activatedAt:new Date(Date.now()-10*864e5).toISOString(), expiresAt:new Date(Date.now()+355*864e5).toISOString(), redemptions:[], redeemedAt:null },
    { code:'PAIDOLD4', kind:'paid', source:'stripe', days:30, plan:'m1', amountCents:1000, email:'di@example.com', note:'Stripe m1',
      createdAt:new Date().toISOString(), used:true, uses:1, maxUses:5,
      activatedAt:new Date(Date.now()-40*864e5).toISOString(), expiresAt:new Date(Date.now()-10*864e5).toISOString(), redemptions:[], redeemedAt:null },
    { code:'PAIDBARE', kind:'paid', days:30, note:'', createdAt:null, used:false } ] });
  if (body.action==='CODE_CREATE') {
    created.push(body.payload);
    if (refuse) return reply({ ok:false, error:'That code already exists.' });
    return reply({ ok:true, code:{ code:'NEWCODE22', days:body.payload.days, note:body.payload.note, createdAt:new Date().toISOString(), used:false, redeemedAt:null, redeemedPlatform:null, redeemedVersion:null } });
  }
  return reply({ok:true});
};
const errors=[]; window.addEventListener('error',(e)=>errors.push(String(e.error||e.message)));
await new Promise(r=>window.addEventListener('load',r));
await new Promise(r=>setTimeout(r,200));
const $ = (id)=>window.document.getElementById(id);
$('gateEmail').value='austinspaeth@msn.com'; $('gateSubmit').click();
await new Promise(r=>setTimeout(r,150));
[...$('gateCodeRow').querySelectorAll('input')].forEach((el,i)=>{el.value='1234'[i];el.dispatchEvent(new window.Event('input',{bubbles:true}));});
await new Promise(r=>setTimeout(r,400));
const out=[];
const ok=(n,c,d)=>out.push((c?'  ok    ':'  FAIL  ')+n+(c?'':'   <- '+d));

[...window.document.querySelectorAll('.tab')].find(t=>t.dataset.view==='codes').click();
await new Promise(r=>setTimeout(r,300));
const text = () => $('cdTable').textContent;
ok('the view is showing', !$('view-codes').classList.contains('hidden'), 'hidden');
ok('no filter bar over a list of codes', $('filterbar').classList.contains('hidden'), 'filter bar visible');
ok('lists every code', $('cdTable').querySelectorAll('tbody tr').length===7, text());
ok('999 days reads as Forever', /FRIEND2026\s*Forever/.test(text()), text());
ok('a timed code reads in days', /K7WQM2XD\s*30 days/.test(text()), text());
const rowOf = (c) => [...$('cdTable').querySelectorAll('tbody tr')].find(tr=>tr.textContent.startsWith(c)).textContent;
ok('a redeemed code reads Used, with where', /Used/.test(rowOf('FRIEND2026')) && /iOS 1\.31\.0/.test(rowOf('FRIEND2026')), rowOf('FRIEND2026'));
ok('an unredeemed code reads Unused', /Unused/.test(rowOf('K7WQM2XD')), rowOf('K7WQM2XD'));
// paid codes
ok('a paid code wears the Stripe badge', /Stripe/.test(rowOf('PAIDACT1')) && !/Stripe/.test(rowOf('K7WQM2XD')), rowOf('PAIDACT1'));
ok('a paid code says its plan and what was paid', /3 months · \$25/.test(rowOf('PAIDACT1')) && /1 month · \$10/.test(rowOf('PAIDNEW2')) && /1 year · \$60/.test(rowOf('PAIDFUL3')), rowOf('PAIDACT1'));
ok('a paid code shows the buyer', /ann@example\.com/.test(rowOf('PAIDACT1')), rowOf('PAIDACT1'));
ok('uses read as N of max', /2 of 5 uses/.test(rowOf('PAIDACT1')) && /0 of 5 uses/.test(rowOf('PAIDNEW2')), rowOf('PAIDACT1'));
ok('an active code says first redeemed and expires', /active/.test(rowOf('PAIDACT1')) && /First Mar 4, 2026 · expires /.test(rowOf('PAIDACT1')), rowOf('PAIDACT1'));
ok('an unredeemed paid code says so', /unused/.test(rowOf('PAIDNEW2')) && /Not redeemed yet/.test(rowOf('PAIDNEW2')), rowOf('PAIDNEW2'));
ok('five uses read used up', /used up/.test(rowOf('PAIDFUL3')), rowOf('PAIDFUL3'));
ok('a past expiry reads expired', /expired/.test(rowOf('PAIDOLD4')), rowOf('PAIDOLD4'));
ok('a paid row with no new fields still renders', /PAIDBARE/.test(rowOf('PAIDBARE')) && /0 of 5 uses/.test(rowOf('PAIDBARE')) && /30 days/.test(rowOf('PAIDBARE')), rowOf('PAIDBARE'));
ok('old rows are untouched by the paid rendering', !/uses|Not redeemed yet/.test(rowOf('K7WQM2XD')), rowOf('K7WQM2XD'));
ok('a paid summary tile: sold, revenue, redeemed', /Paid codes\s*5/.test($('cdTiles').textContent) && /\$105 revenue · 3 redeemed/.test($('cdTiles').textContent), $('cdTiles').textContent);
ok('paid codes are not counted as timed', /1 forever · 1 timed · 0 \$24\.99\/yr · 5 paid/.test($('cdTiles').textContent), $('cdTiles').textContent);
ok('the form offers no paid kind', ![...$('cdKind').options].some(o=>/paid|stripe/i.test(o.value+o.textContent)), $('cdKind').innerHTML);
ok('tiles count codes, used and unused', /1 forever · 1 timed/.test($('cdTiles').textContent) && /Used\s*3/.test($('cdTiles').textContent) && /Unused\s*4/.test($('cdTiles').textContent), $('cdTiles').textContent);

// a preset fills the days field; create sends what the form holds
$('cdPresets').querySelector('[data-days="60"]').click();
ok('preset sets the days', $('cdDays').value==='60', $('cdDays').value);
$('cdNote').value='Alex';
$('cdCreate').click();
await new Promise(r=>setTimeout(r,200));
ok('CODE_CREATE carries days, note and an empty code', created.length===1 && created[0].days===60 && created[0].note==='Alex' && created[0].code==='', JSON.stringify(created));
ok('the new code is on top of the list', $('cdTable').querySelector('tbody tr').textContent.startsWith('NEWCODE22'), text());
ok('and is announced', /Created NEWCODE22 · 60 days/.test($('cdStatus').textContent), $('cdStatus').textContent);
ok('the form is cleared for the next one', $('cdNote').value==='', $('cdNote').value);

// out-of-range days never reach the server
$('cdDays').value='0'; $('cdCreate').click();
await new Promise(r=>setTimeout(r,100));
ok('zero days is refused in the page', created.length===1 && /1 to 999/.test($('cdStatus').textContent), $('cdStatus').textContent);

// a server refusal is shown, and nothing is added
refuse = true;
$('cdDays').value='30'; $('cdCode').value='friend2026'; $('cdCreate').click();
await new Promise(r=>setTimeout(r,200));
ok('a refusal is said beside the button', /already exists/.test($('cdStatus').textContent), $('cdStatus').textContent);
ok('and adds no row', $('cdTable').querySelectorAll('tbody tr').length===8, text());
ok('there is no delete or edit control', !/delete|revoke|edit/i.test($('cdTable').innerHTML), 'found one');
ok('no page errors', errors.length===0, errors.join(' | '));

console.log(out.join('\n'));
const failed = out.filter(l=>l.includes('FAIL')).length;
console.log(`\n${out.length-failed}/${out.length} passed`);
process.exit(failed?1:0);
