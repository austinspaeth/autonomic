<script lang="ts">
  import { pricing, priceLabel, APP_MARK_PATH } from '$lib/site';
  import FeatureSeo from '$lib/v2/FeatureSeo.svelte';
  import FeatureIcon from '$lib/v2/FeatureIcon.svelte';
  import Cite from '$lib/v2/Cite.svelte';
  import Sources from '$lib/v2/Sources.svelte';
  import { pickSources } from '$lib/v2/sources';
  // Cited in the Explainer, numbered in the order the <Cite> marks appear.
  const sources = pickSources(['thirunavukarasu2023']);
  const about = ['Postural orthostatic tachycardia syndrome', 'Long COVID', 'Myalgic encephalomyelitis/chronic fatigue syndrome'];
  const features = ['A one-page Autonomic Report for your doctor visit', 'A Stand Test Report with every test overlaid', 'A Medication and Activity Report against your HRV and resting heart rate', 'A Symptom Report, day by day, serious symptoms first', 'PDFs made on your phone, with nothing uploaded', 'AI health summaries, written by the AI you choose'];
  import FeatureHero from '$lib/v2/FeatureHero.svelte';
  import AiDemo from '$lib/v2/AiDemo.svelte';
  import ReviewStrip from '$lib/v2/ReviewStrip.svelte';
  import MidCta from '$lib/v2/MidCta.svelte';
  import QuestionGrid from '$lib/v2/QuestionGrid.svelte';
  import Explainer from '$lib/v2/Explainer.svelte';
  import Related from '$lib/v2/Related.svelte';
  import MoreFeatures from '$lib/v2/MoreFeatures.svelte';
  import PageCta from '$lib/v2/PageCta.svelte';
  import Faq from '$lib/v2/Faq.svelte';

  const path = '/features/doctor-reports/';
  const IMG = '/features/reports';
  const PILL = '<path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z" /><path d="m8.5 8.5 7 7" />';

  // The four doctor PDFs on the app's Reports tab (mobile/app/(tabs)/reports.tsx),
  // each drawn by the app's own builders (mobile/src/lib/report/) over the
  // sample journal. `pins` sit on the page image at x/y percent and are the
  // numbered callouts beside it, in the same order.
  type Pin = { x: number; y: number; t: string; d: string };
  type Report = { id: string; n: string; icon: 'brand' | 'stand' | 'pill' | 'journal'; tile: string; name: string; q: string; d: string; img: string; img2?: string; alt: string; chips: string[]; pins: Pin[] };
  const pdfs: Report[] = [
    {
      id: 'visit', n: '01', icon: 'brand', tile: 'One pager for doctor visit', name: 'Autonomic Report', q: 'What has changed since my last visit?',
      d: 'The one page a clinician can read before you finish sitting down. Ninety days of your numbers, summarised as measurements, never as grades.',
      img: 'visit', alt: 'A sample Autonomic Report: key findings, vitals table, stand test results, symptoms and medications on one page',
      chips: ['1 page', 'Last 90 days', 'Prints on Letter'],
      pins: [
        { x: 3.4, y: 12.4, t: 'Key findings', d: 'Up to five plain sentences: your stand test rise, how resting heart rate and HRV moved, what you started or stopped.' },
        { x: 3.4, y: 26, t: 'Vitals with a trend', d: 'Median, average, range and days measured for every vital you track, plus the last 30 days against the 30 before.' },
        { x: 80, y: 50, t: 'Stand tests against the reference', d: 'Each test as a bar beside the 30 bpm line, adjusted to 40 bpm for ages 12 to 19.' },
        { x: 3.4, y: 64.7, t: 'Serious symptoms first', d: 'Fainting, falls, chest pain, shortness of breath and near fainting are starred and listed before everything else.' }
      ]
    },
    {
      id: 'stand', n: '02', icon: 'stand', tile: 'Every test · HR rise and BP', name: 'Stand Test Report', q: 'Is my heart rate rise getting better?',
      d: 'The orthostatic workup a POTS specialist acts on. Every stand test you have recorded, drawn on one chart so a trend is something you can see.',
      img: 'stand', alt: 'A sample Stand Test Report: a chart of twelve stand tests overlaid, darkest for the latest, and a table of every test',
      chips: ['Every test', 'HR at 1, 3, 5 and 10 min', 'Blood pressure too'],
      pins: [
        { x: 3.4, y: 13.5, t: 'The summary strip', d: 'How many tests, the median lying and standing heart rate, the median rise and the latest one.' },
        { x: 3.4, y: 24, t: 'Every test, overlaid', d: 'Each curve is its rise above its own lying heart rate. The newest is in heavy ink, older tests fade with age.' },
        { x: 16, y: 32.4, t: 'The 30 bpm reference', d: 'A dashed line at the threshold for your age, so the chart reads without a legend.' },
        { x: 97, y: 50, t: 'Time over the line', d: 'Minute columns, peak, sustained rise and how long you spent standing at the reference or above it.' }
      ]
    },
    {
      id: 'meds', n: '03', icon: 'pill', tile: 'What changed, and what followed', name: 'Meds & Activities', q: 'Is the new medication actually working?',
      d: 'A timeline of every medication, supplement and activity, lined up under your RMSSD, SDNN and resting heart rate on one shared date axis. It runs to as many pages as it needs.',
      img: 'meds', img2: 'meds-3', alt: 'A sample Medication and Activity Report: HRV and resting heart rate charts above a timeline of medications and activities, with numbered change lines',
      chips: ['Several pages', 'Starts, stops, dose changes', 'Before and after'],
      pins: [
        { x: 97, y: 16.5, t: 'Numbered changes', d: 'Every start, stop and dose change is a dashed line through the charts, numbered to match its row in the table.' },
        { x: 3.4, y: 16, t: 'HRV and resting heart rate', d: 'Seven-day medians of your first baseline reading each morning, so one odd day does not move the line.' },
        { x: 3.4, y: 44.8, t: 'What was taken, day by day', d: 'Taken, not taken and days you did not log are three different marks. A blank is never read as a missed dose.' },
        { x: 3.4, y: 61.2, t: 'Activities, by minutes', d: 'One mark per day, its height the minutes you spent, so pacing changes show up beside the numbers.' }
      ]
    },
    {
      id: 'symptoms', n: '04', icon: 'journal', tile: 'Every symptom, day by day', name: 'Symptom Tracker Report', q: 'How often does this actually happen?',
      d: 'Every symptom you logged, laid out as days on a strip so a cluster, a fade or a monthly pattern is plain at a glance. Counted honestly: days with the symptom out of days you logged.',
      img: 'symptoms', alt: 'A sample Symptom Report: a box of five serious symptoms, a strip per symptom showing the days it was logged, and a table of severity',
      chips: ['Day by day', 'Worst severity', 'Last 30 vs prior 30'],
      pins: [
        { x: 3.4, y: 14, t: 'The serious five, always', d: 'Fainting, falls, chest pain, shortness of breath and near fainting, shown even at zero, with the last time each was logged.' },
        { x: 3.4, y: 25, t: 'When each one happened', d: 'A mark on every day the symptom was logged. Days you did not log are dotted, never counted as symptom free.' },
        { x: 53, y: 51.2, t: 'Severity, when you rated it', d: 'Days at each worst grade. A day you did not rate stays unrated rather than being counted as mild.' },
        { x: 72, y: 51.2, t: 'Last 30 against the 30 before', d: 'Only shown when both months hold enough logged days to compare.' }
      ]
    }
  ];

  // The rules every PDF is built to, from the report modules themselves.
  const rules = [
    { t: 'Measurements, never grades', d: 'A page for a clinician reports what was measured. Your app colours and scores stay in the app.' },
    { t: 'Unknown is blank, never zero', d: 'A day you did not log is an empty cell. Nothing is filled in, guessed or averaged over.' },
    { t: 'Absent, not empty', d: 'A section you never tracked is left off the page entirely, so every line on it is about you.' },
    { t: 'Correlations, not causes', d: 'Where a report shows what lined up with what, it says so in words, every time.' },
    { t: 'How it was measured', d: 'The footer says how HRV and the stand test were taken, so nobody mistakes a 5 minute reading for a Holter.' },
    { t: 'Made on your phone', d: 'No account, no upload, no server. The PDF is printed by your phone and kept in its own folder.' }
  ];

  // The AI Insights & Reports sheet (mobile/src/features/insights/AskAi.tsx),
  // also on the Reports tab: two reports and a data-only prompt.
  const reports = [
    { r: 'Medical summary for doctor', q: 'Can someone write this up for me?', d: 'A print-ready document with your numbers laid out in tables: trends, stand tests, symptoms, medications with their timing, and questions worth asking.' },
    { r: 'Full health report', q: 'Where do I actually stand?', d: 'Every area you track, each with its numbers, its trend and what to look at next. One report that answers:', list: ['What keeps coming before my crashes?', 'What sets me back?', 'What made my good days good?', 'Is sleep behind my bad mornings?', 'How is my POTS trending?'] },
    { r: 'Data for prompt', q: 'Can I ask my own question?', d: 'Just your numbers for today, the past week, month or year, with no instructions attached. Paste them in and ask the AI anything you like.' }
  ];
  const sections = ['HRV and heart rate trends', 'Stand tests and episodes', 'Blood pressure', 'Resting heart rate', 'Sleep', 'Symptoms and triggers', 'Medications and supplements, with timing', 'Pacing history', 'Bowel habits', 'Daily scores', 'Your cycle, if you track it', 'Your notes'];
  // The page's own sections, each as the question it answers.
  const answers = [
    { q: 'What has changed since my last visit?', a: 'A one-page Autonomic Report: findings, vitals, stand tests, symptoms and medications.', feature: 'Autonomic Report', href: '#visit' },
    { q: 'Is my heart rate rise getting better?', a: 'Every stand test you have taken, overlaid on one chart and tabled minute by minute.', feature: 'Stand Test Report', href: '#stand' },
    { q: 'Is the new medication working?', a: 'Your medications and activities on a timeline under your HRV and resting heart rate.', feature: 'Meds & Activities', href: '#meds' },
    { q: 'How often does this actually happen?', a: 'Every symptom as days on a strip, with the serious ones always first.', feature: 'Symptom Report', href: '#symptoms' },
    { q: 'Can an AI write it up for me?', a: 'Copy a prompt built from your journal into Claude, Gemini or ChatGPT.', feature: 'AI reports', href: '#ai-reports' },
    { q: 'Does my data go anywhere?', a: 'No. PDFs are made on your phone, and an AI prompt leaves only if you paste it.', feature: 'Private by design', href: '#privacy' }
  ];
  const faq = [
    { q: 'What reports can Autonomic make?', a: 'Four PDFs for your doctor, made on your phone: the Autonomic Report (a one-page visit summary of the last 90 days), the Stand Test Report (every stand test, overlaid and tabled), the Medication and Activity Report (what you took and did against your HRV and resting heart rate) and the Symptom Report (every symptom, day by day). The Reports tab also builds AI reports for Claude, Gemini or ChatGPT.' },
    { q: 'How do I share a report with my doctor?', a: 'Open the Reports tab and tap the report you want. When it is ready you can preview it, save it with Download, or send it with Share: print, email, AirDrop or a patient portal upload. Every report you make is kept under Past reports.' },
    { q: 'Is anything uploaded to make a PDF?', a: 'No. The page is built and printed by your phone from data stored on your phone. There is no account and no server involved, and the file stays on your device until you choose to send it.' },
    { q: 'Does the report tell my doctor whether my numbers are good or bad?', a: 'No, on purpose. The reports state measurements: medians, ranges, rises, counts. Interpreting them is your clinician’s job. The page also says how each measurement was taken, for example that HRV is a 5 minute morning reading rather than a 24 hour Holter value.' },
    { q: 'How do the AI reports work?', a: 'Open AI Insights & Reports and pick the medical summary, the full health report, or your data on its own. Autonomic assembles your logged data into a structured prompt on your phone. You copy it into Claude, Gemini or ChatGPT, and that model writes the report.' },
    { q: 'Are reports free?', a: `Making a report is part of Autonomic Pro, which is ${priceLabel(pricing.monthly)} a month or ${priceLabel(pricing.yearly)} a year. Every install starts with ${pricing.trialDays} days of Pro, with no card, so you can make one before your next appointment. Reports you have already made stay on your phone and open on every plan.` },
    { q: 'Is this medical advice?', a: 'No. Reports organise your data for a conversation with your clinician; they do not diagnose or treat. Where a report shows what lined up with what, those are associations, not causes, and an AI can be wrong. Never change a treatment because a report suggested it.' }
  ];
</script>

<FeatureSeo
  {sources}
  {about}
  {features}
  name="Reports"
  {path}
  {faq}
  title="Doctor Reports for POTS: Stand Test, Symptom & Visit PDFs | Autonomic"
  description="Four doctor-ready PDFs made on your phone: a one-page visit summary, every stand test overlaid, medications against your HRV, and symptoms day by day. Plus AI reports."
/>

<FeatureHero icon="report" badge="PRO" name="Reports" tagline="Doctor-ready PDFs from your own data.">
  <svelte:fragment slot="lead">Fifteen minutes is not long enough to describe six months. Autonomic turns your journal into clean, printable reports your doctor can read in two minutes, made on your phone with nothing uploaded. And when you want it in words, an AI report written by the assistant you already trust.</svelte:fragment>
  <div class="v2-arch tall photo rp-arch" style="--photo:url(/people/hero-doctor.webp);--pos:72% 40%" role="img" aria-label="A woman showing her phone to her doctor, with three sample Autonomic reports fanned in front">
    <div class="rp-fan" aria-hidden="true">
      <img class="rp-sheet f3" src="{IMG}/symptoms.webp" width="816" height="1056" alt="" />
      <img class="rp-sheet f2" src="{IMG}/stand.webp" width="816" height="1056" alt="" />
      <img class="rp-sheet f1" src="{IMG}/visit.webp" width="816" height="1056" alt="" />
    </div>
  </div>
</FeatureHero>

<section class="v2-sec tight">
  <div class="v2-wrap v2-g3">
    <div class="v2-stat"><b>4 PDFs</b><em>for your doctor</em><span>A one-page visit summary, every stand test, medications against your numbers, and every symptom day by day.</span></div>
    <div class="v2-stat"><b>0 uploads</b><em>made on your phone</em><span>Built and printed on the device. Download, print, email or AirDrop it, or just hand over the phone.</span></div>
    <div class="v2-stat"><b>Your AI</b><em>Claude, Gemini or ChatGPT</em><span>Want it in words? AI reports build a prompt from your journal for the assistant you already trust.</span></div>
  </div>
</section>

<ReviewStrip />

<QuestionGrid eyebrow="" tone="paper" title="The questions a report answers." sub="Tap a question to jump to the report that answers it." items={answers} />

<section class="v2-sec white rp-index-sec" id="pdfs">
  <div class="v2-wrap">
    <div class="v2-center">
      <p class="v2-eyebrow">For your doctor</p>
      <h2 class="v2-h2">Four reports. Real numbers. No scrolling through your phone.</h2>
      <p class="v2-sub">Open the Reports tab, tap one, and a few seconds later there is a PDF. Every one below is a real page, made by the app from a sample journal.</p>
    </div>
    <div class="rp-index">
      {#each pdfs as r}
        <a class="rp-card" href="#{r.id}">
          <span class="rp-card-art"><img src="{IMG}/{r.img}.webp" width="816" height="1056" alt="" loading="lazy" /></span>
          <span class="rp-card-row">
            <span class="rp-ico">
              {#if r.icon === 'brand'}<svg viewBox="0 0 651.59 348.34"><path d={APP_MARK_PATH} fill="#e03127" stroke="#e03127" stroke-width="9" /></svg>
              {:else if r.icon === 'pill'}<svg viewBox="0 0 24 24" fill="none" stroke="#e5432f" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">{@html PILL}</svg>
              {:else}<FeatureIcon name={r.icon} size={20} />{/if}
            </span>
            <span><b>{r.name}</b><small>{r.tile}</small></span>
          </span>
        </a>
      {/each}
    </div>
  </div>
</section>

{#each pdfs as r, i}
  <section class="v2-sec rp-show" class:white={i % 2 === 1} id={r.id}>
    <div class="v2-wrap rp-grid" class:rev={i % 2 === 1}>
      <div class="rp-copy">
        <div class="rp-head">
          <span class="rp-num">{r.n}</span>
          <span class="rp-ico lg">
            {#if r.icon === 'brand'}<svg viewBox="0 0 651.59 348.34"><path d={APP_MARK_PATH} fill="#e03127" stroke="#e03127" stroke-width="9" /></svg>
            {:else if r.icon === 'pill'}<svg viewBox="0 0 24 24" fill="none" stroke="#e5432f" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">{@html PILL}</svg>
            {:else}<FeatureIcon name={r.icon} size={24} />{/if}
          </span>
        </div>
        <h2 class="v2-h2 sm rp-name">{r.name}</h2>
        <p class="rp-q">“{r.q}”</p>
        <p class="v2-sub rp-d">{r.d}</p>
        <ol class="rp-pins">
          {#each r.pins as pin, k}<li><span class="rp-dot">{k + 1}</span><div><b>{pin.t}</b><span>{pin.d}</span></div></li>{/each}
        </ol>
        <div class="rp-chips">{#each r.chips as c}<span>{c}</span>{/each}</div>
      </div>
      <div class="rp-stage" class:two={!!r.img2}>
        {#if r.img2}<img class="rp-paper back" src="{IMG}/{r.img2}.webp" width="816" height="1056" alt="" loading="lazy" />{/if}
        <figure class="rp-paper front">
          <img src="{IMG}/{r.img}.webp" width="816" height="1056" alt={r.alt} loading="lazy" />
          {#each r.pins as pin, k}<span class="rp-pin" style="left:{pin.x}%;top:{pin.y}%" aria-hidden="true">{k + 1}</span>{/each}
        </figure>
        <span class="rp-sample">Sample journal</span>
      </div>
    </div>
  </section>
{/each}

<section class="v2-sec plum rp-rules-sec">
  <div class="v2-wrap">
    <div class="v2-center">
      <p class="v2-eyebrow on-dark">Built for a clinician’s two minutes</p>
      <h2 class="v2-h2 on-dark">Six rules every report keeps.</h2>
      <p class="v2-sub on-dark">The point of a report is that your doctor can trust it. So none of them dresses your data up.</p>
    </div>
    <div class="rp-rules">
      {#each rules as r, i}<div class="rp-rule"><small>{String(i + 1).padStart(2, '0')}</small><b>{r.t}</b><span>{r.d}</span></div>{/each}
    </div>
  </div>
</section>

<section class="v2-sec rp-how-sec">
  <div class="v2-wrap">
    <div class="v2-center"><h2 class="v2-h2">Tap, and it is in your hand.</h2><p class="v2-sub">Three steps between your journal and the page on your doctor’s desk.</p></div>
    <div class="rp-how">
      <div><span class="rp-step">1</span><b>Open Reports</b><span>The Reports tab sits beside Journal, Progress and Insights. Pick the report that fits the visit.</span></div>
      <div><span class="rp-step">2</span><b>Your phone makes the PDF</b><span>Built from your own log, in a few seconds, without your data going anywhere.</span></div>
      <div><span class="rp-step">3</span><b>Download, share or print</b><span>Save it to Files, email it, AirDrop it, upload it to a patient portal, or hand over the phone. Past reports stay listed.</span></div>
    </div>
  </div>
</section>

<section class="v2-sec white" id="ai-reports">
  <div class="v2-wrap">
    <div class="v2-center"><p class="v2-eyebrow">AI reports</p><h2 class="v2-h2">When you want it in words, ask your AI.</h2><p class="v2-sub">Open AI Insights &amp; Reports and pick one. Each builds a prompt on your phone that you copy into Claude, Gemini or ChatGPT.</p></div>
    <div class="v2-g3">
      {#each reports as r}<div class="v2-devcard"><i>{r.r}</i><b>“{r.q}”</b><span>{r.d}</span>{#if r.list}<ul class="dr-list">{#each r.list as l}<li>{l}</li>{/each}</ul>{/if}</div>{/each}
    </div>
  </div>
</section>

<section class="v2-sec" id="sections">
  <div class="v2-wrap v2-split wide">
    <div>
      <h2 class="v2-h2">Everything you logged, none of the scrolling.</h2>
      <p class="v2-sub">The prompt carries the sections your clinician would ask about, with the real numbers, and leaves out whatever you never tracked rather than guessing.</p>
    </div>
    <div class="v2-tags">{#each sections as s}<span>{s}</span>{/each}</div>
  </div>
</section>

<AiDemo />

<MidCta title="Make your first report free for {pricing.trialDays} days." sub="No card, no account. Your journal only leaves your phone if you send it." />

<section class="v2-sec" id="privacy">
  <div class="v2-wrap">
    <div class="v2-trust-card">
      <span class="v2-trust-lock" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /><circle cx="12" cy="15.5" r="1.3" /></svg></span>
      <h2 class="v2-h2 sm">Your journal only leaves your phone if you send it.</h2>
      <p class="v2-sub">Every PDF and every prompt is made on your phone, from data stored on your phone. Where it goes next is your decision, every time.</p>
      <div class="v2-ledger">
        <div class="v2-ledger-col stays">
          <b><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2.5" width="12" height="19" rx="3" /><path d="M10.5 18.5h3" /></svg>Stays on your phone</b>
          <ul>
            <li>Your whole journal, readings and symptoms</li>
            <li>Every PDF, made and kept here</li>
            <li>The AI prompt, written and assembled here</li>
          </ul>
        </div>
        <div class="v2-ledger-col sends">
          <b><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>Only if you choose</b>
          <ul>
            <li><strong>A report</strong>, when you share, print or send it</li>
            <li><strong>The prompt text</strong>, when you paste it into the AI you pick</li>
          </ul>
        </div>
      </div>
      <a class="v2-link" href="/privacy-policy/">Read the privacy policy →</a>
    </div>
  </div>
</section>

<Explainer tone="white" id="appointment" title="How to make a fifteen-minute appointment count.">
  <div class="v2-facts" slot="aside">
    <small>Your appointment, at a glance</small>
    <dl>
      <div><dt>Bring</dt><dd>The Autonomic Report</dd></div>
      <div><dt>For POTS</dt><dd>The Stand Test Report</dd></div>
      <div><dt>New medication</dt><dd>Meds &amp; Activities</dd></div>
      <div><dt>Own question</dt><dd>Data for prompt</dd></div>
    </dl>
    <a href="/insights/recovery/turn-your-data-into-a-doctor-conversation/">Turn data into a conversation →</a>
  </div>
  <p>Clinicians get a few minutes, you get nervous, and months of nuance collapse into “I’ve been tired.” That is nobody’s fault. A short visit is built for a snapshot, and what you live with is a pattern. It is also why so many people with <a href="/conditions/pots/">POTS</a>, <a href="/conditions/long-covid/">long COVID</a> and <a href="/conditions/me-cfs/">ME/CFS</a> hear that <a href="/insights/pots/normal-test-results-but-still-sick/">their tests look normal</a> while they feel anything but.</p>
  <h3>What a clinician can actually use</h3>
  <ul>
    <li><strong>Trends, not adjectives.</strong> “My resting heart rate is up nine beats since August” gives a clinician something to work with. “I feel worse” does not.</li>
    <li><strong>Repeated measurements.</strong> One stand test in a clinic is a snapshot. Twelve at home, on one chart, is a pattern.</li>
    <li><strong>What you tried, and when.</strong> Salt, compression, a supplement, a medication change, with dates. Your data shows what lined up with what; your clinician judges what it means.</li>
    <li><strong>Two or three specific questions.</strong> A visit that ends on your questions is a visit that answered them.</li>
  </ul>
  <h3>Using Autonomic before your visit</h3>
  <ol>
    <li>Open the Reports tab and make the Autonomic Report. It is the one page to hand over first.</li>
    <li>Add the report that fits the visit: the Stand Test Report for a POTS workup, Meds &amp; Activities when a treatment changed, the Symptom Report when the question is how often.</li>
    <li>Download or share them before you leave home, or print them. They stay under Past reports either way.</li>
    <li>For one specific question, use Data for prompt with the past month and ask your AI. Check what comes back against your journal.</li>
  </ol>
  <h3>What AI is good at, and what it is not</h3>
  <p>An AI is very good at turning weeks of numbers into a page someone can read in two minutes. It is not your clinician. It can misread a pattern or sound more certain than the data allows<Cite n={1} />, which is why the PDFs report your measurements as they are, and why the numbers in an AI prompt come straight from your journal where you can check every one. Treat any report as a starting point for the conversation, never as a reason to start, stop or change a treatment.</p>
  <div class="v2-note"><span>Not medical advice. Reports organise your data for a conversation with your clinician. They do not diagnose or treat.</span></div>
  <Sources items={sources} />
</Explainer>

<Faq title="Report questions, answered" items={faq} />

<Related
  eyebrow=""
  title="About your appointment"
  hub={{ label: 'All recovery articles', href: '/insights/recovery/' }}
  items={[
    { q: 'How do I turn my data into a conversation?', slug: 'turn-your-data-into-a-doctor-conversation' },
    { q: 'What if my tests keep coming back normal?', slug: 'normal-test-results-but-still-sick' },
    { q: 'What do autonomic function tests involve?', slug: 'autonomic-function-tests-what-to-expect' },
    { q: 'How is POTS diagnosed?', slug: 'how-pots-is-diagnosed' }
  ]}
/>
<MoreFeatures current="doctor-reports" />
<PageCta title="Walk into your next appointment with evidence." sub="{pricing.trialDays} days of Pro free. No card, no account." />

<style>
  .dr-list { margin: 10px 0 0; padding-left: 18px; color: var(--mute); font-size: 15px; line-height: 1.6; }
  .v2-devcard b { color: #5c1f92; }

  /* Hero: three real pages fanned over the photo arch, where other feature
     pages stand a phone. */
  .rp-arch { overflow: visible; }
  .rp-fan { position: absolute; left: -14%; bottom: 26px; width: 74%; aspect-ratio: 816 / 1056; }
  .rp-sheet { position: absolute; inset: 0; width: 100%; height: auto; border-radius: 6px; background: #fff; box-shadow: 0 1px 0 rgba(35,31,40,.06), 0 30px 60px -18px rgba(20,14,26,.45); transform-origin: 50% 100%; }
  .rp-sheet.f3 { transform: translate(34%, -10%) rotate(9deg) scale(.86); filter: brightness(.97); }
  .rp-sheet.f2 { transform: translate(17%, -4%) rotate(4deg) scale(.93); filter: brightness(.985); }
  .rp-sheet.f1 { transform: rotate(-3deg); }

  /* The index: four tiles, each a cropped page. */
  .rp-index { display: grid; grid-template-columns: repeat(4, 1fr); gap: 18px; }
  .rp-card { display: flex; flex-direction: column; background: var(--paper); border-radius: 24px; padding: 18px; color: var(--ink); text-decoration: none; transition: transform .25s, box-shadow .25s; }
  .rp-card:hover { transform: translateY(-4px); box-shadow: 0 24px 50px -28px rgba(35,31,40,.4); }
  .rp-card-art { display: block; height: 210px; overflow: hidden; border-radius: 10px 10px 4px 4px; background: #fff; box-shadow: 0 0 0 1px #e6e0e4; position: relative; }
  .rp-card-art::after { content: ''; position: absolute; inset: auto 0 0; height: 60px; background: linear-gradient(rgba(255,255,255,0), #fff); }
  .rp-card-art img { width: 100%; height: auto; display: block; }
  .rp-card-row { display: flex; gap: 12px; align-items: center; margin-top: 16px; }
  .rp-card-row b { display: block; font-size: 16.5px; font-weight: 800; letter-spacing: -.01em; }
  .rp-card-row small { display: block; color: var(--mute); font-size: 13.5px; margin-top: 2px; }
  .rp-ico { flex: none; width: 42px; height: 42px; border-radius: 12px; background: #fff; display: inline-flex; align-items: center; justify-content: center; box-shadow: 0 0 0 1px #ebe6ea; }
  .rp-ico svg { width: 20px; height: 20px; }
  .rp-ico svg[viewBox^="0 0 651"] { width: 26px; height: 14px; }
  .rp-ico.lg { width: 52px; height: 52px; border-radius: 15px; }
  .rp-ico.lg svg { width: 24px; height: 24px; }
  .rp-ico.lg svg[viewBox^="0 0 651"] { width: 32px; height: 17px; }

  /* One showcase per report, alternating sides. */
  .rp-grid { display: grid; grid-template-columns: minmax(0, .9fr) minmax(0, 1.1fr); gap: 72px; align-items: center; }
  .rp-grid.rev > .rp-copy { order: 2; }
  .rp-head { display: flex; align-items: center; gap: 14px; margin-bottom: 18px; }
  .rp-num { font: 800 15px/1 ui-monospace, Menlo, monospace; color: var(--red); letter-spacing: .08em; }
  .rp-name { margin: 0; }
  .rp-q { color: var(--red); font-size: 21px; font-weight: 800; letter-spacing: -.015em; margin: 10px 0 0; }
  .rp-d { margin-top: 12px; }
  .rp-pins { list-style: none; padding: 0; margin: 28px 0 0; display: grid; gap: 16px; }
  .rp-pins li { display: flex; gap: 14px; align-items: flex-start; }
  .rp-pins b { display: block; font-size: 16px; font-weight: 800; }
  .rp-pins li span:not(.rp-dot) { display: block; color: var(--mute); font-size: 15px; line-height: 1.5; margin-top: 2px; }
  .rp-dot, .rp-pin { flex: none; width: 26px; height: 26px; border-radius: 50%; background: var(--red); color: #fff; font-size: 13px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; }
  .rp-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 26px; }
  .rp-chips span { background: var(--lilac); color: var(--plum); border-radius: 999px; padding: 7px 14px; font-size: 13.5px; font-weight: 800; }
  .rp-show.white .rp-chips span { background: var(--paper); }

  .rp-stage { position: relative; padding: 28px 18px 40px; }
  .rp-stage::before { content: ''; position: absolute; inset: 0 4% 6%; border-radius: 200px 200px 30px 30px; background: var(--lilac); }
  .rp-show.white .rp-stage::before { background: var(--paper); }
  .rp-paper { position: relative; margin: 0 auto; width: 86%; border-radius: 6px; background: #fff; box-shadow: 0 1px 0 rgba(35,31,40,.05), 0 40px 70px -30px rgba(35,31,40,.45); transition: transform .35s; }
  .rp-paper img { display: block; width: 100%; height: auto; border-radius: 6px; }
  .rp-paper.front { transform: rotate(-1.2deg); }
  .rp-grid.rev .rp-paper.front { transform: rotate(1.2deg); }
  .rp-stage:hover .rp-paper.front { transform: rotate(0) translateY(-4px); }
  .rp-stage.two .rp-paper.front { width: 74%; margin-left: 2%; }
  .rp-paper.back { position: absolute; top: 3%; right: 2%; width: 56%; height: auto; transform: rotate(6deg); }
  .rp-pin { position: absolute; transform: translate(-50%, -50%); box-shadow: 0 0 0 4px rgba(229,67,47,.18), 0 6px 14px -4px rgba(229,67,47,.6); }
  .rp-sample { position: absolute; left: 50%; bottom: 6px; transform: translateX(-50%); font-size: 12px; font-weight: 700; color: var(--mute); letter-spacing: .04em; text-transform: uppercase; }

  /* The rules, on plum. */
  .rp-rules { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
  .rp-rule { background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.1); border-radius: 22px; padding: 24px; }
  .rp-rule small { display: block; font: 800 13px/1 ui-monospace, Menlo, monospace; color: #ff8c7d; letter-spacing: .08em; margin-bottom: 14px; }
  .rp-rule b { display: block; color: #fff; font-size: 19px; font-weight: 800; letter-spacing: -.015em; }
  .rp-rule span { display: block; color: #cbbfd3; font-size: 15px; line-height: 1.5; margin-top: 6px; }

  .rp-how { display: grid; grid-template-columns: repeat(3, 1fr); gap: 18px; counter-reset: s; }
  .rp-how > div { background: #fff; border-radius: 24px; padding: 26px; position: relative; }
  .rp-how > div b { display: block; font-size: 20px; font-weight: 800; letter-spacing: -.02em; margin: 14px 0 6px; }
  .rp-how > div > span:not(.rp-step) { color: var(--mute); font-size: 15px; line-height: 1.5; }
  .rp-step { width: 40px; height: 40px; border-radius: 12px; background: var(--ink); color: #fff; font-weight: 800; font-size: 17px; display: inline-flex; align-items: center; justify-content: center; }

  @media (max-width: 960px) {
    .rp-index { grid-template-columns: repeat(2, 1fr); }
    .rp-grid { grid-template-columns: 1fr; gap: 40px; }
    .rp-grid.rev > .rp-copy { order: 0; }
    .rp-rules, .rp-how { grid-template-columns: 1fr; }
    .rp-fan { left: 4%; width: 66%; }
  }
  @media (max-width: 620px) {
    .rp-index { grid-template-columns: 1fr 1fr; gap: 12px; }
    .rp-card { padding: 12px; border-radius: 18px; }
    .rp-card-art { height: 150px; }
    .rp-card-row .rp-ico { display: none; }
    .rp-pin { width: 20px; height: 20px; font-size: 11px; }
    .rp-fan { width: 70%; }
  }
</style>
