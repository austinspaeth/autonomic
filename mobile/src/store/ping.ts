/**
 * Cohort ping — the one and only thing this app sends anywhere.
 *
 * The question it answers is retention: of the installs that started using the
 * app on a given day, how many are still opening it weeks later, and how many
 * ever subscribed. Answering that needs exactly one fact per request, the day
 * this install first ran, because the server stamps the day the request
 * arrives. Two routes, no body, no response worth reading:
 *
 *   GET /ping/open/D082126I   opened today by an install from that cohort
 *   GET /ping/sub/D082126IY   an install from that cohort just PAID (plan letter)
 *   GET /ping/rst/D082126IY   ...found a subscription that already existed
 *   GET /ping/lap/D082126IY   ...held one that has lapsed
 *   GET /ping/act/D082126IB   an install from that cohort took its FIRST reading
 *   GET /ping/hrv/D082126IG   an install from that cohort took a reading today
 *
 * The trailing letter is the platform: I for iOS, A for Android. It is a
 * property of the build, not of the person holding it, and it is what makes
 * "how is Android doing" answerable without a second data source.
 *
 * The activation ping carries a second letter for the sensor that reading used
 * (W Apple Watch / B Bluetooth strap / F finger on camera / G Garmin watch).
 * Installing is not using: without a first HRV reading there is no score, no
 * trend and nothing to come back for, so "how many of a cohort ever got one,
 * and with what" is the single number that says whether onboarding works. It is the same shape as the other
 * two — one code, no identifier — and it fires exactly once per install.
 *
 * CAPTURE IS COUNTED TWICE, at the two moments that can differ. `/cap` fires
 * when a reading STARTS (`beginCollection`, the moment the timer runs) and
 * `/hrv` when one COMPLETES (`finishSession`, the moment there is a result).
 * Neither fires on Save. Saving is a third moment and a different fact — the
 * measurement already happened, and a completed reading that was discarded,
 * backgrounded or lost to a closing sheet stack is still a reading this app
 * took. Counting the save undercounted exactly those, and it could not see an
 * abandoned session at all.
 *
 * That gap is the point of the pair. Five minutes is a long time to sit still,
 * and a start with no completion is the specific shape of "the app asked for
 * something the person could not give it" — a strap that would not pair, a pace
 * that was wrong, a session that was too long. `hrv / cap` on one day is the
 * completion rate, and because both carry the sensor letter it is the
 * completion rate PER SENSOR, which is the version of the number that implies
 * an action.
 *
 * The COMPLETED ping is also the open ping's twin and half the reason both
 * exist: opening the app is not using it. An install that launches every morning, reads yesterday's
 * score and never measures again has a retention curve that looks healthy and a
 * journal that is going nowhere, and the open counter alone cannot tell that
 * apart from a person taking a reading a day. So this fires at most once per
 * Eastern day, from the moment a reading is SAVED, carrying the same cohort and
 * platform an open ping carries — which makes the two directly comparable:
 * readings over opens, on one day, is the share of the people who were there
 * who actually measured. It names its sensor as well, which costs that symmetry
 * nothing: the letter splits the KEY a count lands under, not the count, so a
 * day's readings still sum to one per install. The daily cap does mean it names
 * whichever reading came first that day, which is what the dashboard says it
 * is. Activation answers "what did they start on"; this answers "what are they
 * still measuring with".
 *
 * What is deliberately absent: no device id, no install id, no session id, no
 * request body, no health data, no journal data, nothing about what the user
 * did in the app. Not "anonymized" — never collected. A cohort date is shared
 * by every install born that day, so it names a day, not a person.
 *
 * Because there is no identifier, the server cannot de-duplicate, so THIS side
 * has to: at most one open ping per install per Eastern day (the server's own
 * bucket — see easternDay in ../lib/ping), and one subscriber ping per event:
 * a `sub` per purchase this install made, an `rst` per subscription it found
 * already existing, a `lap` per confirmed lapse (../lib/subscriberPing).
 *
 * Bookkeeping lives in the plaintext `autonomic.flags` MMKV, the same instance
 * as the trial stamp and the review-prompt memory. That placement is the point:
 * it is device-local bookkeeping about what this install has SENT, so it must
 * never ride export/import (a restored journal would re-ping every day it
 * remembered) and it must survive "Erase journal" (erasing data is not a
 * reinstall). A genuine reinstall does start a new cohort — accepted, the same
 * trade the trial window already makes.
 *
 * Failures are silent and unlogged. Being offline is the normal state of a
 * phone, not an error worth a slot in the 40-entry support log — a lost ping
 * costs one count and retries on the next foreground.
 */
import { AppState as RNAppState, Platform } from 'react-native';
import { MMKV } from 'react-native-mmkv';
import { buildVersion, currentOta } from '../lib/otaRevision';
import {
  doorCode, easternDay, featureCode, findingCode, logCode, methodCode, morningPromptCode, notifyCode, strapCardCode, reviewCardCode, heardFromCode, offerCode,
  offerFailureBody, pingUrl, planCode, platformCode, readingKindCode, reportCode, resolveCohort, shouldPingDaily,
  pdfCode, surfaceCode, tierCode, type PlanCode, type ReportOrigin,
  type LogKind, type PingKind, type PotsCode, type PurchaseOutcome,
  type DoorCode, type HeardFromAnswer, type SlotCode, type SurfaceCode, type ViewCode,
} from '../lib/ping';
import { dropConfirmed, holdUntilFor, isHeld, nextReleaseAt, releaseDue, type HeldOfl } from '../lib/offerHold';
import { cancelCode, type CancelAction, type CancelBody, type CancelReason } from '../lib/cancelSurvey';
import {
  afterSend, duplicateOf, notePurchase, RESTORE_SETTLE_MS, subscriberStep, TAP_WINDOW_MS, type SubscriberMemory,
} from '../lib/subscriberPing';
import { reportFault } from './errorReport';
import {
  getIapState, hasRecentTap, onNewPurchase, onPurchaseOutcome, paywallBypassed, subscribeIap, tapOriginFor,
  type NewPurchaseEvent,
} from './iap';
import { getTier } from './tier';

const FLAGS_ID = 'autonomic.flags';
const KEY_COHORT = 'pingCohort';        // ISO date — this install's cohort, frozen once
const KEY_LAST_OPEN = 'pingLastOpen';   // ISO date (Eastern) of the last open ping sent
const KEY_SUB_SENT = 'pingSubSent';     // '1' once a sub landed for the current entitlement
const KEY_RST_SENT = 'pingRstSent';     // '1' once an rst landed for the current entitlement
const KEY_SUB_PENDING = 'pingSubPending'; // JSON { plan, acked, evidence, txn } — a purchase not yet reported
const KEY_SUB_REPORTED = 'pingSubReported'; // JSON string[] — purchase ids already reported (local only)
const KEY_SUB_ORIGINALS = 'pingSubOriginals'; // JSON string[] — StoreKit original ids already reported (local only)
const KEY_SUB_DAY = 'pingSubDay';       // ISO date (Eastern) the last sub went out
const KEY_LAPSE_SEEN = 'pingLapseSeen'; // ISO date (Eastern) the store first said "not subscribed"
const KEY_LAST_PLAN = 'pingLastPlan';   // the plan letter this install was last seen holding
const KEY_EXCLUDED = 'pingExcluded';    // '1' — this device sends nothing (owner / tester phones)
const KEY_ACT_SENT = 'pingActSent';     // '1' once the activation ping landed
const KEY_LAST_CAP = 'pingLastCap';     // ISO date (Eastern) of the last capture-started ping
const KEY_LAST_HRV = 'pingLastHrv';     // ISO date (Eastern) of the last capture-completed ping
const KEY_LAST_SAV = 'pingLastSav';     // ISO date (Eastern) of the last reading-saved ping
const KEY_LAST_PAY = 'pingLastPay';     // ISO date (Eastern) of the last paywall ping
const KEY_LAST_NOT = 'pingLastNot';     // + the notification letter — one per day EACH
const KEY_LAST_POT = 'pingLastPot';     // + the POTS letter
const KEY_LAST_SEE = 'pingLastSee';     // + the view letter
const KEY_LAST_OFF = 'pingLastOff';     // + the phase letter + the offer letter
const KEY_ERR_SENT = 'pingErrSent';     // '1' once this install has reported a failure
const KEY_LAST_OFL = 'pingLastOfl';     // + the offer letter — the day's headcount claim
const KEY_OFL_QUEUE = 'pingOflQueue';   // offer fall-through reports not yet delivered
const KEY_LAST_LOG = 'pingLastLog';     // + the logged-kind letter
const KEY_LAST_USE = 'pingLastUse';     // + the feature letter
const KEY_LAST_FND = 'pingLastFnd';     // + the finding letter
const KEY_LAST_RPT = 'pingLastRpt';     // + the report letter
const KEY_LAST_RDG = 'pingLastRdg';     // + the reading-kind letter
const KEY_LAST_MBP = 'pingLastMbp';     // + the morning-prompt letter
const KEY_LAST_STP = 'pingLastStp';     // + the strap-card letter
const KEY_LAST_RVC = 'pingLastRvc';     // + the review-card letter
const KEY_LAST_HDY = 'pingLastHdy';     // + the heard-from letter
const KEY_LAST_CXL = 'pingLastCxl';     // + the cancel-survey letter
const KEY_LAST_RVW = 'pingLastRvw';     // ISO date (Eastern) of the last review-ask ping
/** Written by ./tier.ts on first launch: this install's birthday. */
const KEY_TRIAL_STARTED = 'trialStartedAt';

/** A ping whose response nobody reads has no reason to hold a socket open on
 *  a bad connection. */
const TIMEOUT_MS = 6000;

/* ----------------------------------------------------------------- flags */

let kv: MMKV | null | undefined;
function store(): MMKV | null {
  if (kv !== undefined) return kv;
  try { kv = new MMKV({ id: FLAGS_ID }); } catch { kv = null; }
  return kv;
}
function read(key: string): string | undefined {
  try { return store()?.getString(key); } catch { return undefined; }
}
function write(key: string, value: string) {
  try { store()?.set(key, value); } catch { /* nothing to do; retries next launch */ }
}
function remove(key: string) {
  try { store()?.delete(key); } catch { /* nothing to do */ }
}

/* ------------------------------------------------------------ exclusion */

/**
 * Is this device excluded from every ping? A hidden switch in the Settings
 * support dump, for the owner's and testers' own phones: a Play license
 * tester's purchase is free and real as far as the store is concerned, and
 * nothing else can keep it off the dashboard. Survives "Clear all data" (it is
 * about the phone, not the journal) and not a reinstall.
 *
 * Covers every counter here, the offer fall-through reports included. It does
 * NOT cover `/fault`: a tester's crash is exactly the one worth hearing about.
 */
export function isPingExcluded(): boolean {
  return read(KEY_EXCLUDED) === '1';
}
export function setPingExcluded(on: boolean): void {
  if (on) write(KEY_EXCLUDED, '1');
  else remove(KEY_EXCLUDED);
}

function cohortDate(nowMs: number): string {
  const cohort = resolveCohort(read(KEY_COHORT), read(KEY_TRIAL_STARTED), nowMs);
  if (read(KEY_COHORT) !== cohort) write(KEY_COHORT, cohort);
  return cohort;
}

/* ------------------------------------------------------------------ wire */

/**
 * This build's version, or undefined if it cannot be read.
 *
 * Required rather than optional: a version that fails to resolve must land as
 * ABSENT, never as a wrong string, because it becomes a map key on the server
 * and a bogus key is a build that appears to exist.
 */
function appVersion(): string | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const v = require('expo-constants').default?.expoConfig?.version;
    if (!v) return undefined;
    // The OTA iteration rides as a fourth part (lib/otaRevision): 2.3.0.2.
    const { embedded, revision } = currentOta();
    return buildVersion(v, embedded, revision);
  } catch {
    return undefined;
  }
}

/**
 * Fire one ping. Resolves true only if the server actually took it.
 *
 * Tier and version are stamped HERE rather than by each caller, which is the
 * only reason "every ping carries them" is a fact about the app and not a
 * convention four call sites are each expected to remember. A route added later
 * gets them for free; a route cannot forget them.
 *
 * Tier is read at the moment of the send, so it is the state the install was in
 * when the event happened — a purchase mid-session moves the NEXT ping, which
 * is what makes a cohort's drift from F to P a conversion curve.
 */
async function send(kind: PingKind, cohort: string, slot?: SlotCode, evidence?: 'V' | 'S', door?: DoorCode): Promise<boolean> {
  // Reported as delivered so no caller retries it forever: the event did
  // happen, this phone just does not count.
  if (isPingExcluded()) return true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const url = pingUrl(
    kind, cohort, platformCode(Platform.OS), slot, tierCode(getTier()), appVersion(), evidence, door,
  );
  try {
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    return res.ok;
  } catch {
    return false;   // offline, DNS, timeout — all the same to us
  } finally {
    clearTimeout(timer);
  }
}

/* --------------------------------------------------------------- pinging */

/**
 * One in-flight guard per route, and every route needs one.
 *
 * The "sent" flag is written only on success, so between the check and the
 * write there is a window in which a second caller reads a flag that is not
 * there yet and sends the same ping again. `pingOpen` is called from two places
 * and has always been guarded; the subscribe ping was not, and Android found the hole:
 * Play's purchase sheet is a separate ACTIVITY, so completing a purchase
 * backgrounds and re-foregrounds the app, and within the same second the
 * purchase listener, the AppState handler here and the entitlement refresh in
 * ./iap all call it — three calls, one flag, written last. iOS renders
 * StoreKit in-process, never leaves the foreground, and so only ever made the
 * one call, which is why a real Android purchase counted twice and an iOS one
 * did not. Since there is no identifier the server cannot de-duplicate, so a
 * duplicate here is a permanent wrong number in the subscriber count.
 */
const inFlight: Record<string, boolean> = {};

/**
 * The daily counters, all of them, in one function.
 *
 * `flagKey` is the memory: whichever routes share one share a cap. That is the
 * distinction the two shapes of counter here turn on, and it is worth being
 * explicit about because both are correct and they measure different things.
 *
 * A **whole-route cap** (`open`, `cap`, `hrv`, `pay`) means one ping per install
 * per Eastern day for the WHOLE route, so a day's rows sum to the number of
 * people. That is what makes `hrv[day] / open[day]` a share of people, and it is
 * why the slot letter on those routes can only ever describe the FIRST event of
 * the day rather than the day.
 *
 * A **per-letter cap** (`not`, `pot`, `see`, the three offer routes) means one
 * ping per install per day per LETTER. Those routes carry flavours the user
 * genuinely chose between — a stand test is not an episode, Insights is not
 * Progress — and a whole-route cap would have silently dropped the second one
 * every time somebody did both. The trade is that the route's daily TOTAL is no
 * longer a headcount; each letter's count still is, which is the number anyone
 * actually wants.
 *
 * The in-flight guard is keyed the same way, and every route needs one: the
 * "sent" flag is written only on success, so between the check and the write
 * there is a window where a second caller reads a flag that is not there yet and
 * sends the same ping again. The subscribe ping learned this the hard way — Play's
 * purchase sheet is a separate ACTIVITY, so a completed purchase backgrounds and
 * re-foregrounds the app, and the purchase listener, the AppState handler and
 * the entitlement refresh all called it inside one second. iOS renders StoreKit
 * in-process, never leaves the foreground, and so only ever made the one call,
 * which is why a real Android purchase counted twice and an iOS one did not.
 * Since there is no identifier the server cannot de-duplicate, so a duplicate
 * here is a permanent wrong number.
 */
function pingDaily(kind: PingKind, flagKey: string, slot?: SlotCode): void {
  if (__DEV__) return;
  if (inFlight[flagKey]) return;
  const now = Date.now();
  if (!shouldPingDaily(read(flagKey), now)) return;
  inFlight[flagKey] = true;
  void (async () => {
    try {
      if (await send(kind, cohortDate(now), slot)) write(flagKey, easternDay(now));
    } finally {
      inFlight[flagKey] = false;
    }
  })();
}

/** A per-letter daily counter's memory key. A route with no letter to report
 *  falls back to the route's own key, so it simply behaves as a whole-route
 *  cap — the safe direction: never more than one ping. */
const slotKey = (base: string, slot?: SlotCode) => (slot ? `${base}${slot}` : base);

/**
 * Send today's open ping, unless this install already sent one today.
 *
 * The "sent" flag is written only on success, so a launch made in airplane
 * mode retries at the next foreground. The cost of that choice is a possible
 * double count when a response is lost after the server counted it — far rarer
 * than being offline, and it errs toward reporting a real user as present.
 */
async function pingOpen(): Promise<void> {
  if (inFlight.open) return;
  const now = Date.now();
  if (!shouldPingDaily(read(KEY_LAST_OPEN), now)) return;
  inFlight.open = true;
  try {
    if (await send('open', cohortDate(now))) write(KEY_LAST_OPEN, easternDay(now));
  } finally {
    inFlight.open = false;
  }
}

/* ------------------------------------------------------------ subscribers */

const PLANS = new Set<string>(['Y', 'M', 'P', 'F']);

function readSubscriberMemory(): SubscriberMemory {
  let pending: SubscriberMemory['pending'];
  try {
    const raw = read(KEY_SUB_PENDING);
    const v = raw ? JSON.parse(raw) : undefined;
    if (v && typeof v === 'object') {
      pending = {
        plan: PLANS.has(v.plan) ? v.plan : undefined,
        acked: !!v.acked,
        evidence: v.evidence === 'V' || v.evidence === 'S' ? v.evidence : undefined,
        txn: typeof v.txn === 'string' && v.txn ? v.txn : undefined,
        original: typeof v.original === 'string' && v.original ? v.original : undefined,
        door: typeof v.door === 'string' && /^[A-Z]$/.test(v.door) ? v.door : undefined,
      };
    }
  } catch { pending = undefined; }
  let reported: string[] | undefined;
  try {
    const raw = read(KEY_SUB_REPORTED);
    const v = raw ? JSON.parse(raw) : undefined;
    if (Array.isArray(v)) reported = v.filter((t) => typeof t === 'string');
  } catch { reported = undefined; }
  let reportedOriginals: string[] | undefined;
  try {
    const raw = read(KEY_SUB_ORIGINALS);
    const v = raw ? JSON.parse(raw) : undefined;
    if (Array.isArray(v)) reportedOriginals = v.filter((t) => typeof t === 'string');
  } catch { reportedOriginals = undefined; }
  return {
    pending,
    reported,
    reportedOriginals,
    lastSubDay: read(KEY_SUB_DAY) || undefined,
    subSent: read(KEY_SUB_SENT) === '1',
    rstSent: read(KEY_RST_SENT) === '1',
    lapseSeen: read(KEY_LAPSE_SEEN) || undefined,
    lastPlan: PLANS.has(read(KEY_LAST_PLAN) || '') ? read(KEY_LAST_PLAN) as PlanCode : undefined,
  };
}

function writeSubscriberMemory(m: SubscriberMemory) {
  if (m.pending) write(KEY_SUB_PENDING, JSON.stringify(m.pending));
  else remove(KEY_SUB_PENDING);
  if (m.subSent) write(KEY_SUB_SENT, '1'); else remove(KEY_SUB_SENT);
  if (m.rstSent) write(KEY_RST_SENT, '1'); else remove(KEY_RST_SENT);
  if (m.lapseSeen) write(KEY_LAPSE_SEEN, m.lapseSeen); else remove(KEY_LAPSE_SEEN);
  if (m.lastPlan) write(KEY_LAST_PLAN, m.lastPlan);
  if (m.reported && m.reported.length) write(KEY_SUB_REPORTED, JSON.stringify(m.reported));
  if (m.reportedOriginals && m.reportedOriginals.length) write(KEY_SUB_ORIGINALS, JSON.stringify(m.reportedOriginals));
  else remove(KEY_SUB_ORIGINALS);
  if (m.lastSubDay) write(KEY_SUB_DAY, m.lastSubDay);
}

/** A sale caught as a duplicate is reported as a fault, once per rule per
 *  session: the rule that caught it is the diagnosis (`original` means the
 *  store is minting new transactions inside one subscription, `day` that
 *  neither id caught it), and the Failures tab is the only place it can be
 *  read. Never through `logError`, which would spend the `err` counter. */
const dupSeen = new Set<string>();
function noteDuplicate(rule: 'txn' | 'original' | 'day', evidence?: string) {
  if (rule === 'txn' || dupSeen.has(rule)) return;   // the expected replay, not news
  dupSeen.add(rule);
  try { reportFault('ping.subDuplicate', `${rule} ${evidence ?? '-'}`); } catch { /* never let a report break this */ }
}

/**
 * The wall the paywall was last raised from, kept in memory.
 *
 * Set on EVERY raise, before the daily cap is even looked at: the `pay` ping
 * names the day's first wall, but a purchase has to be tied to the wall the
 * buyer was actually standing at, which may be the day's fourth.
 */
let lastWall: { code: SurfaceCode; at: number } | undefined;

/** The door a purchase of `sku` came through, or undefined when this session
 *  holds no buy tap for it (see `DoorCode`). A wall older than the tap window
 *  is not the wall this purchase was made at. */
function purchaseDoor(sku: string): DoorCode | undefined {
  const wall = lastWall && Date.now() - lastWall.at < TAP_WINDOW_MS ? lastWall.code : undefined;
  return doorCode(tapOriginFor(sku), wall);
}

/** A purchase this install made, from ./iap. Remembered on disk before
 *  anything is sent, so a phone killed between the store sheet and the ping
 *  still reports it on its next launch. */
function onPurchased(e: NewPurchaseEvent) {
  if (paywallBypassed()) return;
  const memory = readSubscriberMemory();
  const dup = duplicateOf(memory, e.txn, e.original);
  if (dup) { noteDuplicate(dup, e.evidence); return; }
  writeSubscriberMemory(notePurchase(
    memory, planCode(e.sku), e.acknowledged, e.evidence, e.txn, e.original, purchaseDoor(e.sku),
  ));
  void pingSubscriber();
}

/** When the store's current answer arrived, for the restore settle window. */
let answeredSeen: number | undefined;
let settleTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Send whichever subscriber ping this install owes (../lib/subscriberPing
 * decides), once the store has actually answered. Skips builds whose Pro
 * status came from a paywall bypass: nobody paid in a dev, TestFlight or
 * sideloaded build. One in-flight guard for all three routes: they share a
 * memory, and Android's purchase sheet is a separate activity whose return
 * calls this three times inside a second.
 */
async function pingSubscriber(): Promise<void> {
  if (inFlight.subscriber) return;
  if (paywallBypassed()) return;
  const iap = getIapState();
  if (!iap.ready) return;
  const now = Date.now();
  const plan = planCode(iap.activeSku);
  if (iap.isPro && plan && read(KEY_LAST_PLAN) !== plan) write(KEY_LAST_PLAN, plan);
  const answered = !!iap.answeredAt;
  if (answered && answeredSeen === undefined) {
    answeredSeen = now;
    // Come back once the replay window has passed; nothing else may call.
    if (!settleTimer) settleTimer = setTimeout(() => { void pingSubscriber(); }, RESTORE_SETTLE_MS + 500);
  }
  const memory = readSubscriberMemory();
  const step = subscriberStep(memory, {
    answered,
    isPro: iap.isPro,
    plan,
    settled: answeredSeen !== undefined && now - answeredSeen >= RESTORE_SETTLE_MS,
    today: easternDay(now),
    activeAcked: !!iap.activeAcked,
    tapRecent: hasRecentTap(),
  });
  if (!step) return;
  if (step.kind === 'lapse-seen') { writeSubscriberMemory({ ...memory, lapseSeen: step.day }); return; }
  if (step.kind === 'lapse-clear') { writeSubscriberMemory({ ...memory, lapseSeen: undefined }); return; }
  if (step.kind === 'drop-pending') { writeSubscriberMemory({ ...memory, pending: undefined }); return; }
  if (step.kind === 'drop-duplicate') {
    noteDuplicate('day', memory.pending?.evidence);
    writeSubscriberMemory({ ...memory, pending: undefined });
    return;
  }
  inFlight.subscriber = true;
  try {
    const sale = step.kind === 'sub' ? step : undefined;
    if (await send(step.kind, cohortDate(now), step.plan, sale?.evidence, sale?.door as DoorCode | undefined)) {
      writeSubscriberMemory(afterSend(readSubscriberMemory(), step.kind, step.plan, easternDay(now)));
    }
  } finally {
    inFlight.subscriber = false;
  }
}

/**
 * Send the one-per-install activation ping, from the moment this install's first
 * HRV reading COMPLETES (`finishSession`) — never from the moment one starts,
 * since a session that was abandoned produced nothing and is the opposite of an
 * activation, and never from the Save, since the measurement is what activated
 * them and filing it is a separate decision they may reasonably not make.
 *
 * Exported rather than driven from a subscription because there is no store
 * state to watch: the caller knows a reading just finished, and the flag here
 * makes every call after the first a no-op. Dev builds send nothing, the same
 * rule `initPing` applies to opens.
 */
export function pingActivation(source: string | undefined): void {
  if (__DEV__) return;
  if (inFlight.act) return;
  if (read(KEY_ACT_SENT) === '1') return;
  inFlight.act = true;
  void (async () => {
    try {
      if (await send('act', cohortDate(Date.now()), methodCode(source))) write(KEY_ACT_SENT, '1');
    } finally {
      inFlight.act = false;
    }
  })();
}

/**
 * Send today's capture-STARTED ping, unless this install already sent one today.
 *
 * Fired from `beginCollection` in features/hrv/sessionStore.ts — the moment the
 * timer actually runs, not the moment the setup card opened. Opening a card and
 * backing out is browsing; this counter is for readings that genuinely began and
 * therefore genuinely could have been finished.
 *
 * It lives in the ENGINE rather than in a view for the same reason the session
 * itself does: a reading can be minimized, restored, backgrounded and finished
 * from three different places, and a counter mounted in one of them would miss
 * the others.
 */
export function pingCaptureStarted(source: string | undefined): void {
  pingDaily('cap', KEY_LAST_CAP, methodCode(source));
}

/**
 * Send today's capture-COMPLETED ping, unless this install already sent one
 * today.
 *
 * Fired from `finishSession`, which is the ONE path out of a running reading —
 * the timer reaching the duration and the user tapping Finish both go through
 * it, and it early-returns once finished, so a completion cannot be counted
 * twice. Abandoning instead calls `endSession`, which pings nothing: that is
 * exactly the gap `pingCaptureStarted` above exists to make visible.
 *
 * NOT fired on Save. The measurement is the event; whether the results card
 * survived long enough to be filed is a different fact about a different moment,
 * and counting it here silently dropped every reading that was discarded or lost
 * to a closing sheet stack.
 *
 * The sensor letter names THIS capture, which the daily cap makes the first
 * completion of the day rather than a summary of the day — a person who straps
 * up in the morning and checks on the camera at night counts once, as a strap.
 * The dashboard reads it that way; nothing here is allowed to pretend otherwise.
 *
 * The flag is written only on success, so a reading finished offline is
 * re-counted by the next one that day rather than being lost — and if there is
 * no next one, the day simply reports what it could see. The same trade
 * `pingOpen` makes, and it errs the same way: toward reporting a real reading.
 */
export function pingCaptureCompleted(source: string | undefined): void {
  pingDaily('hrv', KEY_LAST_HRV, methodCode(source));
}

/**
 * The wrist route's counterpart to the pair above: a reading taken ON a watch,
 * with the phone never asked to run a session at all.
 *
 * The phone-side counters live in `sessionStore` because that is the one path a
 * phone-driven reading can start from. A watch reading has no such path — the
 * wearer starts it on the wrist, walks away, and the whole beat-to-beat series
 * arrives in one message when it finishes. Counted only where the session runs,
 * those readings were invisible: no `hrv` row, and worse, an install whose FIRST
 * ever reading was taken this way never registered as activated at all. That is
 * the normal way to use the Garmin app and a normal way to use the Apple Watch,
 * so the two receivers call this from their arrival path.
 *
 * It fires the STARTED ping as well as the completed one, and that is the whole
 * design decision here. A reading that arrives did begin — we simply learned of
 * the start and the finish in the same instant — and `hrv / cap` is read as a
 * completion rate, so crediting the completion alone would let `hrv` exceed
 * `cap` and turn a rate into a number above 100%. What this cannot see is a
 * wrist reading that was ABANDONED: the watch sends nothing, so the completion
 * rate is measured only over phone-driven sessions and reads high for the watch
 * sensors. That is a disclosure, not a distortion of the headcount, which is
 * what `hrv` is actually for.
 *
 * Both daily routes are capped per install per Eastern day, so a wrist reading
 * landing after a phone-driven one adds nothing, and activation is capped per
 * install ever — no call here can double count.
 *
 * The CALLER decides whether the reading belongs to today (`dayKey ===
 * todayKey()`). A watch that queued a reading while the app was closed can
 * deliver last night's on this morning's launch, and counting that as measuring
 * today would put a reading on the wrong day — the one thing the daily counters
 * cannot recover from.
 */
export function pingWristReading(source: string | undefined): void {
  pingCaptureStarted(source);
  pingCaptureCompleted(source);
  pingActivation(source);
  // A wrist reading is filed the moment it arrives, so it is saved too.
  pingReadingSaved(source);
}

/**
 * Send today's reading-SAVED ping, unless this install already sent one today.
 *
 * The third phase, and a route of its own for the reason started and completed
 * each have one: they are read against each other. `hrv` fires when a reading
 * FINISHES, before anything has judged its beats, so a phone whose every
 * reading is refused shows a full set of completed captures; this fires only
 * when an entry is actually written to the journal — filed by the app, kept by
 * the user from a refusal, or arrived from the wrist. `sav / hrv` is therefore
 * the share of finished readings that became one, per sensor, and the gap is
 * exactly the readings the app declined.
 *
 * Capped like its two twins, once per install per Eastern day for the whole
 * route, so `sav[day] / open[day]` is a share of people and the sensor letter
 * names the day's first SAVED reading — which need not be the sensor that was
 * tried first, and that difference is the point.
 */
export function pingReadingSaved(source: string | undefined): void {
  pingDaily('sav', KEY_LAST_SAV, methodCode(source));
}

/**
 * Send today's paywall ping — the first time in an Eastern day that a locked
 * surface raises the card — carrying one letter for WHICH surface raised it.
 *
 * Fired from `usePaywall()` (features/Paywall.tsx), the single choke point every
 * locked surface in the app already goes through, so a new lock cannot ship
 * without a source name and no lock can be counted twice for one tap.
 *
 * Capped once per day like the open and HRV routes, and for the same reason:
 * uncapped it would count TAPS, and a frustrated user tapping a locked range
 * four times would read as four people meeting a wall. Capped, `pay[day] /
 * open[day]` is a share of the people who were there — the same shape as
 * measuring — and the surface letter names the day's FIRST wall. That is a real
 * limit and the dashboard says so: it is the wall they met, not every wall they
 * met, and the honest question it answers is "what is the app's front door to
 * Pro", not "how often is each feature locked".
 *
 * Deliberately fired for EVERY tier, not just free. A trial user meeting a wall
 * is the same event and a more urgent one; a pro user reaching it means the
 * paywall came up for somebody who has already paid, which is a bug, and the
 * counter that would have hidden it is the one that filtered by tier.
 */
export function pingPaywall(surface: string | undefined): void {
  const code = surfaceCode(surface);
  if (code) lastWall = { code, at: Date.now() };
  pingDaily('pay', KEY_LAST_PAY, code);
}

/**
 * Send today's notification-enabled ping: `'reminder'` for the morning nudge,
 * `'crash'` for the rest warning, `'pacing'` for pacing alerts.
 *
 * Fired only when one is turned ON and only once the OS schedule actually
 * succeeded — on iOS `scheduleNotificationAsync` throws when the app is not
 * authorized, so a ping sent on the tap rather than on the result would count
 * an ask that produced no notification at all. Turning one OFF sends nothing:
 * this counter is for whether the ask is accepted.
 *
 * Per-letter cap, so somebody who accepts both in one sitting is counted for
 * both. They are separate decisions and one of them is much easier to say yes
 * to than the other.
 */
export function pingNotifyEnabled(kind: 'reminder' | 'crash' | 'pacing'): void {
  const slot = notifyCode(kind);
  pingDaily('not', slotKey(KEY_LAST_NOT, slot), slot);
}

/**
 * Send today's POTS ping when a capture COMPLETES — `'stand'` for the stand
 * test, `'episode'` for an orthostatic episode capture.
 *
 * On completion rather than on save, the same rule the HRV pair follows and for
 * the same reason: the capture is the event.
 *
 * Per-letter cap, because a stand test and an episode are not two flavours of
 * one thing. One is a protocol somebody sat down to run; the other is a symptom
 * they were having and reached for the phone during. Pooling them under a
 * single daily cap would drop whichever came second, which on a bad day is
 * exactly the one worth knowing about.
 */
export function pingPots(kind: 'stand' | 'episode'): void {
  const slot: PotsCode | undefined = kind === 'stand' ? 'T' : kind === 'episode' ? 'E' : undefined;
  pingDaily('pot', slotKey(KEY_LAST_POT, slot), slot);
}

/**
 * Send today's view ping when a gated view is opened: `'insights'` or
 * `'progress'`.
 *
 * Fired for EVERY tier, and that is the point — for a free user this is the
 * demand side of the same question the paywall counter answers from the supply
 * side, and for a paying one it is whether the thing they paid for is the thing
 * they use. Filtering either out would leave a number that cannot be compared
 * with itself across a conversion.
 *
 * Per-letter cap: somebody who opens both in a day is counted for both, so each
 * letter's count is a headcount for that view.
 */
export function pingViewOpened(view: 'insights' | 'progress' | 'pacing' | 'reports'): void {
  const slot: ViewCode | undefined =
    view === 'insights' ? 'I' : view === 'progress' ? 'P' : view === 'pacing' ? 'B' : view === 'reports' ? 'R' : undefined;
  pingDaily('see', slotKey(KEY_LAST_SEE, slot), slot);
}

/**
 * The four journal-and-feature routes. All capped per LETTER, for the reason
 * `not`, `pot` and `see` are: each letter is a separate thing somebody chose to
 * do, so each letter's count is a headcount and the route's total is not.
 *
 * A call that maps to no letter sends NOTHING, rather than falling back to the
 * route's own key the way the routes above do. A letterless `log` ping would be
 * "logged something we cannot name", which answers none of the questions the
 * route exists for — and `logCode` returns undefined on purpose for most
 * reading types.
 */
function pingPerLetter(kind: 'log' | 'use' | 'fnd' | 'rpt' | 'rdg' | 'mbp' | 'stp' | 'rvc' | 'hdy' | 'cxl', base: string, slot: SlotCode | undefined): void {
  if (!slot) return;
  pingDaily(kind, slotKey(base, slot), slot);
}

/**
 * Something was logged by hand: a night of sleep, an activity, a med or
 * supplement, a symptom, water, salt, a bowel movement, or a blood pressure / resting
 * heart rate reading (`type` picks those two out of `'readings'`).
 *
 * Callers fire it for NEW user-entered data only. An edit, a live capture, or a
 * row brought in from Apple Health / Health Connect is not somebody deciding to
 * write something down, and counting imports would make a year's backfill look
 * like the most engaged day an install ever had.
 */
export function pingLogged(kind: LogKind, type?: string): void {
  pingPerLetter('log', KEY_LAST_LOG, logCode(kind, type));
}

/** A feature was used: `'milestones'` (the sheet opened), `'protocol'` (the
 *  clean-day protocol saved) or `'pacing'` (the budget sheet opened by somebody
 *  who can read it — the locked half of that same tap is `pingViewOpened`). */
export function pingFeature(feature: 'milestones' | 'protocol' | 'pacing' | 'unpause' | 'cycle' | 'cpap' | 'experiment-start' | 'experiment-keep' | 'experiment-end' | 'experiment-past' | 'experiment-trigger'): void {
  pingPerLetter('use', KEY_LAST_USE, featureCode(feature));
}

/** An Insights finding was opened into its deep-dive card. Fired from the
 *  sheet itself, so every row that opens one is covered. */
export function pingFinding(finding: 'early' | 'unconfirmed' | 'change' | 'correlation' | 'experiment-insights' | 'experiment-journal' | 'experiment-past'): void {
  pingPerLetter('fnd', KEY_LAST_FND, findingCode(finding));
}

/** An AI report was built: `'data'` (data for prompt), `'overall'` (the full
 *  health report) or `'doctor'` (the medical summary), from the Insights sheet
 *  or the Report tab (`from`), which picks the letter. */
export function pingReport(report: 'data' | 'overall' | 'doctor' | 'appointment' | 'crash' | 'impact', from: ReportOrigin = 'insights'): void {
  pingPerLetter('rpt', KEY_LAST_RPT, reportCode(report, from));
}

/** A doctor PDF was MADE (the file exists): `A` Autonomic, `S` Stand Test,
 *  `E` Meds & Activities, `Y` Symptom. Same route as the AI reports. */
export function pingPdfReport(kind: 'visit' | 'stand' | 'meds' | 'symptoms'): void {
  pingPerLetter('rpt', KEY_LAST_RPT, pdfCode(kind));
}

/**
 * An HRV reading COMPLETED, by kind: the day's first baseline (`M`), a later
 * baseline (`B`) or a training reading (`T`). Fired wherever the capture
 * completed counter fires — the session engine and the two wrist receivers —
 * and, like them, only for a reading taken today. The caller decides
 * `firstBaselineToday` (see `isFirstBaseline` in lib/ping.ts), since only it
 * knows whether the reading has already been written.
 */
export function pingReadingKind(kind: 'hrv' | 'breathHrv', firstBaselineToday: boolean): void {
  pingPerLetter('rdg', KEY_LAST_RDG, readingKindCode(kind, firstBaselineToday));
}

/** What the morning baseline prompt card got: shown, "Take reading", "Not
 *  today", or closed with the ✕. */
export function pingMorningPrompt(action: 'shown' | 'take' | 'closed'): void {
  pingPerLetter('mbp', KEY_LAST_MBP, morningPromptCode(action));
}

/**
 * The review request card: `'shown'` when it is raised, then whichever of
 * `'review'` / `'note'` / `'dismissed'` answered it.
 *
 * The card is raised at most once per install ever and answered at most once,
 * so the daily cap is doing almost nothing here — it is kept because the rule
 * is per-letter for every route of this shape, and because a card that STANDS
 * across days (see `lib/review/card.ts`) would otherwise re-report itself as
 * shown on every launch until it is answered.
 */
export function pingReviewCard(action: 'shown' | 'review' | 'note' | 'dismissed'): void {
  pingPerLetter('rvc', KEY_LAST_RVC, reviewCardCode(action));
}

/** "How did you hear about Autonomic?": `'shown'` when the card is raised,
 *  then one answer, or `'dismissed'` when it closed without one. */
export function pingHeardFrom(action: HeardFromAnswer | 'shown' | 'dismissed'): void {
  pingPerLetter('hdy', KEY_LAST_HDY, heardFromCode(action));
}

/**
 * The "Other" answer to "How did you hear about Autonomic?", as typed:
 * `POST /ping/hdt/{code}` with `{ text }`. The letter `O` is counted on the
 * `hdy` route as usual; this is the words behind it, read back only through
 * the authenticated dashboard API. Sent once, no retry: the count already
 * landed, and a lost sentence is not worth a queue. Dev builds and excluded
 * devices send nothing, like every ping.
 */
export function postHeardFromText(text: string): void {
  const t = text.trim().slice(0, 200);
  if (!t || __DEV__ || isPingExcluded()) return;
  const url = pingUrl(
    'hdt', cohortDate(Date.now()), platformCode(Platform.OS), undefined, tierCode(getTier()), appVersion(),
  );
  void post(url, { text: t });
}

/**
 * A note written on the review request card instead of a review:
 * `POST /ping/rvt/{code}` with `{ text }`. The card's `N` letter is counted on
 * `rvc` when the door is chosen; this is the words, read back only through the
 * authenticated dashboard API (REVIEW_NOTES). Resolves true only when the
 * server took it, so the sheet can say so. A dev build is told yes and sends
 * nothing; an excluded device sends nothing either.
 */
export async function postReviewNote(text: string): Promise<boolean> {
  const t = text.trim().slice(0, 2000);
  if (!t) return false;
  if (__DEV__ || isPingExcluded()) return true;
  const url = pingUrl(
    'rvt', cohortDate(Date.now()), platformCode(Platform.OS), undefined, tierCode(getTier()), appVersion(),
  );
  return post(url, { text: t });
}

/** The cancellation survey: `'shown'`, the reason, `'dismissed'` for a close
 *  with no reason, then what was done on the follow-up card. */
export function pingCancel(action: CancelReason | CancelAction): void {
  pingPerLetter('cxl', KEY_LAST_CXL, cancelCode(action));
}

/**
 * The cancellation survey's body: typed words and, for a technical or accuracy
 * reason, this phone's build + redacted error log (`cancelBody`). `POST
 * /ping/cxt/{code}`, read back only through the authenticated dashboard API.
 * Sent once, no retry. Dev builds and excluded devices send nothing.
 */
export function postCancelFeedback(body: CancelBody): void {
  if (__DEV__ || isPingExcluded()) return;
  const url = pingUrl(
    'cxt', cohortDate(Date.now()), platformCode(Platform.OS), undefined, tierCode(getTier()), appVersion(),
  );
  void post(url, body);
}

/** The strap suggestion card: shown after failed `'camera'` or `'garmin'`
 *  readings, or its Amazon link `'tapped'`. */
export function pingStrapCard(action: 'camera' | 'garmin' | 'tapped'): void {
  pingPerLetter('stp', KEY_LAST_STP, strapCardCode(action));
}

/**
 * The store review prompt was REQUESTED — never "shown", because neither store
 * will say. `requestReview()` returns nothing on iOS, which silently swallows
 * everything past three prompts a year, and Play's flow reports "complete"
 * whether or not a card was drawn. So this is the one fact the app actually
 * knows, and the dashboard reads it as asks, with that ceiling stated: on iOS
 * the shown count is at most this and may be lower.
 *
 * Fired from `maybeAskForReview` (lib/review) only once every eligibility rule
 * has passed and the ask has been stamped, so it moves exactly when the ask
 * does — at most once per app version and ~120 days apart — and never for the
 * dev-only forced prompt, which stamps nothing. No letter: there is one
 * trigger, and the platform already rides every ping. Whole-route daily cap,
 * so the day's total is a headcount like `open`'s.
 */
export function pingReviewAsked(): void {
  pingDaily('rvw', KEY_LAST_RVW);
}

/**
 * Say once, ever, that something on this install failed.
 *
 * ONCE PER INSTALL and never repeated, which is a deliberately blunt shape. It
 * says how many installs are having a bad time and nothing whatsoever about
 * what went wrong: there is no tag, no message and no count, because a tag is a
 * string this app chose and a message is a string it did not, and neither
 * belongs in a counter that carries no identifier. The support dump is where a
 * failure is diagnosed (`collectApp.ts`), from the user's own phone, with their
 * consent — this only says how many phones would have one worth reading.
 *
 * Called from `logError`, so it must be as close to free as a call can be: the
 * flag read is the first thing it does, and after the first failure every later
 * call returns immediately without touching the network. Its own failure is
 * silent like every other ping's, and — the part that matters — it must never
 * route back into `logError`, or a failing network turns one error into a loop.
 */
export function pingErrorSeen(): void {
  if (__DEV__) return;
  if (read(KEY_ERR_SENT) === '1') return;
  if (inFlight[KEY_ERR_SENT]) return;
  inFlight[KEY_ERR_SENT] = true;
  void (async () => {
    try {
      if (await send('err', cohortDate(Date.now()))) write(KEY_ERR_SENT, '1');
    } finally {
      inFlight[KEY_ERR_SENT] = false;
    }
  })();
}

/**
 * The offer funnel: shown, then dismissed or accepted. `'annual'` is the
 * half-off annual window, `'founder'` the founding-member card, `'holiday'` the
 * dated Black Friday card.
 *
 * Three routes rather than one route with a phase letter, the same call the
 * capture pair makes: these are read AGAINST each other (`oac / osh` is the
 * offer's conversion, `odm / osh` its rejection) and a route is the one
 * distinction a consumer cannot accidentally pool away.
 *
 * "Accepted" means the user tapped the offer's own buy button — it is a
 * statement about the card, not about money. Whether the purchase then went
 * through is the `sub` counter's question, and keeping the two separate is what
 * makes the gap between them (store sheet abandoned, payment declined) visible
 * instead of silently folded into the offer's conversion rate. `ofl` below is
 * that gap reported from the inside, with the store's reason attached.
 *
 * Per-letter caps, so the offers never mask each other — though in practice
 * no two of them can be on screen at once, by their own design.
 */
export function pingOfferShown(offer: OfferName): void {
  offerPing('osh', offer);
}
export function pingOfferDismissed(offer: OfferName): void {
  offerPing('odm', offer);
}
export function pingOfferAccepted(offer: OfferName): void {
  offerPing('oac', offer);
}

/** The offer cards the app raises on its own initiative. Not the paywall, which
 *  nothing shows and nothing dismisses, and which therefore rides the FAILURE
 *  route alone (see OfferCode in ../lib/ping). */
type OfferName = 'annual' | 'founder' | 'holiday';

function offerPing(kind: 'osh' | 'odm' | 'oac', offer: OfferName): void {
  const slot = offerCode(offer);
  pingDaily(kind, slotKey(`${KEY_LAST_OFF}${kind}`, slot), slot);
}

/* ------------------------------------------------ offers that fell through */

/** Reports one launch may create. Each needs a tap on a buy button, so this
 *  guards against a bug, not against a person. */
const OFL_MAX_PER_LAUNCH = 12;
/** Undelivered reports kept for retry, oldest dropped first. */
const OFL_QUEUE_MAX = 10;
let oflCreated = 0;

/** A queued report. A `timeout` also carries `sku`, `slot` and `holdUntil`
 *  while it is held (see lib/offerHold.ts). */
type QueuedOfl = HeldOfl;

function readOflQueue(): QueuedOfl[] {
  try {
    const v = JSON.parse(read(KEY_OFL_QUEUE) || '[]');
    return Array.isArray(v) ? v.filter((q) => q && typeof q.url === 'string' && q.body) : [];
  } catch {
    return [];
  }
}
function writeOflQueue(q: QueuedOfl[]) {
  write(KEY_OFL_QUEUE, JSON.stringify(q.slice(-OFL_QUEUE_MAX)));
}

async function post(url: string, body: unknown): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * An offer was ACCEPTED (`oac`) and the purchase did not become a subscription:
 * `POST /ping/ofl/{code}` with the offer letter in the slot and a JSON body
 * saying which way it fell through and, in the store's own words, why (see
 * `OfferFailureBody`).
 *
 * The one ping with a body. What it may carry is fixed by `offerFailureBody`:
 * the billing library's own enumerations and a redacted message, nothing about
 * the person and nothing from the journal.
 *
 * Wired to `onPurchaseOutcome` in ./iap, and only for attempts carrying an
 * origin (the offer cards and the paywall); anything else is dropped here.
 *
 * Two shapes of count, the same split the fault route makes. EVERY attempt is
 * reported, because a person who is declined three times has told us three
 * things; `d` rides only the first report per offer per Eastern day, so the day
 * counter is a headcount directly comparable with `oac`.
 *
 * A `timeout` is HELD in the queue until the buy tap's window
 * (`TAP_WINDOW_MS`) ends, and withdrawn unsent if the store confirms a purchase
 * of the tapped SKU inside it (lib/offerHold.ts): a sheet that outlived the
 * two-minute watchdog — slow Face ID, a bank's SCA page — and then sold was
 * reported as a fall-through AND as a sale. Its day claim is made on release,
 * not at creation. Every other outcome is reported as soon as it is known.
 *
 * QUEUED, not fire-and-forget like every other ping. `network-error` is one of
 * the likeliest reasons a purchase fails, and it is the one moment our own
 * request is likely to fail too, so a report that does not land is kept and
 * retried on the next foreground. The URL (tier, version) and the day claim are
 * fixed when the attempt ends, not when the report finally lands.
 */
export function reportOfferOutcome(o: {
  origin?: string; outcome: PurchaseOutcome; error?: unknown; sku?: string; tappedAt?: number;
}): void {
  if (__DEV__) return;
  if (o.outcome === 'purchased') return;
  const slot = offerCode(o.origin);
  if (!slot) return;
  // A bypassed build cannot reach the store at all, so every attempt there
  // "fails" with the bypass's own message. That is not a funnel.
  if (paywallBypassed()) return;
  if (isPingExcluded()) return;
  if (oflCreated >= OFL_MAX_PER_LAUNCH) return;
  oflCreated += 1;
  try {
    const now = Date.now();
    const url = pingUrl(
      'ofl', cohortDate(now), platformCode(Platform.OS), slot, tierCode(getTier()), appVersion(),
    );
    const id = `${now}-${oflCreated}`;
    // A timeout is HELD until the buy tap's window ends: a sheet that outlived
    // the watchdog can still end in a purchase, and a purchase of the same SKU
    // inside the window withdraws the report (`withdrawHeldTimeouts`). Its day
    // claim waits for the release, so a withdrawn timeout spends nothing.
    const holdUntil = o.sku ? holdUntilFor(o.outcome, o.tappedAt) : undefined;
    if (holdUntil !== undefined && holdUntil > now) {
      writeOflQueue([
        ...readOflQueue(),
        { id, url, body: offerFailureBody(o.outcome, o.error, false), sku: o.sku, slot, holdUntil },
      ]);
      armOflRelease();
      return;
    }
    const dayKey = `${KEY_LAST_OFL}${slot}`;
    const ownsDay = shouldPingDaily(read(dayKey), now);
    // Claimed at creation rather than on delivery: the queue is what delivers
    // it, and claiming later would let a second attempt made while the first is
    // still queued offline claim the same day again.
    if (ownsDay) write(dayKey, easternDay(now));
    writeOflQueue([
      ...readOflQueue(),
      { id, url, body: offerFailureBody(o.outcome, o.error, ownsDay) },
    ]);
  } catch {
    return;
  }
  void flushOfferFailures();
}

/** The store confirmed a purchase: a held timeout for the same SKU was not an
 *  offer falling through after all, so it is withdrawn unsent. */
function withdrawHeldTimeouts(e: NewPurchaseEvent): void {
  try {
    const q = readOflQueue();
    const kept = dropConfirmed(q, e.sku, Date.now());
    if (kept.length !== q.length) writeOflQueue(kept);
  } catch { /* a reporter must never break a purchase */ }
}

/** Release held reports whose window has ended, claiming the day headcount
 *  for their offer letter at that moment if nothing else has today. */
function releaseHeldOfl(now: number): void {
  const q = readOflQueue();
  const free = new Set<string>();
  for (const item of q) {
    if (item.slot && item.holdUntil !== undefined && !isHeld(item, now)
      && shouldPingDaily(read(`${KEY_LAST_OFL}${item.slot}`), now)) free.add(item.slot);
  }
  const { queue, claimed } = releaseDue(q, now, free);
  if (queue.some((item, i) => item !== q[i])) writeOflQueue(queue);
  for (const slot of claimed) write(`${KEY_LAST_OFL}${slot}`, easternDay(now));
}

/** Wake when the next held report comes due, so an app left open delivers it
 *  without waiting for a foreground. A relaunch or foreground also releases. */
let oflReleaseTimer: ReturnType<typeof setTimeout> | undefined;
function armOflRelease(): void {
  if (oflReleaseTimer) clearTimeout(oflReleaseTimer);
  oflReleaseTimer = undefined;
  const now = Date.now();
  const at = nextReleaseAt(readOflQueue(), now);
  if (at === undefined) return;
  oflReleaseTimer = setTimeout(() => {
    oflReleaseTimer = undefined;
    void flushOfferFailures();
  }, Math.max(0, at - now) + 1_000);
}

/** Deliver queued reports in order, stopping at the first that does not land so
 *  the rest wait for the next foreground rather than failing one by one. */
async function flushOfferFailures(): Promise<void> {
  if (inFlight.ofl) return;
  inFlight.ofl = true;
  try {
    releaseHeldOfl(Date.now());
    for (const item of readOflQueue()) {
      // A held report waits for its window and never blocks the ones behind it.
      if (isHeld(item, Date.now())) continue;
      if (!(await post(item.url, item.body))) break;
      writeOflQueue(readOflQueue().filter((q) => q.id !== item.id));
    }
  } catch {
    /* storage unreadable: try again on the next foreground */
  } finally {
    inFlight.ofl = false;
    armOflRelease();
  }
}

/* ------------------------------------------------------ giveaway sign-up */

/**
 * `POST /ping/gvw/{code}`: the giveaway sign-up, with its body built by
 * `giveawayBody` in ../lib/giveaway. Resolves true only when the server says
 * the row was written — unlike every ping here, this one answers, because the
 * card says "You're signed up" only once that is true.
 *
 * Deliberately NOT subject to `__DEV__` or to the exclusion switch: it is a
 * sign-up the user asked for, not a count, and a development build must be able
 * to exercise it (its row is marked `dev` instead). The memory of what was sent
 * lives in ./giveaway.
 */
export function postGiveaway(body: unknown): Promise<boolean> {
  const url = pingUrl(
    'gvw', cohortDate(Date.now()), platformCode(Platform.OS), undefined, tierCode(getTier()), appVersion(),
  );
  return post(url, body);
}

/* ---------------------------------------------------------- access code */

export type AccessCodeAnswer =
  | { status: 'ok'; days: number }
  | { status: 'offer' }         // a promo code: offer the $24.99 year, nothing spent yet
  | { status: 'used' }
  | { status: 'invalid' }
  | { status: 'unreachable' };

/**
 * `POST /ping/cde/{code}`: ask the server what an access code is worth. The
 * body is the code the user typed and nothing else.
 *
 * The answers must stay distinct: a 409 is a code somebody has already
 * redeemed (a code works once, anywhere), a 404 is no such code, and both are
 * different sentences on the card from a request that never got an answer.
 * `offer` is a promo code, which the check does NOT spend: it is spent by a
 * second call with `purchased` once the store confirms the purchase. Like the giveaway it is exempt from `__DEV__` and the
 * exclusion switch (the user asked for it; a dev build is marked instead and
 * does not move the code's count).
 */
export async function postAccessCode(code: string, purchased = false): Promise<AccessCodeAnswer> {
  const url = pingUrl(
    'cde', cohortDate(Date.now()), platformCode(Platform.OS), undefined, tierCode(getTier()), appVersion(),
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // `purchased` spends a promo code once the store confirmed the purchase.
      body: JSON.stringify(purchased ? { code, dev: __DEV__, purchased: true } : { code, dev: __DEV__ }),
      signal: controller.signal,
    });
    if (res.status === 409) return { status: 'used' };
    if (res.status === 404 || res.status === 400) return { status: 'invalid' };
    if (!res.ok) return { status: 'unreachable' };
    const body = await res.json();
    if (body?.ok === true && body?.offer === 'promo') return { status: 'offer' };
    const days = Math.round(Number(body?.days));
    return body?.ok === true && days > 0 ? { status: 'ok', days } : { status: 'unreachable' };
  } catch {
    return { status: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

let started = false;

/**
 * Call once at app start, after `initIap()` and `initTier()` (the cohort is
 * read from the stamp the latter writes).
 *
 * Runs on launch and on every return to the foreground: the foreground pass is
 * what catches an app that was merely backgrounded across midnight, which for
 * a daily journal is the common case rather than the edge one.
 */
export function initPing(): void {
  if (started || __DEV__) return;   // a dev build's opens are not users
  started = true;
  void pingOpen();
  void pingSubscriber();
  subscribeIap(() => { void pingSubscriber(); });
  onNewPurchase(onPurchased);
  onNewPurchase(withdrawHeldTimeouts);
  onPurchaseOutcome(reportOfferOutcome);
  void flushOfferFailures();
  try {
    RNAppState.addEventListener('change', (s) => {
      if (s !== 'active') return;
      void pingOpen();
      void pingSubscriber();
      void flushOfferFailures();
    });
  } catch { /* no AppState here (jest / bare node) */ }
}
