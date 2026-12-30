# Changelog

App versions for **Autonomic Journal** (`mobile/`). Newest first.

This file is the engineering record. The **customer-facing** release notes shown
in the app's "What's new" card are a separate, deliberately plainer log in
`mobile/src/lib/whatsNew.ts` — update it whenever `version` in `mobile/app.json`
crosses to a new `x.x` (a unit test fails if the shipping minor has no entry).

## Unreleased

- **A logged activity was charged to the pacing budget twice** (reported by a user Dec 30:
  a walk or cooking, logged with a time and a min and max heart rate over what the Apple
  Watch had already recorded). `buildBurn` only took an activity's minutes off the
  heart-rate row when the entry carried an AVERAGE heart rate above the exertion line,
  and errands and every user-created activity have no average field; upright time came
  off for walk, run and hike alone. The day now also stores WHEN its minutes above the
  line fell (`DayLoad.hrAboveSlots`, ten-minute slots), and `loggedOverlap` matches each
  activity to the watch's minutes by time of day. A minute is charged once, at the dearer
  of the two prices, so logging something never doubles it and never makes a hard stretch
  cheaper either. Entries with an average heart rate above the line keep the old
  heart-rate rule. `PRICE_VERSION` 5 fills the slots in for the last 42 days from their
  stored curves, so past double charges come off too. The match uses the entry's time as
  its START, so one left at the time it was logged is not matched. **JS only**.

- **A deleted medication stayed on the clean-day protocol** (same report: sodium, deleted
  after moving to the salt tracker). `deleteType` left the key in the protocol, and the
  editor lists only types that exist, so the requirement could not be unticked and failed
  every day. Deleting a type now drops it from the protocol (`lib/protocolTypes.ts`, pure
  + tested), and `migrate` repairs journals already stuck, on load. **JS only**.

- **Any HRV reading can be switched between Baseline and Training** in its edit form. The
  "Kind of reading" control only appeared on Apple Watch and Garmin readings, so a strap,
  camera or hand-entered one started under the wrong kind could only be deleted.
  `withKind` now carries the average heart rate across, since the two types keep it under
  different keys (`avgHr` / `hr`) and a hand-entered reading holds only its own. The
  question on the card is still asked only of undecided wrist readings. **JS only**.

- **A training reading taken right after the baseline came back as the baseline** (Apple
  Watch; reported by a user Dec 30). The watch-sync card accepts a sample up to three
  minutes before the session, so a baseline that had just ended qualified, and it was
  already in Apple Health while the training series was still on the watch. The card
  showed the baseline's numbers as the training result and, since the sample's key
  matched, rewrote the baseline entry as Training; the real training reading then arrived
  through the Health import and was labelled Training too. A sample that was over before
  the session began is now never taken automatically (`reachesSession`), and one already
  filed under a chosen kind is not offered in "Found in Apple Health today" either. The
  quiet import had the same gap: `claimWatchIntent` now takes the sample's end and
  refuses one that ended before the session. Entries already mislabelled are not
  repaired. **JS only**, so it can go out as an OTA update.

- **A medication logged without a dose could not be edited** (reported by a trial user
  Nov 21 and again Dec 4). Changing only its Time or Notes and tapping Save did nothing
  visible: `EntryForm.save` refused any form whose number fields were all empty, Amount
  was a medication's only number field, and the refusal was a toast drawn under the
  sheet. New logs never hit it because the picker writes the entry directly, so a dose
  could be logged but never edited; Health imports with no recorded amount, and High BP,
  High HR and Twitching (logged from the picker without their numbers), had the same
  trap. `FieldDef.optional` now covers number fields too: Amount is optional on every
  medication (the registry, `CUSTOM_FIELDS.meds`, and stamped by `typesFor` so custom
  medications saved before this are covered with no migration), as are the numbers on
  those three symptoms. The rule moved to `lib/entryFormSave.ts` (pure + tested): only
  REQUIRED number fields count, a blood-pressure reading still needs a pressure, and an
  empty Amount is stored as '' (read as absent everywhere, as a Health import already
  stores it), never 0. A refused Save is now shown INSIDE the form, in the footer above
  the button, never as a toast. The tests pin the invariant: every medication and symptom
  the picker can write saves again from its edit form untouched, and the set of types
  whose number fields are all optional is exactly the intended one. **JS only**, so it
  can go out as an OTA update.

- **Period logged before noon never reached Health Connect** (Android, new in 1.40.0;
  `hc.write.menstruationflow` / `hc.write.intermenstrualbleeding` "Record time must not
  be in the future" on the Failures tab). `writeCycleDay` stamps a day's flow at noon so
  a time-zone shift cannot move it onto a neighbouring day, but Health Connect refuses
  any record timed after the phone's clock, so TODAY's flow logged in the morning was
  rejected (logged, nothing written). `cycleRecordTime` (pure + tested) keeps noon for
  every day except today before noon, which is stamped a second ago instead, never
  before the day's start. iOS is untouched: HealthKit takes a future-dated sample.
  **JS only**, so it can go out as an OTA update.

- **"Choose which medications to import" did nothing, and said nothing about it**
  (found on a real phone running 1.39.2 build 94). `requestPerObjectReadAuthorization`
  reports `success` both when the picker was shown and answered AND when HealthKit had
  nothing to ask and presented nothing at all — and the second is the common case, not
  an edge: with the install's medications already shared and the rest archived, the call
  returned `ok` instantly and no sheet appeared. Two claims the row was built on were
  wrong. "The picker is presented on EVERY call, granted or not" is false (a sheet
  appears only when something is undetermined and unarchived — and Apple separately asks
  about a medication when it is ADDED, so a new prescription was less invisible than the
  justification assumed); and the silent-on-`ok` rule, whose reasoning was "the Health
  sheet just answered is the receipt", turns a no-op into a button that visibly does
  nothing. `ok` is now TIMED (`MED_PICKER_PRESENT_MS` = 800, `resolveMedPicker`, pure +
  tested): only one of the two outcomes needs a human — a presented sheet costs its
  animation up, a decision and its animation down, over a second even when dismissed at
  once, while a non-presentation returns in milliseconds — so under the bar an `ok`
  becomes `nosheet`, with an INFO note saying what the reader can actually do (add or
  unarchive a medication in Health, which asks there) and never claiming what is or is
  not shared, since only the medication-list query knows that. It is a heuristic and is
  named as one in the source; the exact alternative is a second native function
  returning the medication-list count, which is more Swift for one sentence. `nosheet`
  is not a `/fault` ("already answered for, or archived" describes somebody's own Health
  app and is the normal answer once their medications are settled) but it does ride the
  support dump, so a phone that imports no doses still says why. Nothing else is timed —
  a cancel, a denial or a failure means what it says at any speed, and an `ok` that
  cannot be timed is left alone rather than given an invented verdict. **JS only**, and
  iOS only: the row does not exist on Android.

- **A strap that will not connect no longer retries every 3 seconds for ever.**
  `hrv.strap.connect` ("code 2: Operation was cancelled") was the top row on the Failures
  tab: 2,378 occurrences over 25 install-days in a week, ~95 per install, mostly Android,
  while the card said "Connecting to strap…" the whole time. `connectStrap` now backs off
  3 → 6 → 12 → 24 → 30 s (`strapRetryDelay`, `lib/ble/strapRetry.ts`, pure + tested) and
  after `STRAP_MAX_ATTEMPTS` (10, about three minutes) stops and sets `strapGaveUp`; the
  status pill then reads "Strap not answering. Tap to retry" and is a button
  (`retryStrap`). A successful connect resets the count; a drop after a working link
  still reconnects after 2 s as before. `connectToDevice` now has a 20 s `timeout`, since
  on iOS a connect to a strap that never answers otherwise waits for ever and the give-up
  could never be reached (this also bounds the POTS test's strap connect). The cause of
  code 2 itself is not established; this bounds its cost and tells the user. **JS only.**

- **Symptoms now import automatically; medications are chosen in Apple Health's own
  picker.** One change in two halves, because the two halves were never the same kind
  of object. A SYMPTOM is an ordinary HealthKit read permission, so it belongs in the
  one Apple Health connect ask: `requestAuth` gains `scope: 'connect'`, whose read set
  is `CORE_READ_IDS + LOGS_READ_IDS` under a new `HK_CONNECT_SET_KEY` (`hk1connect:`),
  passed by exactly the two Connect buttons (the wizard's "Connect your data" and
  Settings → Connect Apple Health). Every other `requestAuth({ force: true })` call
  site stays on the core set — those are mid-flow asks for one feature, and a strap
  setup card has no business listing 23 symptom types. `CORE_READ_IDS`, `WRITE_IDS` and
  `HK_SET_KEY` are byte-identical, which is the whole reason the widening is its own
  scope under its own key: the core key is the once-only ask latch for every background
  path, so adding to it would make `hasAskedAuth` read false for every existing install
  and raise a HealthKit sheet on the next quiet update check. On Android the scope
  resolves to the core set and nothing new is requested — Health Connect has no symptom
  record, and a record type with no `android.permission.health.*` behind it is the
  documented consent-loop trap. A MEDICATION is a per-object authorization, so it is not
  a permission toggle at all but a *manage which medications* action: `MedicationsRow`
  (iOS 26 only) is a button over `openMedicationPicker()` and nothing else. The
  `settings.healthLogs` switch is gone, along with its type, its migrator line (the key
  is now DELETED, because `settings` is spread from the stored object rather than
  rebuilt field by field, so an untouched key would sit in the journal and every export
  of it for good) and its support-dump row. An install that already connected meets a
  one-time catch-up row — "Also import what you log in Health", shown only while
  `readAuthStatus('logs')` is `shouldRequest`, which is the one honest question iOS
  allows, and gone for good once the sheet has been shown. No toggle and no stored flag:
  the platform already holds the answer, and a second copy of it could only disagree.
  **Behaviour change worth stating plainly**: symptoms logged in the Health app now file
  themselves on a foreground check for everyone who connects Health, where before
  nothing happened unless the user opted in. The import pill's receipt names what was
  written and the permanent declined list makes a deletion stick, so it is undoable, and
  a line of copy under the Apple Health section says it happens. The historical backfill
  is deliberately untouched: it imports no historical symptoms (23 queries × a year is a
  different cost question) and no historical doses (there is no dose query to sweep).

- **A Play billing connection that fails to set up now gets one torn-down retry, and the
  paywall says so if it still fails.** `iap.init` "init-connection: Failed to initialize
  connection" was on 10 Android install-days in a week (half on 1.40.0), and the same
  phones then failed `iap.retryProducts` and `iap.entitlement` 5 to 6 times each. The
  connect in `withBilling` sat OUTSIDE its reconnect-and-retry, so a BillingClient that
  did not finish setup threw on the first try; it now gets the same one `reconnect()`
  (endConnection, then connect) every store call already had. When the paywall's
  `ensureIapReady` still cannot connect after that, it sets `error` to the store message
  so the card says "Google Play isn't available on this device right now. Make sure
  you're signed in to Google Play, then try again." before the tap rather than after it;
  `init-connection` joins that message's group (it used to fall through to "Purchase
  couldn't start: Failed to initialize connection"). Other `ensureIapReady` failures stay
  silent as before. `src/lib/__tests__/iapReconnect.test.ts`. **JS only.**

- **The two "what you log in Health" reads are now throttled, and only those two.**
  `lib/health/logsSweep.ts` (pure + tested) plus a flags-MMKV shell: at most once an
  hour per day key, always on the first check of a new day key, always on an explicit
  user action (Settings → "Check for updates" and the Journal's pull-to-refresh both
  pass `explicit`), and stamped only once a read actually went out, so a skipped read
  never pushes the next sweep an hour away. It is needed because `readSymptoms` is one
  native category query per mapped type and `checkHealthUpdates` runs on every
  foreground: while symptoms were opt-in those queries never ran for an install that had
  not opted in, and now they would run for everyone who connected — including everyone
  who DENIED the symptom types, since HealthKit never reports read grants and "denied"
  is indistinguishable from "nothing logged there" from here. The no-throttle rule for
  the check as a whole is untouched (opening the app is the request to bring it up to
  date), and there is deliberately no "stop after N empty sweeps" back-off, which would
  silently retire the feature for anyone who logs symptoms in Health only occasionally.

- **The medication picker now says what it actually answered.** Supersedes #136.
  `requestPerObjectReadAuthorization` reports almost everything that is not a success as
  a HealthKit *error* rather than as `success == false`: Apple's own example catches
  `errorUserCanceled` for a picker the person closed, and a Health app with no
  medications in its list answers `errorNoData`. The native side resolved a bare `false`
  for all of it, so one sentence — "Could not open the medication list" — stood for four
  different outcomes and was simply wrong about the two commonest. `hkCode` in
  `EcgHealthModule.swift` maps each HealthKit error to one stable word (`canceled`,
  `nodata`, `denied`, `notdetermined`, `unavailable`, `restricted`, `invalid`, `locked`,
  and `hk<code>` for a case nobody anticipated, which stays identifiable from a support
  dump rather than flattened into the general failure); `requestMedicationAuth` now
  resolves `{ ok, code, message? }` and presents inside `DispatchQueue.main.async`,
  since the call's whole purpose is to show a sheet and an Expo `AsyncFunction` body
  does not run on the main queue — also a plausible cause of a picker that never
  presents at all. `lib/health/medPicker.ts` (pure + tested) reads the structured
  answer, an older binary's bare boolean as `ok`/`failed`, and an absent native function
  as `missing`, and `medPickerNote` gives every not-success its own sentence: nothing at
  all for `ok` AND for `canceled` (the Health sheet just answered is the receipt, and
  `success` is not a grant, so there is nothing to claim either way), `nodata` as
  information rather than an error (the fix is in the Health app and this button can do
  nothing about it), `denied`/`notdetermined` pointing at `healthPermissionPath()`, and
  a default branch that puts the CODE in the sentence — that branch exists because
  nobody knew what would land in it, so the word a support dump and a `/fault` row carry
  has to be the word on screen too. `isMedPickerFault` is false for `ok`, `canceled` and
  `nodata`, so `health.medPicker` never counts people using the feature as people
  hitting a bug; `medPickerMemory.ts` keeps the last answer only (code, age, the OS's
  own words, capped — no medication name ever reaches it) for a new `medication picker`
  support-dump row, where `never opened` is itself the finding for a phone that imports
  no doses. The dump's retired `symptom/med import` row is replaced by `logs permission`
  (`readAuthStatus('logs')`). **Native build, not an OTA** — the Swift is half the fix.
  The JS reads the bare boolean an older binary resolves, so a bundle reaching an
  unfixed binary degrades rather than breaking.

- **A way back to the Apple Health medication picker.** "Choose which medications to
  import" now sits in Settings → Apple Health (iOS 26+; absent otherwise — a button
  that opens a picker the OS cannot show is worse than no button). *(It landed under
  the "Symptoms and medications" toggle and gated on it; the entry above retired that
  toggle and the button is now its own row, which is the only shape it was ever: a
  manage-which-medications action rather than a permission switch.)* A medication grant covers only the
  medications ticked at that moment, and `requestMedicationAuth` was reachable from
  exactly one place, so a prescription added to the Health app afterwards imported
  nothing and said nothing about it: a dose event carries only a
  `medicationConceptIdentifier`, the name comes from the medication-list query, that
  query returns only authorized medications, and a dose the module cannot name is
  dropped rather than filed unnamed. The only route back was turning the feature off
  and on again. A new `openMedicationPicker` export calls the native request directly
  rather than going through `requestAuth({ scope: 'logs' })`, which would re-run the
  settled symptom batch for nothing; it marks no latch (the picker is presented on
  every call by design, so a latch would be a claim about a sheet that always shows),
  stays out of every launch path, and persists nothing on its answer — Apple's
  `success` flag is false only on an error and does not report what was granted.
  Tapping twice opens it twice, which is the API's behaviour and not a bug. A failure
  to present is reported with `StoreError` inside the sheet, since this screen lives
  in the sheet stack where `toast()` cannot be seen. **JS only, but it must ride the
  native build below, not a standalone OTA**: it calls the same native function the
  toggle does, which on 1.39.0 (92) is the aborting one. Two things keep it off those
  phones — the `fingerprint` runtime version means a bundle built beside the Swift
  fix can never be served to build 92, and the row is gated on the toggle, which on
  that binary can never reach "on" (the abort happens inside `requestAuth`, before
  `healthLogs = true` is saved). Shipping this JS against an unfixed binary would
  defeat both.

- **Turning on "Symptoms and medications" crashed the app** (1.39.0 build 92, iOS 26+).
  `EcgHealthModule.requestMedicationAuth` asked for `HKMedicationDoseEventType` and
  `HKUserAnnotatedMedicationType` through `requestAuthorization(toShare:read:)`. A
  medication is a PER-OBJECT authorization, and naming one in the batch request is not
  a refusal or an error callback: HealthKit raises from
  `-[HKHealthStoreImplementation _throwIfAuthorizationDisallowedForSharing:types:]`, an
  ObjC exception no Swift `catch` can reach, so the process took `SIGABRT` the moment
  the symptom sheet closed — the reason it looked like the iOS access sheet itself was
  the problem. It now calls `requestPerObjectReadAuthorization(for:predicate:)` with
  `HKUserAnnotatedMedicationType` alone, which presents the Health app's own medication
  picker. The dose type is no longer requested anywhere: authorizing a medication grants
  its doses with it, and the type is read-only to third parties. Two new cases in
  `health/__tests__/authSets.test.ts` pin the call's shape from the Swift source (they
  fail against the crashing version) — nothing in JS can reach the call itself.
  **Native: needs a new build, not an OTA update.**

- **`react-native-reanimated` is pinned to 3.19.x, above Expo SDK 53's bundled 3.17**, and listed in `expo.install.exclude`: 3.19 carries the Android Fabric layout-animation fixes for the `RetryableMountingLayerException: Unable to find viewState for tag N` crash (facebook/react-native#49077) reported on 1.32.0. Our commit-hook patch (`mobile/patches/`) was ported to 3.19.5.

## 1.32.0

**A Garmin reading now reaches Apple Health / Health Connect, and the linked
watch is remembered.** Both came from one support report: readings taken on the
watch were missing from Apple Health, and the watch had to be re-picked as the
sensor every morning.

- **Garmin readings are published to the health store.** Only the results card
  (`features/hrv/Results.tsx`) ever wrote one, and a Garmin reading never passes
  through it: it lands through `receive()` in `lib/garmin/receiver.ts`. The rule
  now lives in `lib/health/hrvWrite.ts` (pure + tested). `hrvHealthWrite` is
  shared by both paths: Health connected, not `degraded`, not an Apple Watch
  reading, SDNN or RMSSD present. `arrivalHealthWrite` adds the wrist's own
  gates: the reading is FRESH (the watch re-delivers until acked, and a
  re-delivery must never write twice), it is in readings, and it was not
  `refused`. That flag is new on `mapHrvPayload`, because a refused Garmin
  reading is still filed in the journal, while a refused phone capture is never
  written anywhere. The write fires after the flush and ack, and a failure goes
  to `garmin.healthWrite`. The health-update pill cannot offer the sample back:
  it is `ownApp` on both platforms, and it carries no beat series.
- **`migrate()` dropped `lastHrvSource: 'garmin'` on every load.** Its allowed
  list predated Garmin support, so the remembered sensor was wiped on every
  launch.
- **iOS forgot the linked watch on every cold launch** (native, needs a build).
  `GarminLinkModule.swift` held devices only in memory, and on iOS the only
  source of a device is Garmin Connect's URL callback. As a result the picker
  row vanished, the default sensor fell back, and a reading queued on the watch
  waited for a re-link. The selection is now archived (`IQDevice` is
  NSSecureCoding) to `UserDefaults` and restored in `initialize`. An unreadable
  archive means no devices, never a crash. A new pick in Garmin Connect
  REPLACES the stored set; an empty pick replaces nothing. Watches linked
  before this build are not in the archive and need re-linking once.
- **A restore is not a link.** `setDevices`' `gained` branch makes Garmin the
  sensor when a watch is linked. The launch-time restore (`{ restored: true }`)
  no longer counts as gaining one, or every cold start would override a user
  who had since picked the camera or a strap. Android already had that bug,
  since its SDK reports the paired devices at every launch.

## 1.29.0

**The pacing pause became an event rather than an address.** Three things
suppressed the budget: a downturn, a fired strain alert, and a crash-grade day.
The first two are measured against the person (a slide; this user's own 7-day
medians against their own previous 42) and so expire on their own. The third
was an absolute band, `score < 25` in `scoring/day.ts` — which for a severely
ill user is not an event but where they live, so the feature switched itself
off permanently for exactly the population it was built for, every morning,
under copy promising it would resume tomorrow.

- **`crashIsFall` (`budget/envelope.ts`)** makes the third suppressor relative
  like its siblings: a crash-grade day pauses only when it sits `CRASH_DROP_PTS`
  (10, the size of `outcome.ts`'s `DECLINE_PTS`) below the median of the user's
  own last 28 scored days. Under `CRASH_REL_MIN_DAYS` (10) scored days the old
  absolute rule stands, since a journal that cannot say what usual means for
  this person must err low. It is one-sided: it can only ever DECLINE to
  suppress a day the old rule would have suppressed.
- **`PRIOR_BY_GRADE` had no `Crash` row**, a hole the old rule hid. A missing
  key falls through to `PRIOR_DEFAULT` (200), which is HIGHER than Bad's 120, so
  the first crash-grade day to publish would have started from the largest prior
  in the table. Now 80.
- **`budget/pause.ts` + `pauseMemory.ts`**: a run valve and the reader's own
  override. A strain alert reads a 7-day window against the previous 42 and can
  hold for a week while that window rolls off, and a feature that has shown
  nothing for `PAUSE_RUN_MAX` (3) days is not paused, it is broken as far as the
  user can tell. The override is PER DAY with no memory beyond it, the rule
  `features/hrv/Results.tsx` already follows for a salvageable reading: a
  "stop warning me" setting gets flipped once on a bad morning and then quietly
  removes the rail for every real crash afterwards. Both lists are reset by
  "Clear all data" — they name days in the erased journal.
- **The override reveals a number, it never clears a warning.**
  `Envelope.suppressed` stays set and becomes `BudgetView.pausedReason`, so the
  strip keeps an amber mark and "Rest still advised.", the sheet keeps the gold
  block, and the day's own crash card is untouched. The engine's guard is
  therefore `envelope.effortMin == null`, not `envelope.suppressed`; branching
  on the reason sent a revealed day back to the paused card and made the play
  button look dead.
- **Reason-specific copy.** The card hardcoded "the app saw a downturn" for all
  three findings, so a strain alert reported a downturn the app had not
  detected, and every reason promised "resume tomorrow" — a forecast the app
  cannot make and one that was false every morning for anyone the pause latched
  on. `PAUSED_TODAY_SUB` is the one line in the module exempt from the honesty
  test's ban on "you can", and the test names the constant so no other line can
  reach for the phrasing.
- **Pacing alerts deliberately do NOT honour the override** (the widgets and the
  wrist do, or the Journal and the home screen would disagree). Revealing a
  number is a decision to look at one, never a licence for the app to volunteer
  one unprompted.
- The crash-day flag softened from "Mandatory recovery day. Full rest,
  hydration, and protocol." — an instruction, in three lines of red, to somebody
  already having the worst day in their journal. Ping `use` letter `U` counts a
  reveal, which is the only outside evidence that the pause rule is still too
  eager; read against `use` `B`.
- The strip's confidence label is flush to the card's right edge rather than
  inset under the chevron.

**Health data imports itself.** The pill used to offer what Apple Health and
Health Connect held and wait to be approved item by item; a user asked why. A
sample is a measurement that already happened, so it is filed on arrival and
the pill is the RECEIPT for it — the rule the HRV results card already follows.

- `splitForReview` (`health/updateSet.ts`, pure + tested) holds back the one
  thing the app will not file unasked: poor-quality HRV (`isPoorImport`), since
  nothing downstream refuses it. Its only member; nothing else carries a
  quality verdict.
- The receipt's checkboxes are the old ones inverted — a tick means REMOVE, via
  `undoImports` → `deleteEntry`, which already declines the sample permanently.
  Rows that cannot be removed carry no checkbox: the night is a field on the
  day, and a review row is not written yet, so it gets an Import link.
- The pill stands until tapped or dismissed (it is the only notice of a silent
  write); an empty check still fades. Still today only, so Settings keeps the
  24-hour sweep and its hand-picked sheet.

## 1.28.0

**The pacing budget.** Each morning the app estimates how much effort the day
can absorb, charges what the day actually costs against it, and then checks over
the following days whether that estimate was right for this person. The engine
is `mobile/src/lib/budget/` (pure), the shell is `mobile/src/store/budget.ts`
(the only impure part), and `CLAUDE.md` carries the rules; what follows is what
is worth knowing that is not in either.

- **Effort minutes, not points or percent.** `LOAD_TABLE` in `budget/load.ts`
  gives every one of the 27 registry activity types a per-minute weight, checked
  by a coverage test so a new type cannot ship without a decision about what it
  costs. The non-exercise rows are the correction the table exists to make:
  `activityGrade` in `scoring/day.ts` already knew that errands and stressful
  work are load-bearing for this population, but it only COUNTS entries and
  cannot tell a five-minute strength set from a ninety-minute one.
- **Steps are a floor, never a sum**, and on iOS the total comes from
  `queryStatisticsForQuantity`, not a sample sum: with a watch paired HealthKit
  holds both devices' step records for the same minutes and summing them reports
  roughly twice the day. Walking minutes are merged from the sample timestamps
  for the same reason.
- **Standing still is inferred** (`budget/upright.ts`) from a run of minutes with
  no steps where the heart sits in the user's own stand-test band, outside sleep
  and outside a workout's recovery tail. It needs a heart-rate series, caps at
  five hours, is dropped under six hours of coverage, and says "estimated".
  There is no Apple Stand Time equivalent on Android.
- **Two model bugs found and fixed by the pre-UI check on the demo journal.**
  (1) Medianing held-day SPEND collapsed a two-month recovery arc to a flat 33
  minutes, because the app only ever saw a couple of short walks a day. Held-day
  spend is a LOWER BOUND on capacity, so it may only raise the ceiling; lowering
  needs a dip as its reason (`calibrate.ts`). (2) A finished day with no logged
  activity and no health read has an UNKNOWN margin on Progress, not a full one.
- **The ember loops without a seam, and the gauge burns too.** The drift is a
  doubled, periodic gradient translated by exactly ONE PERIOD before it snaps
  back, which is the only translation that lands the pattern where it started.
  The first version translated a fixed 200pt along a bar nearer 300 wide, so it
  jolted once every three and a half seconds. The period is now MEASURED
  (`onLayout` for the bar, the known box for the gauge), and the pattern's
  periodicity is pinned by `src/lib/__tests__/ember.test.ts`. The palette,
  timings and stops moved to `src/lib/ember.ts` and are shared, so
  `ScoreGauge` can run the same motion along its arc — masked to the arc, in the
  day's OWN grade colour — on a Compromised day or worse. One card, one way of
  saying "running hot".
- **Refinements after real use.** The sheet's bar was forced to `'healthy'`, so
  a day the Journal card had just called over budget opened onto a full green
  one; it now draws the state the strip drew. The pace explainer and the "by
  now" readout are hidden past the ceiling, where the marker they describe is
  not on the chart and "2h 05m by now" sits beside an overage of the same shape.
  Every action is the app's own primary button rather than a row dressed as one,
  and the Todo never repeats an ask the card above it already made. Spend rows
  lost their per-source icons and colours (six tinted glyphs turned a ranked
  list into a legend to learn first) and name their own threshold: "Minutes HR
  above 95 bpm", not "Minutes above your line". Gold is gone from the sheet
  entirely — the grade ladder or a neutral grey, nothing in between. The
  low-confidence hatch is gone too: it never tiled cleanly to the bar's real
  width, and the grey fill, the softened figure and the label already said it
  three times.
- **The empty bar breathes with the tiles below it.** On a card waiting for a
  first reading the pacing track wears the Outlook's own placeholder grey and
  pulses on the same 1600ms as the three ghost bars under it, so the card reads
  as one object waiting rather than a still bar over three moving ones.
- **Minutes the heart spends settled are RECOVERY, and pay back.** The symmetric
  half of the heart-rate row: above the exertion line the day is charged, below
  a recovery line (the user's own resting median minus a few beats, or 75 when
  there is no baseline yet) an awake minute pays back. Sleep is excluded, or
  eight hours of the lowest heart rate of the day would refund more than any
  real day could spend. It is the only credit nobody has to remember to log,
  which for this population matters more than it sounds.
- **Todos are only ever things the app already does.** The posture question is
  gone from the model, the sheet and the Todo list: a card that interrogates the
  reader is one they stop opening. What is left is take a reading, log a night,
  log a stand test, connect steps, log the morning.
- **The steps signal reads a week, not a day.** "I just granted steps and the
  Todo is still there" had two causes: a forced refresh returned the in-flight
  promise of a background check that had already decided the data was fresh, and
  a step count that had not landed yet (or a genuinely stepless day, which the
  health store returns as nothing rather than zero) read as denied. Any day in
  the last week carrying a count is now proof the permission works.
- **Progress draws margin as columns off a ceiling at zero** (`MarginColumns`),
  not as a line: over and under are opposite DIRECTIONS from the budget, and a
  line crossing an axis reads as a value passing through zero rather than as a
  day that ran out. A day the app could not describe is a gap, never a
  zero-height column sitting on the ceiling.
- **The accuracy card grew a weekly trend.** Four weeks of verdicts or more and
  it draws held-share per week with the ceiling's own movement beside it, which
  is the only version that answers "is this getting smarter". Under that it
  falls back to the day strip, which can say something true from a handful of
  days.
- **A past day reflects; it does not track.** The Journal card for a finished
  day reports what it COST against what it had ("2h 10m of 5h 30m", "Finished
  3h 20m under budget") rather than what is left, which is a live quantity that
  means nothing once the day is over. No pace marker, no projection, no Todo, and
  the over-budget bar keeps its red and its halo but loses the drift — a record
  is not a live warning. Past days ARE computable: the envelope is a pure
  function of history up to that day and the spend is what was logged plus
  whatever the health read stored at the time.
- **A finished day the app never saw says so.** No logged activity and no health
  read means the spend is UNKNOWN, not zero, so there is no bar at all — just
  "No pacing data for this day". Days before this shipped mostly read that way,
  and a margin computed from a zero would have reported the whole budget as room
  the user had left over on days nobody watched. `dayIsKnown` is the one rule,
  shared by the strip and the Progress series.
- **A missing step permission is marked, not buried.** `stepsMissing` answers
  from what actually LANDED rather than from a permission API — on iOS
  `readAuthStatus` cannot tell granted from denied once a type is determined, so
  it would answer "unknown" forever. The strip wears a gold circled "!" and the
  sheet leads with a card saying what is missing and what it buys. Today only:
  on a finished day it would be an offer to fix something that has happened.
- **The pacing bar always wears its halo**, not only when over: a wider,
  low-alpha copy of the fill in the fill's colour, which is the same figure the
  gauge above has always drawn under its arc. Only the breathing is reserved for
  the hot state. Skipped on a zero-width fill, where an outward-inset halo
  renders as a blob floating at the left end of an empty track.
- **Performance.** `makeScoreLookup` / `makeSpendLookup` are created once per
  build and threaded through every pass. Without them the accuracy strip alone
  is ~1,800 repeated scores and spends on the Journal's render path.
- **`typesFor` moved to `src/lib/typeResolve.ts`.** It was always pure but lived
  beside `addCustomType`, which imports the store, so the pure libraries could
  not resolve a user's own activity types. `typeCatalog.ts` re-exports it and
  every existing import still works.
- `shift` / `pick` lifted out of `scoring/strain.ts` into `scoring/baseline.ts`
  and shared. Strain's own tests pass unchanged.
- **Permissions.** `StepCount` and `AppleStandTime` on iOS, `Steps` on Android
  (declared in `app.json` in the same commit, per
  `ANDROID_HEALTH_PERMISSIONS.md`, and now checked by a unit test). They live in
  `STEPS_READ_IDS` under their own latch key so `CORE_READ_IDS` and `HK_SET_KEY`
  stay byte-identical — otherwise every existing install would meet a HealthKit
  sheet it tapped nothing to get. Asked only from a tap. **Play Console: Steps
  must be added to the Health Connect data-type declaration before release.**
- **Ping.** New paywall surface `'pacing'` → letter `B`, in the app, the lambda
  and the dashboard. **Deploy the lambda before this build ships**: a decoder
  that predates the letter fails outright rather than degrading.
- **Two pre-existing breakages fixed.** `landing/scripts/gen-releases.mjs` threw
  on the build flag spread into the 1.27 note, so `master/releases.js` had been
  stale since then and `master-ping.test.mjs` crashed once the newest release
  fell off the chart's window. The generator now reads build flags out of source,
  and the test fails with a readable message instead of a jsdom TypeError.

## 1.25.2 (OTA)

Shipped over the air onto the 1.25.2 build rather than as a new version: JS
only, so `app.json` stays at 1.25.2 and the stores are not involved. The
`runtimeVersion` policy is `fingerprint`, which hashes the native project — a
JS-only change leaves it alone, so the update matches builds already in the
field and lands on next launch.

- **The daily reading ping carries its sensor letter.** `/ping/hrv` was the one
  reading route that did not say which sensor took the reading, so the app knew
  how people STARTED (`/ping/act`) and not what they were still using a month
  later. Those are different questions, and with no identifier on this endpoint
  the two routes can never be joined per person — comparing their two sensor
  MIXES by install age is the only way to ask whether a sensor keeps the people
  it starts, which is the question about camera readings specifically.
- The open/HRV symmetry is intact, and the note in `lib/ping.ts` now says why in
  the terms that actually matter. A day's letters PARTITION its installs, so
  summing an HRV day across W/B/F/none returns exactly the count the letterless
  route reported and `hrv[day] / open[day]` is still a share of people. What may
  never be added to one route without the other is anything that changes WHO is
  counted or WHEN — a second ping per day, a different Eastern boundary, a
  different trigger. A breakdown is not that.
- Server: one line. `decodeCohort`, `cohortKey`, `bump` and `readDays` were
  already generic over the method letter; only the `kind === 'ACT'` guard at the
  write needed widening to the two reading kinds. A letter arriving on
  `open`/`sub` is still dropped, so a prober cannot fork their cohort keys.
- **Capture quality is stamped on the reading**: `artifactPct`, `coverageSec`
  and `confidence` (`features/hrv/Results.tsx`). `lib/hrv` has always computed
  all three and the results card has always shown them, but the entry carried
  none of them — so once that card closed a reading could not be judged on its
  own quality, which is exactly what one wants to know about a camera reading,
  and it was being discarded on every single one. `artifactPct` was already
  declared on `LiveHrvExtras` and never written; `coverageSec` and `confidence`
  are new fields beside it.
- Stamped only when the metrics came from the beat series. The `watchFallback`
  branch takes its numbers from the watch's own summary with no RR behind them,
  and a 0% artifact rate there would be a quality claim about a measurement we
  never saw.
- **Nothing de-weights on the new fields yet.** They are recorded first so there
  is something to decide with in a fortnight; capture-time gating is unchanged
  and is already stricter for the camera (`maxArtifactPct` 15 vs 30, plus beat
  repair and segment triage), so these say how MARGINAL a kept reading was and
  not whether to keep it. A reading from an older build carries none of them,
  so `undefined` means UNKNOWN and never "clean".
- `types.ts` now says out loud that `durationSec` means two different things:
  real RR coverage on an imported reading (what `isTrustedReading` gates on) and
  the elapsed session on an in-app capture. The 4-minute bar would pass a
  5-minute camera reading holding 90 seconds of usable pulse, so it is not the
  field to reach for when asking about capture quality.
- **`/master`: two new cards.** *How readings are taken* is the ongoing twin of
  *How the first reading is taken* — the daily sensor mix across installs of
  every age. *Does the sensor mix change with age?* redraws it by install age as
  SHARES (counts there would just redraw the retention curve) and reports day 0
  against day 7+ in percentage points. Its copy keeps saying what it cannot
  answer: a falling share does not mean those people left, they may have bought
  a strap, and nothing without an identifier separates the two.
- A THIRD staggered start to respect. The reading route shipped later than the
  other three (`hrvFirst` / `hrvKnown`); its sensor letter shipped later again
  (`hrvMethodFirst` / `hrvMethodKnown`). Reading rows from between the two name
  no sensor and pool under `?`, which means "we were not asking" and NOT "a
  sensor we could not read" — so they are a gap in the breakdown, never a grey
  band across the history.
- `rowsToMap` keeps `cohortMethods`, the cohort × sensor cross. `methods` pools
  every cohort in a day and `cohorts` pools every sensor in a cohort, so neither
  can answer "what were installs of age N measuring on" — building the age mix
  from the day's `methods` map would hand a young cohort's day 7 the readings an
  old cohort took the same afternoon. The storage key already carried both
  facts; this is only declining to throw one away.
- The *Measured on <day>* tile gains sensor dots, and **the *Active on <day>*
  tile now splits its day twice** — returning / first run, then iOS / Android.
  The store half goes through `storeSplit` so it keeps its `no store` band:
  without it the second pair would silently fail to sum on any day that still
  has pre-marker installs in it. `.tile .split` wraps, since four swatches do
  not fit a narrow tile on one line.
- Tests: the sensor letter on the HRV route and the letterless fallback
  (`lib/__tests__/ping.test.ts`); `hrvMethodFirst`, the pre-letter gap, pooling,
  and the cohort × sensor cross on a day two cohorts measured on different
  sensors (`landing/tests/analytics.test.mjs`); both new cards, the two tile
  splits and the age card's honest empty state (`landing/tests/master-ping.test.mjs`),
  whose HRV fixture now models the letterless era and the lettered one on the
  same counts.

## 1.25.1 (OTA)

Shipped over the air onto the 1.25.1 build rather than as a new version: JS
only, so `app.json` stays at 1.25.1 and the stores are not involved.

- **The founding-member card sells `PROMO_YEARLY_SKU`, not an introductory offer.** `FOUNDER_SKU` loses its platform branch: both stores now send the card at the same discounted year the annual offer card sells. An introductory offer belongs to the PRODUCT, so Apple applied `annual_founder_first_year` to every eligible subscriber from the ordinary paywall — the card could prompt, but never hold anything back. Apple has no mechanism that targets a never-subscribed user: promotional and win-back offers are for current or lapsed subscribers and must be signed by a server with a subscription key this app has no endpoint for. A separate SKU is the only exclusive discount there is.
- The trade is that a separate SKU RENEWS at its own price, so the card's copy had to stop claiming otherwise: "your first year is X% off" became "you keep X% off for as long as you stay", and the footer line is now the price it actually renews at. That footer was **already wrong on Android** ("$24.99 first year, then $49.99/yr" over a product that renews at $24.99); this fixes it on both.
- `introPriceOf` is deleted with its last consumer. Nothing reads a StoreKit introductory price any more.
- JS only, so it can ship as an OTA update to a build already in the field.
- `STORE_SETUP.md` Part 7 rewritten around the new shape, including what to do with the offer already created in App Store Connect, and corrected from three logged days to five (`FOUNDER_MIN_DAYS`, 1.25.1).
- `store-listing.md`: descriptions, What's New and promotional text for 1.25.1 — the live-reading rebuild and the strain detector appeared in neither store. Keywords reviewed and deliberately unchanged.

## 1.25.0

- **The install trial is 14 days, not 7.** `src/store/tier.ts` doubles the local full-access window stamped on first launch; the copy that states it moved with it (paywall, Settings, `store-listing.md`, landing page). Existing installs updating into this build get a fresh 14 days, the same rule the 7-day window had. Note there is no "trial consumed" latch — the tier is re-derived from the install stamp every launch — so this also returns anyone whose install is 7 to 14 days old to `'trial'` for the remainder.
- **A live HRV reading now outlives the card that shows it.** The capture engine moved out of the view into `features/hrv/sessionStore.ts` (timer, BLE/PPG collection, rolling SDNN, breathing clock, haptics, keep-awake) in the same module-store shape as `watchSyncStore`; `Session.tsx` is a view over it. `SessionHost.tsx` (root layout, inside `SheetProvider`) owns the floating pill AND the hand-off to results/watch-sync, because a reading can finish while minimized and the card therefore cannot be the thing that opens Results. The session tears down when the sheet stack empties, not when the results sheet unmounts.
- **Readings can be MINIMIZED.** Minimizing closes the whole sheet stack rather than one card (the picker that launched the reading is still mounted underneath, and dismissing one card would leave the user looking at a setup sheet for a running reading). The pill ranks first in `PILL_RANK`. Camera readings cannot be minimized (`canMinimize`): the finger stream is served by the camera view mounted in the card beneath.
- The breathing pace is derived from the WALL CLOCK, never animated from wherever a component mounted: `lib/breathClock.ts` (pure + tested) answers "where in the breath are we now", and the card's rings and the pill's bars seed the same Reanimated pair from it, so a minimize/restore cannot jump the pattern. A paced reading whose pattern jumps is a ruined reading, not a cosmetic glitch.
- **Live metrics under the timer** (`features/hrv/LiveStats.tsx`): heart rate and SDNN sparklines drawn through a light EMA, and the beat-to-beat RR trace drawn RAW because its wobble is the measurement, which is why the signal-quality dot lives there. They are readouts, not buttons. The Apple Watch source shows one honest line beside the Mindfulness mark instead of three dashes, since nothing streams off the wrist.
- The reading card's status takes the TITLE's slot as a tinted pill ("Connecting to strap…" gold, "Signal noisy" red) rather than sitting under the charts below the fold, and focus mode (the eye button) puts rings, phase word and a dimmed timer on black with nothing moving as it toggles, with its own inline Finish button.
- **Insights: findings have hysteresis.** `insights/stability.ts` (pure) + `findingMemory.ts` (flags MMKV, wired in `cache.ts` so the engine stays pure) make a finding strict to ENTER (BH at `FDR_Q`) and retained while raw `p ≤ RETAIN_P` and the clinical bars hold, with pips computed from its current q so confidence honestly sags. This is what stops a strong claim vanishing overnight because the BH family re-formed. The memory resets on import/Clear-all and demo builds never touch it.
- **One row per driver.** `Correlation` carries `driverKey`, `groupCorrelations` folds the list, the row wears a "+N" pill and the sheet stacks every member's card and evidence chart.
- **An early tier**, run only when the strict list is empty: `findEarlySignals` over a matrix rebuilt at `EARLY_MIN_FACTOR_DAYS` with relaxed coverage but a much higher evidence bar (`|r| ≥ 0.5`, BH at `EARLY_FDR_Q`), pinned to one pip and badged "Early", measured against 14-day noise journals. Beside it, `factorProgress` feeds "Almost testable" rows on the empty screen.
- **A "No detected impact" card** (`findNoImpact`): meds and supplements only, ≥21 days on / ≥14 off / ≥5 outcomes genuinely tested and zero findings of any tier for the driver. It sits between Worth a look and Trend Watch, and its key runs through the whole `shape.ts` skeleton list.
- Water is a FACTOR, never an outcome (a fourth `CORRELATION_OUTCOMES` exclusion — drinking is a behavior, so "drug X → +0.5 L water" was backwards); it keeps its Trend Watch row.
- The tab bar shows an unseen-findings dot (`insights/seen.ts` ids + `store/insightsBadge.ts` external store, refreshed by a wrapped deferred build from the root layout, stamped seen on focus). Fresh installs stamp silently, the `whatsNewSeen` rule.
- **The founding-member offer** (`lib/upsell/founder.ts` pure + tested, `founderMemory.ts` flags MMKV, `features/FounderOffer.tsx`): fires on the first launch after five days carrying the user's OWN entries and only while the install trial still runs, so it can never be due on the same day as the annual card and grants no extra unlock. The day it claims is its whole life — `shownDk` is stamped once and the ✕ dismisses permanently (the second grey "No thanks" is gone; one card, one way to say no) — so a crash-alert day, a downturn or an open sheet DEFERS it rather than spending it, where every other surface suppresses and moves on. The one-day life is stated inside the price sentence ("Offer is only available today.") rather than as its own red line under the button, which read as a countdown ad. On iOS it sells `YEARLY_SKU` discounted by the `annual_founder_first_year` introductory offer, and every number in the copy is derived from the two prices the store returned, so the claim vanishes when StoreKit says this user isn't eligible.

- **Live HRV capture is unlimited on every tier.** The free tier's one-a-day cap is gone: `canCaptureHrv` / `HRV_FREE_PER_DAY` are deleted from `lib/gating.ts`, and with them the locked look on the Journal's capture button, the "Free plan: 1 capture per day used" row in `ReadingPicker`, and the paywall raised by the `autonomic://?capture=hrv` widget deep link. `hrvCaptureUsedToday` stays: the clean-day protocol counts a reading with it (`scoring/day.ts`).
- The freemium line now runs between taking a measurement and analysing it, and the five places that state it were moved together: the paywall's value rows and Free-vs-Pro grid (`features/Paywall.tsx`), the Settings subscription blurb, `store-listing.md` (both stores, character counts re-verified) and the landing page's pricing table, FAQ and JSON-LD. Nothing may advertise unlimited capture as a Pro benefit any more; Pro is the full history, Insights, POTS testing and AI reports.
- Live POTS captures, watch POTS rows, Progress week/month/year, Insights and the AI report cards are unchanged and still Pro.
- `store-listing.md`: both descriptions were a release behind and now cover Insights and the sleep report; the Play Data-safety justification was re-synced with `READ_TYPES` (respiratory rate, weight, exercise session and distance were missing). Added a per-release submission checklist naming what each console needs and what must already be configured.
- **The welcome wizard's last step is the first reading.** "You're all set" — six features that scrolled off the screen, with the morning reminder below the fold — is replaced by "Take your first HRV reading": the logo squiggle, one choice (which sensor), the two kinds of reading explained rather than offered, and the reminder card pinned above the primary. The button finishes the wizard and opens the capture card over the LIVE Journal, so the reading is never taken on top of an overlay that is fading out. It commits to a **baseline**; training is held as the next thing to try.
- `features/hrv/Setup.tsx` now exports `openCapture`, `sourceBlocker`, `defaultSource` and `defaultPeriodFor`, so the wizard and the HRV setup sheet cannot open different cards for the same choice. Picking the strap with nothing paired detours into `DevicesScreen`, the rule `HrvSetup.start` already followed.
- **No autonomic score until there is a first reading.** `<BaselineWaitingCard/>` takes the Outlook's whole slot while `hasHrvReading(days)` is false (`lib/hrvQuality.ts`, so an untrusted short import can't retire it): "Your baseline is waiting", three skeleton tiles for what stays empty, and the one button that fixes it. It wears the Outlook's own gradient border lit from the top RIGHT — `GradientBorderCard` gained a `corner` prop — so it reads as the same object in the same slot and legibly not the score. No dismiss; it retires itself when a reading lands.
- **Activation ping.** A third route, `GET /ping/act/D{MMDDYY}{P}{M}`, fires once per install the first time an HRV reading is SAVED, carrying one extra letter for the sensor (`W` watch / `B` Bluetooth strap / `F` finger). Same shape as the other two — one code, no identifier, dev builds silent, flag written only on success. Sent from `Results.tsx`'s save, never from the start of a capture: an abandoned session is the opposite of an activation.
- Server: `PING#ACT` day rows keyed `082126IB`, `decodeCohort` reads the optional method letter (unknown letters drop rather than refuse), and `/ping/report` + the dashboard's `PINGS` action answer with an `act` array and a `method` column.
- `/master` App usage: *First readings on <day>* with its sensor split, *Activated on day 0* and *Activated by D7* tiles, an **Activation** card (age at first reading, in the buckets purchase timing uses, plus the D0/D1/D7 rates with their denominators) and a **How the first reading is taken** card (per-day stacked split by sensor). `A.activation` obeys the same "immature is not zero" rule as every other rate there, and the method split follows the platform filter because Apple Watch is iOS-only.
- `/master` live alerts gained an activation card, and with it an explicit rule: **confetti is for ARRIVALS, never for usage.** A download and a sale keep the canvas; an activation gets the card, toast, notification and a two-note settling chime and no confetti at all — it is the event this dashboard hopes to see all day, and celebrating it would make a sale's confetti mean nothing. The card names the SENSOR rather than the store, and its sound and toast yield to a download or sale landing in the same refresh. A stored alert baseline written before the counter existed announces no activations, or the first refresh after the deploy would report the whole back catalogue as news.
- **The Journal's warning card now has a second detector.** `lib/scoring/strain.ts` (pure + tested) fires the same caution card when the daily score still reads fine but the markers that move BEFORE it have drifted: heart-rate recovery after a workout (`hr60` against the session peak), legs-up low HR, resting HR, overnight low HR, standing HR rise (POTS episodes and stand tests), and symptom load. Each is a median compared against that user's own previous six weeks rather than any textbook range. Heavy activity rides along as context, never as evidence.
- Restraint is the design there, not sensitivity: it takes **two distinct signals and a combined weight of three**, at least one of them a measurement, every window enforces its own coverage bar, and the card is suppressed on an Excellent day so it can never contradict the Outlook directly above it. `detectDownturn` still wins when both would fire, so only one warning card ever renders.
- It is deliberately quieter than a score downturn: **no crash notification** (a push stays reserved for the score itself sliding), but it does suppress the annual/founder offers and the review ask, since nothing should be sold to somebody the Journal just told to rest.
- `DownturnWarning` became the shared `WarningCard`, and the two explain sheets now share `WarnTile` / `InvestigateButton` / `RestNote` (`features/DaySummary.tsx`). The strain sheet lists what moved with each marker's own baseline beside it, and `buildStrainPrompt` (`lib/analysis/reports.ts`) hands the AI a 35-day window and asks for the case against the flag as well as for it, because the question here is "early warning or noise", not "what explains the drop".

## 1.24.1

- Insights findings can be OPENED. A correlation row and the Biggest change card both lead to one sheet (`features/insights/FindingSheet.tsx`) carrying the card's own tiles and confidence strip over a chart of the days behind the claim. The columns come from `lib/insights/detail.ts`, kept per finding on the report as `detail[findingId]`, so the chart can never re-derive (and disagree with) the statistics above it.
- `LineChart` gained `marks` / `markColor` (per-bucket shading, contiguous runs merged) and `divider` (a before/after rule). Unknown days are never shaded — the active-window rule in pixels — a continuous factor is split at its own median, and a lag is reported but never applied to the shading.
- `TrendMetricDef.bands` names each metric's existing grade ladder in the scoring engine's `BANDS`, so the detail chart offers "Show zones" and a graded trace with the same boundaries the reading rows use.
- Progress can be navigated to a CARD, not just a section: `requestProgressRange(mode, section, card)`, per-card offsets in `analysis.tsx` (with `CARD_BASE` for HRV, whose blocks nest a level deeper), and `METRIC_CARD` in `TrendCard.tsx`. Trend Watch rows carry chevrons and land on their own chart rather than on Power distribution or the Outlook gauge.
- Insights row grammar: one height for every row in the view (`ROW_MIN_H`), single-line correlation and observation rows, Trend Watch shows the MOVEMENT rather than the level, and the "All correlations" sheet renders the same row component as the card.
- The empty state is a real screen: a progress ring toward `INSIGHT_MIN_DAYS` (14, a display target documented against the engine's staggered floors and guarded by a test), the three things worth logging daily, and what the view becomes. The header reads "Keep logging" instead of stating a window.
- Skeleton measurement samples retargeted to the text that actually renders now (`headline` / `obsTitle` / `pair` / `watchTitle`), so the once-per-install fallback stops reserving paragraphs that were removed.

## 1.23.0

- "What's new" card: a pill offers the release notes once per `x.x` release (never for a patch), and Settings keeps a permanent entry to it. The pill yields the floating slot to the health-import and watch-sync pills, receding to the stacked-card treatment behind whichever holds it and springing back the moment that pill starts to fade.
- Customer-facing release notes live in `mobile/src/lib/whatsNew.ts`, curated opt-in: only changes explicitly called out for announcement go in, never a filtered view of this file. A unit test fails if the shipping minor has no entry.
- Seen-memory lives in the plaintext flags MMKV, so it can't ride an export/import and erasing the journal doesn't re-announce the release. Fresh installs are stamped silently.
- Reading card UI refinements.

## 1.19.1

- Health imports no longer come back empty because of a permission the app never got around to asking for. Every check asks first (silently when there is nothing left to ask), capped at one prompt per launch, and two checks firing at once can no longer stack two permission sheets. ECG is asked for in the same step instead of a second sheet behind the first.
- The "new health data" pill can't hang on "Checking…" any more: an unanswered permission sheet or a stalled health-store read now gives up quietly instead of leaving the pill spinning.
- Progress readouts carry their units, and the date rides along with them ("56 bpm on 7/27") instead of sitting in a column of its own. POTS episode readouts read as a rise off baseline ("Δ16 bpm").
- Blood pressure tiles now report the range averages, so they stop repeating the latest reading already shown above them.

## 1.19.0

- Imported HRV only counts when it carries 4+ minutes of real beat-to-beat RR. The watch's passive one-minute background samples, truncated Breathe sessions and other apps' RMSSD records are no longer treated as comparable to a seated capture, so they're kept out of the Journal list, scoring, Analysis, Progress, widgets, milestones and Insights. Nothing is deleted; older journals are repaired on load from stored waveforms.
- Deleting an imported entry is now permanent: the health sample behind it is remembered and the update pill never offers it again.
- Sleep hours follow the times you enter. Correcting bed/wake on a night the watch only half-recorded now updates the hours asleep (and drops the stale stage breakdown) instead of holding the imported stage total.
- POTS episodes chart the biggest excursion from the pre-episode baseline across the whole capture, matching how the journal row and episode summary grade it, and the stairs view is shaded and graded on the same zones.
- HRV frequency bands: the VLF floor moved to 240 s so a real 5-minute strap or watch capture reliably resolves every band, and a band the engine withheld now reads "–" over a dimmed fill instead of a confident 0.
- Health permissions are requested once rather than on tap paths.
- Medication dose fields get the normal keyboard, so a unit ("400mg", "1 scoop") can actually be typed.
- Fixed compact sheets sliding under the keyboard, and Progress section pinning landing on the wrong section.
- Android: Health Connect imports no historical HRV (the platform exposes no beat-to-beat series).

## 1.18.0

- One-time historical Health backfill (onboarding "Connect data") now pulls a full year of sleep nights (with overnight HR + stages), workouts (with HR trace), and medications, alongside HRV/blood pressure/resting HR — both platforms. The import sheet shows live progress ("Sleep · 140/312") instead of a bare spinner.
- Live HRV and orthostatic/POTS test results can have a note added right on the keep-or-discard screen, not just afterward via edit.
- Progress (Analysis) tab: range switching (Day/Week/Month/Year) holds the heavy chart rebuild until the pill's slide animation finishes, and shows a brief skeleton instead of a stale render when data changed elsewhere.
- The Outlook downturn warning is now its own card below Outlook (matching Milestones/Streak styling) instead of embedded inside it, and no longer factors in today's still-in-progress water/sleep/meds.
- Apple Watch HR monitor: Night mode (dims the readout, stops animation, keeps only the red high-HR alert) and Low Power mode (drops refresh rate, unmounts the chart page), both per-session from the controls page.
- Health-store "new data available" pill morphs smoothly between checking and found states.
- Android: release builds are now minified (R8/Proguard + resource shrinking), meaningfully shrinking install size.

## 1.17.0

- Periodic health-store import check: a floating pill quietly offers today's Apple Health / Health Connect data that the journal doesn't already have, grouped into Sleep / Readings / Exercise / Medications.
- Pull-to-refresh on the Journal runs that check on demand (iOS: brand squiggle that fills red as you pull; Android: a tinted RefreshControl).
- Dedup rules are pure and unit-tested: never re-imports this app's own write-backs, never duplicates an existing entry, and only takes HRV with real beat-to-beat RR covering 4+ minutes.
- Settings → Apple Health / Health Connect: "Check for updates" sweeps the last 24 hours ignoring the seen-memory, plus a real Disconnect action (Health Connect revokes; iOS opens the Health app with the path spelled out).
- Health read-permission status is now reported where the platform allows it, so an empty workout list can say "we may have been denied" instead of "nothing recorded".
- New multi-select logging sheet for Medications & Supplements, Symptoms and Triggers: search or create, check several, log them in one tap, with an inline edit/delete list mode.
- Progress skeletons rebuilt from the real cards, so placeholders match the exact shape and height of what they become (including the HRV section).
- Watch HR monitor refinements.

## 1.16.1

- Camera HRV is trustworthy now. Beats found while the signal doesn't read as a pulse are no longer emitted (the largest source of inflated SDNN/RMSSD), a wide 61-beat moving-median stage catches long artifact bursts the 7-beat window missed, and metrics stop reasoning across dropouts (segment boundaries stored with `rrRaw`; RMSSD/pNN50/SD1 skip seams, SDNN pools per-segment deviations). Strap, watch and ECG results are unchanged.
- HRV setup flow reworked.
- Progress range switching: the pill moves instantly on the UI thread and the rebuild happens under a skeleton veil, which also fixes the scroll reset (you land back on the section you were reading).
- Dropped the speculative Progress range pre-warm; the demand-only per-range cache stays.

## 1.16.0

- HR workout zones and a robust RR-interval candidate search for pulling HRV out of Health workouts.
- Health import sheet for bringing readings in.
- Per-reading, per-workout and per-event AI insights, with capture-source attribution in the prompts (Pro-gated).
- Staged tab and range transitions so Android hardware stays smooth.
- Watch: fixed the orphan-session race that dropped the HR monitor on wrist-down.
- Android 16 (API 36) target, as Google Play now requires.
- IAP migrated from react-native-iap to expo-iap 4.7.0 (Play Billing 9.1 / StoreKit 2), with a Kotlin stdlib pin so it builds on Expo SDK 53.

## 1.15.2

- Watch: request HealthKit workout authorization before starting a session, so the permission sheet can actually present. Fixes the post-upgrade wedge where every complication tap sat on a grey 00 and bounced back to the clock face until a reboot. Denied sharing now explains the fix instead of imitating a sensor failure.

## 1.15.1

- Red edge ring on the watch app icon (App Review flagged the all-black background).

## 1.15.0

- Watch: recover HKWorkoutSessions orphaned by a killed process — fixes the app bouncing back to the clock face on every launch until force-quit.
- Watch HR monitor: 5-minute rolling HR history chart one swipe left of the readout.
- Version label on the watch home screen; restored POTS Test/Episode icon tints when locked.

## 1.14.0

- Watch WorkoutManager: dual-path HR delivery with end-date dedupe, dead-query self-heal, and mode-switch teardown.
- Orthostatic/stand baseline uses the last 30 s before the transition.
- HRV Progress: pooled "Both" average by default, plus a "Compare" overlay.
- Analysis Outlook: latest-bucket readout row with a rolling average.
- Milestones: SDNN group, cumulative activity-agnostic exercise milestones, protocol-adherence and hydration groups, longer streak tiers.
- Day summary: "What would raise confidence" breakdown.
- Sheet sizing keyed off the safe-area frame (Android edge-to-edge correctness).

## 1.13.1

- Version bump for an iOS build.

## 1.13.0

- New "Take an HRV reading" clean-day protocol criterion (in-app captures only; Health imports don't count), with editor support.
- Large "Score & Daily Protocol" home-screen widget on Android; refined widget resize behavior.
- Reworked Analysis tab and day-summary presentation.
- Watch and widget theme refinements; insights report adjustments.

## 1.12.0

- Home-screen widgets on both platforms from one shared payload: iOS WidgetKit target + app-group bridge, Android renderers with a headless entry. Start-HRV deep link.
- Health: workout mapping and richer HealthKit / Health Connect source handling.
- Crash-warning notification alongside the morning reminder.

## 1.11.0

- Progress and Insights fall back to a deterministic 30-day demo month on an empty journal, behind a demo banner. The Journal itself never fakes entries.
- Morning reminder (settings-derived, reconciled on launch).
- Downturn detection in scoring.
- Clean-day protocol editor and prompt sheet.

## 1.10.0

- Richer AI reports, tappable metric charts, perfect-100 day score.
- Play Store listing assets.

## 1.9.0

- Freemium model (pro | trial | free) with a 7-day local trial.
- Gated: Progress week/month/year, live HRV capture (1/day free), live POTS captures, AI report cards, watch POTS rows. The root subscription gate is gone; the paywall is now an on-demand sheet.
- Camera-PPG HRV setup flow; HRV pipeline, analysis and scoring refinements.

## 1.8.0

- Android is a first-class platform: Health Connect behind the same `HealthApi`, camera PPG (torch re-assert for LEGACY-HAL devices), Google Play Billing in the shared paywall.
- Watch surfaces and copy gated to iOS; POTS flows use in-app strap capture on Android.
- Android sheet stack renders in-app, native date/time pickers, keyboard-aware onboarding, opaque header/tab bar.
- HRV source default: last deliberate pick, else paired strap, else camera.
- Local notifications removed entirely on both platforms (reintroduced deliberately in 1.11.0).

## 1.7.0

- HR complication polish (arc-matched dot, tighter Δ spacing, no label wrap at 3-digit maxes).
- Expanded type catalog: 10 Apple Workout activity types, 28 POTS/long-COVID/MCAS symptoms, 17 food and non-food triggers.
- Types are alphabetized by label, with "Other …" catch-alls pinned last.
- Default clean-day protocol sleep target is 7h (was 8h).

## 1.6.0

- De-medicalized copy for App Store review: "clinical-grade" → "lab-quality", "medical thresholds" → "research-backed", crash advice no longer names specific supplements, "POTS threshold met" → "Sustained rise ≥30 bpm".

## 1.5.0

- Watch POTS Episode capture (stairs / sit-to-stand / lay-to-stand: baseline → transition → 60 s recovery), with a complication deep link.
- Phone-side POTS features: orthostatic intro, watch arrivals, analysis categories.
- Naming synced to "POTS Test" / "POTS Episode" across the app and watch.

## 1.4.0

- Apple Watch companion: live HR monitor and guided POTS stand test.
- Milestones filter and completed-today card.

## 1.3.0

- Subscription gate and IAP store.
- HRV watch-prep flow, HealthKit sleep-stage summaries, local reminder notifications.
- Waveform sidecar storage, debounced MMKV persistence, journal store migrations.
- Analysis/charts and HRV progress updates, balance chart, scoring refinements.
- Added `NSLocationWhenInUseUsageDescription` for Apple ITMS-90683.

## 1.2.0

- UI, HRV, scoring, health and store refinements.
- Added `NSMicrophoneUsageDescription` to clear App Store validation.

## 1.1.0 and earlier

- Phone-camera (PPG) HRV capture as a third signal source.
- Backups, HRV redesign, ECG capture via a native HealthKit module, onboarding and legal screens.
- EAS Update OTA pipeline.
- Initial native Expo / React Native app, ported from the static web journal.
