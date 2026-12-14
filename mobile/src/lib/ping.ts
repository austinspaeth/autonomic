/**
 * Cohort ping — the pure half. The stateful side (flags, network, lifecycle)
 * lives in src/store/ping.ts; this module is just the wire format and the
 * once-per-day rule, so jest can pin them.
 *
 * The app sends exactly two facts: the day this install first ran, and which
 * of the two stores it came from. The server stamps the day the request
 * arrives, and (cohort day, arrival day) is a retention matrix. No identifier
 * is involved anywhere — see the header of src/store/ping.ts for what that
 * costs and buys.
 *
 * The activation ping carries one more letter — which sensor took the reading —
 * because "did they ever get a first reading" and "with what" are the same
 * question: a cohort that activates only on the camera is a different product
 * problem from one that never activates at all.
 *
 * CAPTURE IS TWO PINGS, NOT ONE: `/cap` when a reading STARTS and `/hrv` when
 * one COMPLETES. They are separate routes rather than one route with a phase
 * letter because they answer different questions and are read against different
 * denominators, and because a route is the one distinction no consumer can
 * accidentally pool away.
 *
 * The pair exists because the interesting failure is invisible to either one
 * alone. A five-minute reading is a long time to sit still, and somebody who
 * starts one and walks away has told us something specific — the sensor would
 * not pair, the breathing pace was wrong, the session was too long, the phone
 * rang — none of which shows up in a counter that only sees finished readings.
 * `hrv[day] / cap[day]` is the completion rate, and with the sensor letter on
 * both it is the completion rate PER SENSOR, which is the form the question is
 * useful in.
 *
 * Neither fires on SAVE, and that is deliberate: the reading is the measurement,
 * and whether the user then kept the card open long enough to tap Save is a
 * different fact about a different moment. Counting the save conflated "the app
 * measured them" with "they filed it", and undercounted every completed reading
 * that was discarded, backgrounded or lost to a stack that closed.
 *
 * The COMPLETED ping is also the open ping's twin, and answers the question the
 * open ping cannot: an install that launches the app every morning and never
 * measures is not using it. Same shape, same once-per-Eastern-day rule, so the
 * two are directly comparable — measured over opened, on the same day, is the
 * share of the people who were there who actually took a reading.
 *
 * It carries the sensor letter too, and that does NOT break the symmetry the
 * pair is built on. The letter rides INSIDE the cohort code, so it splits the
 * key a count lands under and never the count itself: a day's readings still
 * sum to one per install per Eastern day, exactly as its opens do, and
 * `hrv[day] / open[day]` is the same share of people it always was. What the
 * letter cannot say is "which sensors did this person use today" — the daily
 * cap means it names whichever reading came FIRST, which is the honest reading
 * of it and the one the dashboard states. Activation answers "with what did
 * they start"; this answers "with what are they still measuring", and a cohort
 * that starts on the camera and stays there is a different product problem
 * from one that starts there and moves to a strap.
 *
 * The PAYWALL ping is the newest route and the only one that is not about a
 * measurement: it fires the first time in an Eastern day that a locked surface
 * raises the paywall, carrying one letter for WHICH surface. Same cap as the
 * open and HRV routes, for the same reason — it counts people who met a wall
 * that day, not walls met — and it names the day's FIRST wall, which is the
 * honest limit of a once-a-day counter and the one the dashboard states.
 *
 * Every route now also carries the install's TIER and the build's VERSION.
 * Those are the two questions that were unanswerable before: every counter here
 * described one undifferentiated population, so "do paying users measure more"
 * and "has the fix reached anybody yet" both needed a data source the app does
 * not have. Neither is an identifier — a tier letter is one of three and a
 * version is shared by everyone who updated.
 */

import { redactMessage } from './errorReport';
import type { CancelCode } from './cancelSurvey';
import { isTrustedReading } from './hrvQuality';
import type { Entry } from './types';

/** Base URL of every ping route. */
export const PING_BASE = 'https://api.autonomic.care/ping';

/**
 * The routes a ping can take.
 *
 * A route is the ONE distinction no consumer can accidentally pool away, which
 * is why phases of the same thing get their own — started/completed, and
 * shown/dismissed/accepted — rather than a phase letter inside a shared one.
 * Flavours of the same event share a route and are told apart by the slot
 * letter: sensors, walls, which offer, which view.
 */
export type PingKind =
  | 'open' | 'act'                  // install lifecycle
  | 'sub' | 'rst' | 'lap'           // a purchase MADE · an existing one FOUND · one LAPSED
  | 'cap' | 'hrv'                   // a reading started · completed
  | 'sav'                           // a reading SAVED to the journal
  | 'pay'                           // met the paywall
  | 'not'                           // turned a notification on
  | 'pot'                           // finished a POTS capture
  | 'see'                           // opened a gated view
  | 'err'                           // something failed on this install
  | 'osh' | 'odm' | 'oac'           // an offer was shown · dismissed · accepted
  | 'ofl'                           // ...accepted, and it did NOT become a subscription (POST)
  | 'log'                           // logged something by hand
  | 'use'                           // used a feature (Milestones, protocol)
  | 'fnd'                           // opened an Insights finding's deep dive
  | 'rpt'                           // built an AI report
  | 'rdg'                           // an HRV reading completed, by KIND
  | 'mbp'                           // the morning baseline prompt card
  | 'stp'                           // the strap suggestion card: shown (by sensor) · Amazon tapped
  | 'rvc'                           // the review request card: shown · reviewed · noted · dismissed
  | 'hdy'                           // "how did you hear about us": shown · an answer · closed
  | 'hdt'                           // ...the "Other" answer as typed (POST, not a counter)
  | 'rvt'                           // a note left on the review card instead of a review (POST)
  | 'cxl'                           // the cancellation survey: shown · a reason · closed · follow-ups
  | 'cxt'                           // ...its typed words and device report (POST, not a counter)
  | 'rvw'                           // the store review prompt was REQUESTED
  | 'gvw'                           // the giveaway sign-up (POST, carries an email; NOT a counter)
  | 'cde';                          // an access code redeemed (POST, answers with its days; NOT a counter)

/**
 * The platform marker carried by a ping: one letter, appended to the cohort
 * code. `U` covers everything else, including pings from builds that shipped
 * before the marker existed (the server reads a missing suffix as `U`).
 */
export type PlatformCode = 'I' | 'A' | 'U';

/** Map a `Platform.OS` value onto its marker. */
export function platformCode(os: string | undefined): PlatformCode {
  if (os === 'ios') return 'I';
  if (os === 'android') return 'A';
  return 'U';
}

/**
 * How a reading was taken: `W` Apple Watch, `B` Bluetooth strap, `F` finger on
 * the camera, `G` Garmin watch. Carried by all three capture routes — the
 * activation ping (the sensor of the first reading this install ever finished),
 * and the daily started/completed pair (the sensor of that day's first capture
 * of each kind). It is a property of one capture, never of the install.
 *
 * On the started/completed pair it is what makes abandonment answerable per
 * sensor, which is the form the question is actually useful in: "do camera
 * readings get abandoned more than strap readings" is a product decision, where
 * a single pooled completion rate is only ever a number to worry about.
 */
export type MethodCode = 'W' | 'B' | 'F' | 'G';

/** Map an HRV capture source (see features/hrv/SourcePicker) onto its marker.
 *  An unrecognised source yields undefined rather than a guess — the server
 *  pools a letterless ping under `?`, which is honest, and a wrong letter
 *  would not be. */
export function methodCode(source: string | undefined): MethodCode | undefined {
  if (source === 'watch') return 'W';
  if (source === 'polar') return 'B';
  if (source === 'camera') return 'F';
  if (source === 'garmin') return 'G';
  return undefined;
}

/**
 * Which locked surface raised the paywall: `R` a locked Progress range
 * (Week/Month/Year/custom), `I` the Insights tab, `P` a POTS capture, `O` the
 * Outlook's AI report, `M` a metric's AI report, `N` the Insights AI report,
 * `T` the same AI reports reached from the Report tab, `D` a doctor PDF (the
 * Autonomic Report or the Stand Test Report), `S` the Upgrade button
 * in Settings.

 * `N` and `T` are one product behind two doors, split so the dashboard can say
 * which tab people meet it on. `T` is not one of the offer-card door letters
 * (`A`, `F`, `H`), which matters because `sub`'s `-W` token speaks both.
 *
 * It rides in the SAME slot the sensor letter uses, because it is the same kind
 * of fact: one letter saying which flavour of this route's event happened. A
 * route only ever sends one alphabet, so the two can never be confused, and
 * every consumer that already splits a reading ping by sensor splits a paywall
 * ping by surface with no new machinery.
 *
 * `S` is the odd one and is deliberately kept: it is the only entry here that
 * is not a wall. Somebody who opened Settings and tapped Upgrade went LOOKING
 * for the paywall, which is the opposite signal from somebody who walked into
 * it, and a conversion rate that mixes the two is telling you about the wrong
 * population.
 */
export type SurfaceCode = 'R' | 'I' | 'P' | 'B' | 'O' | 'M' | 'N' | 'T' | 'D' | 'X' | 'S';

/** Map a `usePaywall()` call site's name onto its marker. */
export function surfaceCode(surface: string | undefined): SurfaceCode | undefined {
  if (surface === 'progress') return 'R';
  if (surface === 'insights') return 'I';
  if (surface === 'pots') return 'P';
  // B for budget: P is taken by POTS, and the pacing budget is the one wall a
  // user can meet on the Journal itself rather than by opening a locked view.
  if (surface === 'pacing') return 'B';
  if (surface === 'outlook-ai') return 'O';
  if (surface === 'metric-ai') return 'M';
  if (surface === 'insights-ai') return 'N';
  if (surface === 'reports-ai') return 'T';
  if (surface === 'reports-pdf') return 'D';
  // An experiment's result, from the Journal or the past list. Capture is free.
  if (surface === 'experiments') return 'X';
  if (surface === 'settings') return 'S';
  // The plan status tab under the nav bar is also somebody going looking rather
  // than walking into a lock, so it shares S until it earns a letter of its own
  // (which needs the lambda's SURFACES and the dashboard's SURFACE_NAME first).
  if (surface === 'plan-bar') return 'S';
  return undefined;
}

/**
 * Which notification the user just turned ON: `M` the morning reminder, `C` the
 * crash warning, `P` pacing alerts (any of the five: they are one ask). Only an
 * enable is counted — a disable is a different event and counting both here
 * would make the number meaningless in the direction that matters, which is
 * "did anyone accept the ask".
 */
export type NotifyCode = 'M' | 'C' | 'P';

/** Map a notification kind onto its marker. */
export function notifyCode(kind: string | undefined): NotifyCode | undefined {
  if (kind === 'reminder') return 'M';
  if (kind === 'crash') return 'C';
  if (kind === 'pacing') return 'P';
  return undefined;
}

/**
 * Which POTS capture just finished: `T` the stand test, `E` an episode
 * (orthostatic) capture. Two genuinely different things — one is a protocol the
 * user sat down to run, the other is a symptom they were having — which is why
 * they are told apart rather than pooled as "a POTS capture".
 */
export type PotsCode = 'T' | 'E';

/**
 * Which gated view was opened: `I` Insights, `P` Progress, `B` the pacing
 * budget. The Pro surfaces a free user can reach for but not read, so "how many
 * people go looking" is the demand side of the same question the paywall
 * counter asks from the supply side.
 *
 * `B` is the one that is not a VIEW: tapping the pacing strip while it is
 * locked opens a pitch card rather than a masked document, and it shares the
 * paywall route's letter on purpose — `see` B, `pay` B and `oac` are then one
 * funnel for the same surface, read straight down the column. The unlocked half
 * of the same tap is `use` B, which is the only way to tell "went looking" from
 * "actually uses it".
 *
 * `R` is the Report tab. It is only half gated (the doctor reports are free,
 * the AI reports are Pro), but it is a tab opened beside Insights, and `see` R
 * against `see` I is how the two tabs are compared.
 */
export type ViewCode = 'I' | 'P' | 'B' | 'R';

/** Which offer: `A` the half-off annual window, `F` the founding-member card,
 *  `H` the dated Black Friday card, `P` the ordinary paywall.
 *
 *  `P` rides the FAILURE route only. The paywall is not an offer card — nothing
 *  raises it on the app's initiative, so it has no `osh`/`odm`/`oac` — but a
 *  purchase started there can fall through exactly like one started on a card,
 *  and until this letter existed nothing reported when it did. That is how a
 *  store which could not sell to a large share of Android phones moved no
 *  counter for months: the only instrumented purchase paths were the two cards.
 *
 *  The consequence for a consumer: **`ofl / oac` is a rate only for A, F and
 *  H**.
 *  `P`'s denominator is the `pay` route, which has its own cap and shape, so
 *  the two must not simply be divided. */
export type OfferCode = 'A' | 'F' | 'H' | 'P';

/**
 * The DOOR a purchase came through: which wall raised the paywall it was bought
 * from (a {@link SurfaceCode}), or which of the offer cards (`A` the annual
 * note, `F` the founding-member card, `H` the Black Friday card). Sent on `sub`
 * as a `-W` token.
 *
 * It exists because `pay` and `sub` were two counters with nothing between
 * them: one said which locked thing people tapped, the other that somebody
 * paid, and no row anywhere said which wall the buyer had been standing at. A
 * wall that is met constantly and never bought from looks identical, in `pay`,
 * to the one that sells the app.
 *
 * The two alphabets do not collide (walls R I P B O M N S, offers A F H), so
 * one letter says both which kind of door and which one. Undefined whenever the
 * purchase had no buy tap behind it in this session (a payment that cleared
 * after its sheet closed), or the paywall's wall is not known: an unknown door
 * is left off, never guessed.
 */
export type DoorCode = SurfaceCode | 'A' | 'F' | 'H';

export function doorCode(origin: string | undefined, wall?: SurfaceCode): DoorCode | undefined {
  if (origin === 'annual') return 'A';
  if (origin === 'founder') return 'F';
  if (origin === 'holiday') return 'H';
  if (origin === 'paywall') return wall;
  return undefined;
}

/** Map a purchase origin onto its marker. */
export function offerCode(offer: string | undefined): OfferCode | undefined {
  if (offer === 'annual') return 'A';
  if (offer === 'founder') return 'F';
  if (offer === 'holiday') return 'H';
  if (offer === 'paywall') return 'P';
  return undefined;
}

/**
 * What was logged by hand: `S` a night of sleep, `A` an activity, `M` a
 * medication or supplement, `Y` a symptom, `W` water, `N` salt, `B` a bowel movement,
 * `P` a blood pressure reading, `R` a resting heart rate reading.
 *
 * Each is a separate decision about what is worth writing down, so the route
 * is capped per letter: somebody who logs a symptom and a med on the same day
 * is a headcount for both. Only NEW entries entered by the user count — an
 * edit, a delete, a live capture or a health-store import is not somebody
 * choosing to log.
 *
 * Readings other than blood pressure and resting heart rate are deliberately
 * letterless (`logCode` returns undefined and nothing is sent): HRV already has
 * the capture routes, and a POTS capture has `pot`.
 */
export type LogCode = 'S' | 'A' | 'M' | 'Y' | 'W' | 'N' | 'B' | 'P' | 'R' | 'X';

/** The journal's own names for what can be logged. */
export type LogKind = 'sleep' | 'activities' | 'meds' | 'symptoms' | 'water' | 'salt' | 'bowel' | 'readings' | 'experiment';

/** Map a logged entry onto its marker. `type` matters only for readings. */
export function logCode(kind: LogKind | string | undefined, type?: string): LogCode | undefined {
  if (kind === 'sleep') return 'S';
  if (kind === 'activities') return 'A';
  if (kind === 'meds') return 'M';
  if (kind === 'symptoms') return 'Y';
  if (kind === 'water') return 'W';
  if (kind === 'salt') return 'N';
  if (kind === 'bowel') return 'B';
  // An experiment checked off for a day. The name never travels: one letter.
  if (kind === 'experiment') return 'X';
  if (kind === 'readings') {
    if (type === 'bp') return 'P';
    if (type === 'restingHr') return 'R';
  }
  return undefined;
}

/**
 * Which feature was used: `M` the Milestones sheet was opened, `P` the
 * clean-day protocol was saved, `B` the pacing budget sheet was opened by
 * somebody who can read it. The first two are not gated, which is why they are
 * not on the `see` route — that one means "a Pro view", and a free user opening
 * Milestones is not demand for anything.
 *
 * `B` is the exception and is deliberately on BOTH routes, split by what the
 * tap actually got: `use` B is the budget opened, `see` B is the pitch card a
 * locked tap opens instead. One letter and the two counts would be
 * indistinguishable, which is the one comparison the pacing wall exists to be
 * judged on.
 *
 * `U` is the pacing budget UNPAUSED: a day the app declined to publish a
 * number on, where the reader asked for it anyway. It is on this route rather
 * than a new one because it is a flavour of "used a feature", not a phase of
 * one — and it is worth counting because it is the only outside evidence that
 * the pause rule is still too eager. Read against `use` B (budget opened): if
 * a large share of the days somebody opens the budget are days they had to
 * unpause it first, the suppressors are firing on days that are simply this
 * person's normal.
 *
 * `C` is cycle-aware tracking TURNED ON (the setup sheet finished, or the
 * Settings switch). Fired once per enabling, and it is the ONLY thing the app
 * ever says about the cycle feature: no phase, no flow, no mode, nothing logged
 * there. A headcount of people who chose it, which is all a feature this
 * sensitive should be measured by.
 *
 * `A` ("airway") is the CPAP switch TURNED ON in the profile, fired once when a
 * save turns it on (never on a save that leaves it on). A headcount of people
 * it was built for, and like `C` nothing else about them goes on the wire.
 */
/**
 * The four Experiments letters: `X` one started, `K` "Keep testing" (a fresh
 * run after a result), `E` one ended, `H` the past experiments list opened.
 * None of them carries anything about WHAT was tested: the name never leaves
 * the phone.
 */
export type FeatureCode = 'M' | 'P' | 'B' | 'U' | 'C' | 'A' | 'X' | 'K' | 'E' | 'H' | 'T';

export function featureCode(feature: string | undefined): FeatureCode | undefined {
  if (feature === 'milestones') return 'M';
  if (feature === 'protocol') return 'P';
  if (feature === 'pacing') return 'B';
  if (feature === 'unpause') return 'U';
  if (feature === 'cycle') return 'C';
  if (feature === 'cpap') return 'A';
  if (feature === 'experiment-start') return 'X';
  if (feature === 'experiment-keep') return 'K';
  if (feature === 'experiment-end') return 'E';
  if (feature === 'experiment-past') return 'H';
  if (feature === 'experiment-trigger') return 'T';
  return undefined;
}

/**
 * Which Insights finding was opened into its deep-dive card: `E` an early
 * signal (a young journal), `U` an unconfirmed pattern (a long journal the
 * correction cleared), `C` the biggest change, `R` a confirmed correlation.
 *
 * Early and unconfirmed are one card on screen under two titles, and they are
 * told apart here for the reason the engine tells them apart: one is short of
 * days and the other of evidence, and whether either gets opened is a
 * different question about a different reader.
 */
/** An experiment's result opened, by WHERE it was opened: `X` the Insights
 *  card, `J` the Journal's "Result ready", `Q` the past experiments list. */
export type FindingCode = 'E' | 'U' | 'C' | 'R' | 'X' | 'J' | 'Q';

export function findingCode(finding: string | undefined): FindingCode | undefined {
  if (finding === 'early') return 'E';
  if (finding === 'unconfirmed') return 'U';
  if (finding === 'change') return 'C';
  if (finding === 'correlation') return 'R';
  if (finding === 'experiment-insights') return 'X';
  if (finding === 'experiment-journal') return 'J';
  if (finding === 'experiment-past') return 'Q';
  return undefined;
}

/**
 * Which AI report was built, and from which tab.
 *
 *   report                 Insights  Report tab
 *   data for prompt           D          X
 *   full health report        H          F
 *   medical summary           C          M
 *   prepare for appointment   P          Q
 *   crash analysis            K          L
 *   impact statement          I          J
 * Fired when the prompt
 * sheet opens — the report is built at that moment, and whether it was then
 * copied is not something the app can see.
 *
 * The tab is a LETTER rather than a route because it is a flavour of the same
 * event (the same report, built by the same code), and per-letter capping makes
 * each of the six a headcount of its own, so "who uses the Report tab's AI
 * reports" and "who still reaches them through Insights" are both answerable.
 *
 * The doctor PDFs ride the same route with letters of their own (`pdfCode`):
 * `A` the Autonomic Report, `S` the Stand Test Report, `E` Meds & Activities,
 * `Y` the Symptom Report. Fired when the file is actually MADE, never on the
 * tap (a failed print is not a report), and a flavour of the same event:
 * somebody built a report. The paywall half is `pay` D.
 */
export type ReportCode = 'D' | 'H' | 'C' | 'X' | 'F' | 'M' | 'P' | 'Q' | 'K' | 'L' | 'I' | 'J' | 'A' | 'S' | 'E' | 'Y';

/** Map a doctor PDF's kind (`ReportKind` in store/report.ts) onto its marker. */
export function pdfCode(kind: string | undefined): ReportCode | undefined {
  if (kind === 'visit') return 'A';
  if (kind === 'stand') return 'S';
  if (kind === 'meds') return 'E';
  if (kind === 'symptoms') return 'Y';
  return undefined;
}

export type ReportOrigin = 'insights' | 'reports';

export function reportCode(report: string | undefined, from: ReportOrigin = 'insights'): ReportCode | undefined {
  const tab = from === 'reports';
  if (report === 'data') return tab ? 'X' : 'D';
  if (report === 'overall') return tab ? 'F' : 'H';
  if (report === 'doctor') return tab ? 'M' : 'C';
  if (report === 'appointment') return tab ? 'Q' : 'P';
  if (report === 'crash') return tab ? 'L' : 'K';
  if (report === 'impact') return tab ? 'J' : 'I';
  return undefined;
}

/**
 * Which KIND of HRV reading completed: `M` the day's first baseline (the
 * "morning baseline", the one that sets the score and the pacing budget), `B`
 * a later baseline, `T` a training (paced breathing) reading.
 *
 * Its own route rather than a letter on `cap`/`hrv`, because those already
 * spend their slot on the SENSOR and are capped once per day for the whole
 * route. Here each letter is capped on its own, so a day with a morning
 * baseline and a training session is a headcount for both, and `M` over `open`
 * is the share of people who took the reading the morning card asks for.
 */
export type ReadingKindCode = 'M' | 'B' | 'T';

/** Map a reading type onto its letter. `firstBaselineToday` separates the
 *  morning baseline from the rest; it means nothing for training. */
export function readingKindCode(kind: string | undefined, firstBaselineToday: boolean): ReadingKindCode | undefined {
  if (kind === 'breathHrv') return 'T';
  if (kind === 'hrv') return firstBaselineToday ? 'M' : 'B';
  return undefined;
}

/**
 * Would a baseline reading be the day's FIRST? True when the day holds no other
 * trusted baseline (`exceptId` excludes the reading itself, for callers that
 * have already written it). Trusted, because a short imported sample never
 * counted as anybody's morning reading and must not steal the letter.
 */
export function isFirstBaseline(
  readings: readonly { id?: unknown; type: string; imported?: unknown; durationSec?: unknown }[] | undefined,
  exceptId?: string,
): boolean {
  return !(readings || []).some((r) => r.type === 'hrv' && r.id !== exceptId && isTrustedReading(r as Entry));
}

/**
 * What the morning baseline prompt card got: `S` shown, `T` the capture button
 * tapped, `X` closed with the ✕ (or the backdrop), the card's only way to say no.
 *
 * ONE route for one card's outcomes, unlike the three offer routes. The offer
 * funnel is read as conversion rates against revenue; this card is read as a
 * simple split of what people did with it, and each letter is capped on its
 * own so each is a headcount: `T / S` is how often it works, `X / S` how often
 * it is waved away.
 */
export type MorningPromptCode = 'S' | 'T' | 'X';

export function morningPromptCode(action: string | undefined): MorningPromptCode | undefined {
  if (action === 'shown') return 'S';
  if (action === 'take') return 'T';
  if (action === 'closed') return 'X';
  return undefined;
}

/**
 * The strap suggestion card (`features/hrv/StrapSuggestion.tsx`): `C` shown
 * after failed camera readings, `G` after failed Garmin readings, `T` its
 * Amazon link tapped. One route for one card, the `mbp` shape: each letter is
 * capped on its own, so each is a headcount.
 */
export type StrapCardCode = 'C' | 'G' | 'T';

export function strapCardCode(action: string | undefined): StrapCardCode | undefined {
  if (action === 'camera') return 'C';
  if (action === 'garmin') return 'G';
  if (action === 'tapped') return 'T';
  return undefined;
}

/**
 * The review request card (`features/ReviewRequestCard.tsx`): `S` shown, `R`
 * "Leave a review" tapped, `N` "Send me a note" tapped, `X` dismissed with the
 * ✕. One route for one card's outcomes, the `mbp` shape, each letter capped on
 * its own so each is a headcount.
 *
 * Deliberately NOT the three offer routes (`osh`/`odm`/`oac`). Those are read
 * as a conversion funnel against revenue, where the denominator has to be
 * unambiguous. This card has no revenue behind it and three different ways to
 * be answered, so what is wanted is the SPLIT: `R / S` is how many reviewed,
 * `N / S` how many wrote instead, `X / S` how many waved it away, and the gap
 * is the people who were shown it and did neither.
 *
 * It is also not `rvw`, which counts the OS prompt being requested. The two are
 * mutually exclusive on any one install (see `lib/review/card.ts`), and keeping
 * them apart is the whole point: `rvw + rvc S` is everyone asked, and the split
 * between them is which ask they met.
 */
export type ReviewCardCode = 'S' | 'R' | 'N' | 'X';

export function reviewCardCode(action: string | undefined): ReviewCardCode | undefined {
  if (action === 'shown') return 'S';
  if (action === 'review') return 'R';
  if (action === 'note') return 'N';
  if (action === 'dismissed') return 'X';
  return undefined;
}

/**
 * "How did you hear about Autonomic?" — the `hdy` route. `S` the card was
 * raised, then ONE of `F` Facebook, `A` the app store (App Store on iOS, Google
 * Play on Android: the platform letter says which), `G` Google Search, `T`
 * TikTok, `I` Instagram, `E` Reddit (R was taken by a friend), `D` doctor or clinic, `R` from a friend, `O` other (its typed words
 * go separately, `POST /ping/hdt`), or `X` closed without an answer. Raised at most once per install ever, so
 * each letter is a headcount and the answers over `S` are the response rate.
 * The cohort key every ping carries says which install day and platform each
 * answer came from; nothing else about the person is sent.
 */
export type HeardFromCode = 'S' | 'F' | 'A' | 'G' | 'T' | 'I' | 'E' | 'D' | 'R' | 'O' | 'X';

export type HeardFromAnswer = 'facebook' | 'store' | 'google' | 'tiktok' | 'instagram' | 'reddit' | 'doctor' | 'friend' | 'other';

export function heardFromCode(action: HeardFromAnswer | 'shown' | 'dismissed' | string | undefined): HeardFromCode | undefined {
  if (action === 'shown') return 'S';
  if (action === 'facebook') return 'F';
  if (action === 'store') return 'A';
  if (action === 'google') return 'G';
  if (action === 'tiktok') return 'T';
  if (action === 'instagram') return 'I';
  if (action === 'reddit') return 'E';
  if (action === 'doctor') return 'D';
  if (action === 'friend') return 'R';
  if (action === 'other') return 'O';
  if (action === 'dismissed') return 'X';
  return undefined;
}

/**
 * Which subscription product: `Y` yearly, `M` monthly, `P` the $24.99 promo
 * year (promo codes, the cancel survey), `F` the annual sale year (the three
 * offer cards; it was the "founder" year in 2026, and the letter stayed so the
 * dashboard's history reads as one series). The 2027 products take the SAME
 * letters as the plans they replace: the letter names a role, the build
 * version and the day say which price list it was. Carried by all three subscriber
 * routes (`sub`, `rst`, `lap`), so new, restored and lapsed read against each
 * other per plan and a `sub` can be matched to an order in the store's own
 * ledger by day and product. It names a price list, never an order.
 *
 * It is also the generation marker: a build that sends `sub` with its current
 * meaning (a purchase this install just made) always sends a plan, and older
 * builds, whose `sub` meant "found a subscription", never did.
 */
export type PlanCode = 'Y' | 'M' | 'P' | 'F';

/** Map a product id onto its plan letter. Suffixes are checked before the bare
 *  yearly id, since both the promo and founder ids begin with it. */
export function planCode(sku: string | undefined): PlanCode | undefined {
  if (!sku) return undefined;
  if (sku.endsWith('.yearlypromo2027')) return 'F';
  if (sku.endsWith('.yearly2027')) return 'Y';
  if (sku.endsWith('.monthly2027')) return 'M';
  if (sku.endsWith('.yearly.promo')) return 'P';
  if (sku.endsWith('.yearly.founder')) return 'F';
  if (sku.endsWith('.yearly')) return 'Y';
  if (sku.endsWith('.monthly')) return 'M';
  return undefined;
}

/**
 * The 8th-character slot, whatever the route calls it: a sensor on the capture
 * routes, a surface on the paywall route, a notification, a POTS kind, a view or
 * an offer on the rest. One slot, one letter, and the ROUTE says which alphabet
 * it is drawn from — so no route can be handed another's letters, and a
 * consumer that knows the route always knows what the letter means.
 */
export type SlotCode =
  | MethodCode | SurfaceCode | NotifyCode | PotsCode | ViewCode | OfferCode
  | LogCode | FeatureCode | FindingCode | ReportCode | PlanCode
  | ReadingKindCode | MorningPromptCode | StrapCardCode | ReviewCardCode | HeardFromCode | CancelCode;

/**
 * What this install could do at the moment it pinged: `F` free, `T` trial (the
 * install trial and the half-off annual window both report this — nobody paid,
 * and it ends), `P` paid.
 *
 * EVERY route carries it, which is the point. Without it the counters describe
 * a single undifferentiated population, and every question worth asking of them
 * is really a question about one half of it: do paying users open the app more,
 * do free users measure less, which wall does a trial hit on its last day. It
 * is a property of the install at the instant of the ping and it MOVES — a
 * cohort's rows drift from F to P as people convert, which is the conversion
 * curve, read for free.
 *
 * It names no person and buys nobody an identifier: it is one of three letters
 * shared by everybody in the same state on the same day.
 */
export type TierCode = 'F' | 'T' | 'P';

/** Map a `getTier()` value onto its marker. Anything unrecognised is free —
 *  the app's own default, and the safe way to be wrong about a count. */
export function tierCode(tier: string | undefined): TierCode {
  if (tier === 'pro') return 'P';
  if (tier === 'trial') return 'T';
  return 'F';
}

/**
 * The app version, reduced to the digits that identify a build: `1.26.0`.
 *
 * Anything that is not a dotted number is dropped rather than sent, because
 * this ends up as a MAP KEY on the server and a key nobody can read is worse
 * than a key that is absent. One to four parts are accepted, so a build that
 * calls itself `1.26` counts under `1.26` instead of vanishing; the fourth is
 * the OTA iteration (`2.3.0.2`, see ./otaRevision `buildVersion`).
 */
export function versionCode(version: string | undefined): string | undefined {
  const v = String(version || '').trim();
  return /^\d+(\.\d+){0,3}$/.test(v) ? v : undefined;
}

/* ------------------------------------------------------------------ dates */

/**
 * Day-of-month of the `n`th Sunday of a month (1-based `n`, 0-based `month`).
 */
function nthSunday(year: number, month: number, n: number): number {
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return 1 + ((7 - firstDow) % 7) + (n - 1) * 7;
}

/**
 * Is this instant inside US Eastern daylight time?
 *
 * Second Sunday of March at 02:00 local standard (07:00 UTC) through the first
 * Sunday of November at 02:00 local daylight (06:00 UTC). Hard-coded rather
 * than asked of `Intl`, because this has to give the same answer in Hermes and
 * in Node — a client and a server that disagree about which day it is would
 * let one install land twice in one row.
 */
function isEasternDst(ms: number): boolean {
  const year = new Date(ms).getUTCFullYear();
  const start = Date.UTC(year, 2, nthSunday(year, 2, 2), 7);
  const end = Date.UTC(year, 10, nthSunday(year, 10, 1), 6);
  return ms >= start && ms < end;
}

/**
 * The US Eastern calendar day of a timestamp, as YYYY-MM-DD.
 *
 * Eastern rather than UTC because these counters are read as a business's own
 * days: a ping at 8pm in New York belongs to that evening, not to tomorrow.
 * The server buckets the same way (sls/lambdas/ping/main.js), which is the
 * part that matters — see `shouldPingOpen`.
 */
export function easternDay(ms: number): string {
  const offsetMs = (isEasternDst(ms) ? 4 : 5) * 60 * 60 * 1000;
  return new Date(ms - offsetMs).toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------- wire */

/**
 * Encode one ping as the single opaque code the endpoint takes:
 *
 *   D082126I                 an open, from an iOS install born 21 Aug 2026
 *   D082126IG               a reading, taken on a Garmin
 *   D082126IG-TP-V1.26.0    the same reading, from a paid install on 1.26.0
 *
 * The head is FIXED-WIDTH and unchanged since the first build: `D`, the cohort
 * as MMDDYY, one letter for the platform, and an optional letter for the slot
 * (the sensor on a reading route, the surface on the paywall route). Everything
 * added since rides behind it as `-` separated, TAGGED tokens.
 *
 * Tagged rather than positional, and behind a delimiter rather than appended to
 * the head, because the head had already run out of room in a way that cannot
 * be fixed later: `[A-Z]?[A-Z]?` cannot tell a missing sensor from a tier
 * letter sitting where the sensor would have been, so one more bare letter
 * would have made `D082126IP` ambiguous forever. A tag says what a token is
 * regardless of what else is present, which means a future field costs a letter
 * and breaks nothing.
 *
 * Old builds send no tokens at all, so the format is backward compatible by
 * construction: every ping in the table today decodes under the new reader as
 * "no tier, no version", which is exactly what it is.
 *
 * `-E` rides only on `sub`: how the sale was known (`V` a buy tap the store
 * then confirmed, `S` the store's word alone — see `purchaseEvidence` in
 * ./subscriberPing). A lambda that predates it drops the token and still
 * counts the ping, so it cannot break delivery the way a new HEAD letter would.
 *
 * `-W` rides only on `sub` too: the door the purchase came through (see
 * {@link DoorCode}). Dropped the same harmless way by an older lambda.
 */
export function cohortCode(
  isoDate: string,
  platform: PlatformCode = 'U',
  slot?: SlotCode,
  tier?: TierCode,
  version?: string,
  evidence?: 'V' | 'S',
  door?: DoorCode,
): string {
  const [y, m, d] = isoDate.split('-');
  const head = `D${m}${d}${y.slice(2)}${platform}${slot || ''}`;
  const v = versionCode(version);
  return `${head}${tier ? `-T${tier}` : ''}${v ? `-V${v}` : ''}${evidence ? `-E${evidence}` : ''}${door ? `-W${door}` : ''}`;
}

/** The full URL for one ping. */
export function pingUrl(
  kind: PingKind,
  cohortIso: string,
  platform: PlatformCode = 'U',
  slot?: SlotCode,
  tier?: TierCode,
  version?: string,
  evidence?: 'V' | 'S',
  door?: DoorCode,
): string {
  return `${PING_BASE}/${kind}/${cohortCode(cohortIso, platform, slot, tier, version, evidence, door)}`;
}

/**
 * Has the Eastern day turned over since this route last sent?
 *
 * Buckets by Eastern rather than local midnight because Eastern is what the
 * server counts into: matching the two means one install contributes at most
 * one count per row, wherever in the world the phone is.
 *
 * Shared by the two daily routes — opens and HRV readings — because they are
 * only comparable if they are bucketed identically. A day on which one of them
 * rolled over an hour before the other would put a reading and the launch that
 * produced it in different rows.
 */
export function shouldPingDaily(lastSentDay: string | undefined, nowMs: number): boolean {
  return lastSentDay !== easternDay(nowMs);
}

/** The open route's daily gate. Kept as its own name because the call site
 *  reads as a question about opens, not about days. */
export const shouldPingOpen = shouldPingDaily;

/**
 * This install's cohort, given what the flags store knows.
 *
 * `frozen` is a cohort already decided (nothing may move an install between
 * cohorts afterwards, including a clock change). Otherwise the trial stamp
 * written by initTier() on the very first launch is the install's birthday —
 * on an install that has been around a while, today is emphatically not the
 * cohort. Today is the last resort, for a stamp that is missing or in the
 * future (a rolled-back clock).
 */
export function resolveCohort(
  frozen: string | undefined,
  trialStartedAtIso: string | undefined,
  nowMs: number,
): string {
  if (frozen) return frozen;
  const stamped = Date.parse(trialStartedAtIso || '');
  return easternDay(Number.isFinite(stamped) && stamped <= nowMs ? stamped : nowMs);
}

/* ------------------------------------------------ offers that fell through */

/**
 * How a purchase attempt ended. `onPurchaseOutcome` in store/iap.ts reports all
 * six; the `ofl` route carries the five that are not a subscription.
 *
 *   cancelled  the store sheet opened and the user backed out of it
 *   failed     the store answered with an error (declined, network, not allowed)
 *   pending    the store took the order and has not charged it: Ask to Buy, a
 *              Play cash payment. It may still become a subscription, and `sub`
 *              says so if it does
 *   unstarted  the app never reached the store sheet (no products came back, no
 *              offer token, a Play Store too old to sell anything)
 *   timeout    the sheet opened and neither answer arrived before the purchase
 *              watchdog. Play's sheet can close without an error, so this is a
 *              real outcome; a purchase that completes after it still lands as
 *              `sub`. The report is HELD until the buy tap's window ends and
 *              withdrawn if a purchase of the tapped SKU arrives inside it
 *              (lib/offerHold.ts), so a slow sale is not also a fall-through
 */
export type PurchaseOutcome = 'purchased' | 'cancelled' | 'failed' | 'pending' | 'unstarted' | 'timeout';

/**
 * The JSON body of `POST /ping/ofl/{code}`, the one ping with a body.
 *
 * It is a POST because the store's own words are the diagnosis and they are
 * free text. Everything else in it is an enumeration the billing library owns,
 * and `message` is redacted with the fault route's rules before it leaves
 * (and again on the server).
 */
export interface OfferFailureBody {
  outcome: Exclude<PurchaseOutcome, 'purchased'>;
  /** expo-iap's ErrorCode: `network-error`, `item-unavailable`, `user-cancelled`… */
  code?: string;
  /** Play's BillingResponseCode. Android only. */
  response?: number;
  /** Play's sub-response code (Billing 8+), e.g. a payment declined for funds. */
  sub?: string;
  /** The store's message, plus Play's debugMessage when it says something else. */
  message?: string;
  /** This report owns today's headcount for its offer. */
  d?: 1;
}

/** A billing-library enumeration. Checked rather than cleaned: anything that is
 *  not shaped like one is not one of theirs. */
const cleanCode = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,47}$/.test(s) ? s : undefined;
};

/**
 * Build the report body from whatever the store threw. Every field is optional
 * except the outcome, and a field is sent only when the error actually had it:
 * a timeout has no error at all, and an iOS failure has no Play response code.
 */
export function offerFailureBody(
  outcome: Exclude<PurchaseOutcome, 'purchased'>,
  error: unknown,
  ownsDay: boolean,
): OfferFailureBody {
  const e = (error && typeof error === 'object' ? error : {}) as {
    code?: unknown; message?: unknown; responseCode?: unknown;
    debugMessage?: unknown; subResponseCodeAndroid?: unknown;
  };
  const code = cleanCode(e.code);
  const response = typeof e.responseCode === 'number' && Number.isInteger(e.responseCode)
    && Math.abs(e.responseCode) < 1000 ? e.responseCode : undefined;
  const sub = cleanCode(e.subResponseCodeAndroid);
  const main = String(typeof error === 'string' ? error : e.message ?? '').trim();
  const debug = String(e.debugMessage ?? '').trim();
  const raw = [main, debug && debug !== main ? debug : ''].filter(Boolean).join(' · ');
  const message = raw ? redactMessage(raw) : '';
  return {
    outcome,
    ...(code ? { code } : null),
    ...(response !== undefined ? { response } : null),
    ...(sub ? { sub } : null),
    ...(message ? { message } : null),
    ...(ownsDay ? { d: 1 as const } : null),
  };
}
