/**
 * The customer-facing release log — what the "What's new" card shows.
 *
 * This is deliberately NOT the repo's CHANGELOG.md. That file is the engineering
 * record: it names files, thresholds and platform quirks, and it carries patch
 * releases. This one is product copy, written for someone who opened the app and
 * wants to know what changed for them. Keep it short, plain and benefit-first,
 * and follow the app's copy rules (no em dashes).
 *
 * Only x.x releases live here. A 1.22.0 → 1.22.1 bug fix never raises the pill,
 * so it never needs an entry; fold anything worth saying into the next minor.
 *
 * WHAT GOES IN IS OPT-IN, NOT OPT-OUT. This file is not a filtered view of
 * CHANGELOG.md and must never be generated from it. Austin names the changes
 * worth announcing when a version is cut; nothing else is added, however
 * significant it was to build. Plumbing a user cannot see or act on (support
 * dumps, error logs, build config, refactors, dependency bumps) is invisible
 * here by default even when it dominated the release. If a release has one
 * thing worth telling people, it gets one bullet. CHANGELOG.md stays complete
 * and is where the rest lives.
 *
 * Maintaining it: when `version` in app.json crosses to a new x.x, add an entry
 * at the TOP whose `version` is that minor ("1.23") and whose `date` is the day
 * of the bump. The list is rendered in array order, so newest stays first, and
 * the pill keys off the entry matching the running build's minor version. A
 * build with no entry shows no pill.
 */

import { GARMIN_RELEASED } from './watch/release';

export interface Release {
  /** Minor version only, e.g. "1.22" — patch releases share their minor's notes. */
  version: string;
  /** The day the version was cut, `YYYY-MM-DD`. */
  date: string;
  /** Bullets, in the order they should read. */
  notes: string[];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-08-05" → "Aug 5, 2026". Split by hand rather than via `new Date`,
 *  which reads a bare date as UTC midnight and lands on the previous day for
 *  anyone west of Greenwich. */
export function fmtReleaseDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d || m < 1 || m > 12) return '';
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}

export const RELEASES: Release[] = [
  {
    version: '2.4',
    date: '2026-12-13',
    notes: [
      'NEW Experiments: track something you do, like coffee or a late dinner, by checking it off on the days it happens. Over time we\u2019ll show you whether it tends to help or hurt how you feel.',
      'A smaller app that runs faster, with smoother scrolling and logging in your Journal.',
    ],
  },
  {
    version: '2.3',
    date: '2026-12-09',
    notes: [
      'NEW: a Reports view. Reports are generated right on your phone, ready to share with your doctor or to review yourself.',
      'The AI report prompts have moved to the Reports tab too.',
      'NEW: track your salt. Tap a shaker for every 500 mg, set a daily goal, add it to your clean-day protocol, and see how it links to your symptoms and HRV in Insights.',
      'Updates to the look and feel across the app.',
      'Bug fixes and performance improvements throughout the app.',
    ],
  },
  {
    version: '2.2',
    date: '2026-12-02',
    notes: [
      'Have a heart rate your doctor gave you for pacing? Set it as your exertion line in Profile, and the pacing budget will use it.',
      'A gentle tone now plays when an HRV reading or stand test finishes, so you know without looking.',
      'Stand tests with a strap can now include blood pressure: lying down, then at 5 and 10 minutes standing.',
      'A festive Christmas theme, through December 25.',
    ],
  },
  {
    version: '2.1',
    date: '2026-11-25',
    notes: [
      'Made for the folding iPhone. Closed, your tabs sit in a slim rail beside the camera. Open in landscape, a sidebar keeps today\u2019s score and your pacing in view.',
      'Fixed background updates on iPhone, so Apple Health syncing, pacing alerts and your widgets keep working while the app is closed.',
      'Bug fixes and performance improvements throughout the app.',
    ],
  },
  {
    version: '2.0',
    date: '2026-11-15',
    notes: [
      'Bug fixes and performance improvements throughout the app.',
      'If you sleep with a CPAP, you can now say so in Settings, Profile. Brief wake-ups from adjusting your mask will no longer lower your sleep grade or your score.',
    ],
  },
  {
    version: '1.40',
    date: '2026-11-09',
    notes: [
      'The lowest daily grade is now called Severe instead of Crash. Plenty of people live with an unusually low HRV every day, and that is not a crash. Crash warnings still use the word for an actual slide.',
      'Your HRV grades are now based on clinical data for your age and sex, when your profile has a birthday. An improvement to the model behind your grades.',
      'Fixed a number of bugs and made the app faster throughout.',
    ],
  },
  {
    version: '1.39',
    date: '2026-11-05',
    notes: [
      'NEW: Import what you already log in Apple Health. The symptoms you log there now come into your journal, and on iOS 26 so do the doses from the Health app\u2019s own medication list. Turn it on under Settings, Apple Health. No more logging the same thing twice.',
      'Bug fixes and improvements suggested by people reaching out. Thank you!',
    ],
  },
  {
    version: '1.38',
    date: '2026-10-26',
    notes: [
      'NEW - Cycle impact tracking. Log your period or bring your history in from Apple Health or Health Connect, and see how your cycle moves your RMSSD, heart rate, symptoms and score. Your scores and warnings now account for it too.',
    ],
  },
  {
    version: '1.37',
    date: '2026-10-24',
    notes: [
      'Your HRV readings now sync reliably to Apple Health and Health Connect, so the other apps you use can see them too.',
      'Adding and editing your own activity types is now simpler.',
      'Not sure which bowel movement type to pick? Tap the new ? on the form for a quick guide.',
      'Various bug fixes and performance improvements.',
    ],
  },
  {
    version: '1.36',
    date: '2026-10-22',
    notes: [
      'Fixed fragmented sleep on Android: nights split into pieces are now stitched back together.',
      'Interrupted Apple Watch readings are now stitched back together, so you get every metric, including power.',
      'Polar 360 and other Polar optical bands now work for HRV readings.',
    ],
  },
  {
    version: '1.35',
    date: '2026-10-14',
    notes: [
      'NEW: Apple Watch complications for your pacing budget and Autonomic score.',
      'Improved the algorithm behind your Autonomic score.',
      'Smoother, more reliable imports from Apple Health and Health Connect.',
      'Better scrolling performance, plus bug fixes.',
    ],
  },
  {
    version: '1.33',
    date: '2026-10-11',
    notes: [
      'NEW: Enter a POTS stand test or episode by hand, with a guided walkthrough. No strap or watch needed.',
      'Choose imperial or metric units in your Profile.',
      'Insights now compares your best weeks with your hardest ones.',
      'Triggers can carry a time and a note.',
      'Easier input fields throughout the app.',
      'Camera reading improvements.',
      'And many smaller changes based on your feedback. Thank you!',
    ],
  },
  {
    version: '1.32',
    date: '2026-10-01',
    notes: [
      'Improvements to the Garmin experience.',
    ],
  },
  {
    version: '1.31',
    date: '2026-09-27',
    notes: [
      'NEW: The Dysautonomia Awareness giveaway. October is Dysautonomia Awareness Month, and every day you take an HRV reading earns an entry, up to 10. Sign up from the card on your Journal. No purchase necessary, and no health data is shared.',
      'Various bug fixes and performance improvements.',
    ],
  },
  {
    version: '1.30',
    date: '2026-09-25',
    notes: [
      'Baseline and training readings are now separate. Your morning baseline shapes your Outlook and pacing budget, and the app now prompts you for it each morning.',
      'Better camera readings: clearer guidance while you measure, and plain feedback on what was used and why.',
      'Insights is easier to read, with cleaner cards and findings you can tap to see the evidence.',
    ],
  },
  {
    version: '1.29',
    date: '2026-09-18',
    notes: [
      'Your pacing budget pauses itself on a genuinely bad day, and you can unpause it whenever you want to see it anyway. It also no longer stays paused just because your usual days run low.',
      'Your health data now imports itself. No more approving each item. Tap the pill to see what was added, and remove anything you did not want.',
      'NEW: Barometric pressure. Your phone can now track air pressure, and if low pressure days affect you, Insights will show you how.',
    ],
  },
  {
    version: '1.28',
    date: '2026-09-09',
    notes: [
      'NEW FEATURE: Pacing budget. Your readings set a daily budget in minutes of effort. It counts what really costs you, from workouts to time on your feet, shows where you stand on your Outlook card, and learns your limits.',
      'A number of performance and UI improvements.',
    ],
  },
  {
    version: '1.27',
    date: '2026-09-08',
    notes: [
      'A redesigned Autonomic Outlook card. Your score now shows how it is trending against your own recent days, with the details that matter most on the card itself.',
      // Spread rather than commented out, for the reason the 1.26 bullet below
      // gives: the flag is the one switch that pulls every Garmin surface, and
      // the release note must come back with them.
      ...(GARMIN_RELEASED
        ? ['Expanded Garmin watch support. The companion app now runs on a much wider range of Garmin watches.']
        : []),
      // Device-neutral on purpose. The captures run on a watch or a strap on
      // iPhone and on a strap on Android, so naming the hardware here would be
      // wrong on one of the two stores.
      'POTS stand tests and episode captures are now part of the free plan. Take a reading whenever you need one. Reading the graded result stays part of Pro.',
      'A number of bug fixes and performance improvements.',
    ],
  },
  {
    version: '1.26',
    date: '2026-08-27',
    notes: [
      // Announced only once the watch app it points at can actually be
      // installed. Held rather than deleted, and spread rather than commented
      // out, so flipping GARMIN_RELEASED restores the bullet in its own place —
      // the card is the loudest Garmin surface in the app and it would be the
      // easiest one to forget to write again.
      ...(GARMIN_RELEASED
        ? ['NEW - Garmin watch support added! Take an HRV reading on your Garmin and it lands in your journal when it finishes.']
        : []),
      'A more streamlined onboarding process, plus other interface and performance improvements.',
    ],
  },
  {
    version: '1.25',
    date: '2026-08-19',
    notes: [
      'A new HRV reading view. Live heart rate, beat-to-beat and SDNN as the reading runs, with signal quality on screen so you know it is working.',
      'You can now minimize a reading. It keeps running in the background while you use your journal, and picks up where it left off.',
      'The app watches your readings and workouts for early warning signs and tells you when a crash may be coming.',
      'Better Insights. Stronger correlations across what you track, and a new card for what is not moving the needle at all.',
      'Plus minor fixes and interface improvements throughout the app.',
    ],
  },
  {
    version: '1.24',
    date: '2026-08-11',
    notes: [
      'NEW FEATURE: Insights. A real analysis of your own log rather than a set of AI prompts. It finds what changed and what is linked to what across everything you track, rates its confidence in each finding, and leaves out anything it is unsure of. It all runs on your device, and the AI reports are still there under Ask AI.',
      'NEW FEATURE: Sleep reports. Tapping the sleep card opens the whole night: why it graded the way it did, your heart rate and breathing through the night, when each stage happened, and how your schedule and hours compare with your recent nights.',
      'Your Journal now points out real improvements as they happen, like a lower resting heart rate or steadier sleep, and takes you straight to the chart behind it.',
      'Every metric explains itself. Tap the "?" on any card for what it is in plain terms and what it means for you.',
    ],
  },
  {
    version: '1.23',
    date: '2026-08-10',
    notes: [
      'The app now tells you what changed in each new version. This card is it, and it is always here under Settings.',
      'Small refinements to the reading cards.',
    ],
  },
  {
    version: '1.22',
    date: '2026-08-05',
    notes: [
      'Imported workouts now offer a recovery card the first time you open them, so you can log your heart rate one minute after stopping while it still means something.',
      'Your water goal is editable straight from the water drawer, and the same goal is used everywhere.',
      'Analysis readouts follow the chart you are looking at, so the number on the card matches the point you tapped.',
    ],
  },
  {
    version: '1.21',
    date: '2026-07-30',
    notes: [
      'Camera readings start reliably again, including the second and every later time you use a saved layout.',
      'A camera that cannot start now tells you why instead of sitting on a black circle, and falls back to a simpler setting rather than giving up.',
      'Bluetooth scans explain themselves. Bluetooth off, permission denied or no radio at all each say so, instead of quietly finding nothing.',
    ],
  },
  {
    version: '1.20',
    date: '2026-07-30',
    notes: [
      'Health imports no longer double up when two sources recorded the same reading.',
      'Analysis readouts say which period they describe, so a value reads as a sentence at every zoom level.',
    ],
  },
  {
    version: '1.19',
    date: '2026-07-28',
    notes: [
      'Imported HRV only counts when it carries four or more minutes of real beat-to-beat data. Passive one-minute watch samples no longer drag your averages around. Nothing is deleted, it just stops counting.',
      'Delete an imported entry and it stays gone. The import pill will never offer that sample again.',
      'Sleep hours follow the times you enter, so correcting bed or wake time updates the night.',
      'POTS episodes chart the biggest rise from your pre-episode baseline, matching how the entry is graded.',
      'Medication dose fields accept units like "400mg" or "1 scoop".',
    ],
  },
  {
    version: '1.18',
    date: '2026-07-26',
    notes: [
      'Connecting Health can now bring in a full year of history: sleep nights with stages, workouts with their heart-rate trace, readings and medications, with live progress as it runs.',
      'Add a note to an HRV or POTS result right on the keep-or-discard screen.',
      'Apple Watch heart-rate monitor gains Night mode and Low Power mode.',
      'Smoother range switching on Progress.',
    ],
  },
  {
    version: '1.17',
    date: '2026-07-25',
    notes: [
      'A quiet pill now offers new Apple Health or Health Connect data the journal does not already have, grouped into Sleep, Readings, Exercise and Medications.',
      'Pull down on the Journal to check for new health data on demand.',
      'New multi-select sheet for medications, symptoms and triggers: search or create, tick several, log them in one tap.',
    ],
  },
  {
    version: '1.16',
    date: '2026-07-22',
    notes: [
      'Camera HRV is trustworthy. Beats found while the signal does not read as a pulse are discarded, long artifact bursts are caught, and metrics no longer reason across dropouts. Strap, watch and ECG results are unchanged.',
      'Heart-rate zones for workouts, and HRV pulled out of workouts imported from Health.',
      'Per-reading, per-workout and per-event AI insights.',
      'Reworked HRV setup flow.',
    ],
  },
  {
    version: '1.15',
    date: '2026-07-18',
    notes: [
      'The watch app no longer bounces back to the clock face after an interrupted session.',
      'A five-minute rolling heart-rate chart one swipe left of the watch readout.',
    ],
  },
  {
    version: '1.14',
    date: '2026-07-17',
    notes: [
      'Milestones gained SDNN, cumulative exercise, protocol adherence and hydration groups, with longer streak tiers.',
      'HRV Progress: a pooled average across sources by default, plus a compare overlay.',
      'Day summary now shows what would raise confidence in your score.',
    ],
  },
  {
    version: '1.13',
    date: '2026-07-16',
    notes: [
      '"Take an HRV reading" joins the clean-day protocol.',
      'A large Score and Daily Protocol widget on Android.',
      'Reworked Analysis tab and day summary.',
    ],
  },
  {
    version: '1.12',
    date: '2026-07-16',
    notes: [
      'Home-screen widgets on both platforms, including a start-HRV shortcut.',
      'A crash warning notification alongside the morning reminder.',
    ],
  },
  {
    version: '1.11',
    date: '2026-07-15',
    notes: [
      'Progress and Insights show a sample month until you have data of your own, so you can see what they become. The Journal never shows fake entries.',
      'Morning reminder.',
      'Clean-day protocol editor.',
    ],
  },
  {
    version: '1.10',
    date: '2026-07-15',
    notes: [
      'Richer AI reports and tappable metric charts.',
      'A perfect 100 day score is now reachable.',
    ],
  },
  {
    version: '1.9',
    date: '2026-07-14',
    notes: [
      'The app is free to use, with a seven-day trial of everything and a subscription for the rest.',
      'Phone-camera HRV capture with a guided setup flow.',
    ],
  },
  {
    version: '1.8',
    date: '2026-07-13',
    notes: [
      'Android is a first-class platform: Health Connect, camera HRV and Google Play billing.',
    ],
  },
  {
    version: '1.7',
    date: '2026-07-13',
    notes: [
      'A much bigger type catalog: more workout types, and far more POTS, long-COVID and MCAS symptoms and triggers.',
      'Types are alphabetized, with the "Other" options last.',
    ],
  },
  {
    version: '1.6',
    date: '2026-07-13',
    notes: ['Clearer, less clinical wording throughout the app.'],
  },
  {
    version: '1.5',
    date: '2026-07-12',
    notes: [
      'POTS Episode capture on the watch: stairs, sit-to-stand and lay-to-stand, with a complication shortcut.',
    ],
  },
  {
    version: '1.4',
    date: '2026-07-12',
    notes: [
      'Apple Watch companion: live heart-rate monitor and a guided POTS stand test.',
      'Milestones filtering and a completed-today card.',
    ],
  },
  {
    version: '1.3',
    date: '2026-07-11',
    notes: [
      'Sleep stage summaries from Health, and local reminders.',
      'Faster saves and on-device backups.',
    ],
  },
  {
    version: '1.2',
    date: '2026-07-11',
    notes: ['Refinements across HRV, scoring and health syncing.'],
  },
  {
    version: '1.1',
    date: '2026-07-10',
    notes: ['Phone-camera HRV capture as a third signal source, alongside straps and the watch.'],
  },
];

/** "1.22.3" → "1.22". Anything unparseable comes back unchanged. */
export function minorOf(version: string): string {
  const m = /^(\d+)\.(\d+)/.exec(version.trim());
  return m ? `${m[1]}.${m[2]}` : version.trim();
}

/** The release notes for a running build, matched on its minor version. */
export function releaseFor(version: string, releases: Release[] = RELEASES): Release | null {
  const minor = minorOf(version);
  return releases.find((r) => minorOf(r.version) === minor) ?? null;
}

/**
 * Whether the pill should offer this build's notes.
 *
 * `seenMinor` is what the user has already been shown or dismissed (null when
 * nothing has been recorded yet). `onboarded` keeps a fresh install quiet: a
 * first-run user has nothing to catch up on, and the seen flag is stamped for
 * them instead (see markWhatsNewSeen in ./whatsNewSeen).
 */
export function shouldOfferWhatsNew(
  version: string,
  seenMinor: string | null,
  onboarded: boolean,
  releases: Release[] = RELEASES,
): boolean {
  if (!onboarded) return false;
  if (!releaseFor(version, releases)) return false;
  return minorOf(version) !== seenMinor;
}
