# CLAUDE.md — project notes

**Autonomic Journal** is a private, offline-first app for tracking autonomic
recovery. The app is a native **Expo / React Native (iOS + Android)** build that
lives in **`mobile/`**. **All state is on-device** — no accounts, no sync, no
health data ever leaves the phone. The app makes exactly one network call of
its own, the anonymous cohort ping in `src/store/ping.ts` (one date, one
platform letter, no identifier), plus the opt-in giveaway sign-up (below), the
one request that carries anything personal, and the access-code check, sent only
when somebody types a code in; everything else in `sls/` belongs to the
private store-analytics dashboard at `/master`, not to the product. (A
previous pure-static-HTML PWA under `docs/` has been removed; the mobile app is
the app.) Platform split: the Apple Watch companion, HealthKit and ECG are
iOS-only; Android uses **Health Connect** (`src/lib/health/healthConnect.ts`,
same `HealthApi`) and hides every watch surface behind `Platform.OS === 'ios'`.
Both platforms share BLE strap + camera-PPG capture and the Play/App Store
subscription paywall (`src/store/iap.ts`).

See `mobile/README.md` for a fuller map. This file is the quick orientation.

## Layout

| Path | Purpose |
| --- | --- |
| `mobile/` | The app — Expo / React Native |
| `landing/` | Marketing landing page (separate from the app), plus the articles at `/insights` |
| `landing/static/og/` | One 1200x630 social-share card per article, **committed**: the article's own cover with the brand strip along the bottom. Built by `npm run og` (`landing/scripts/gen-og.mjs`) and by npm's `prebuild`, so a deploy cannot ship an article with no card; `og:image` points here while the page still renders `photoLocation` untouched. Redesigning the strip is `npm run og:overlay && npm run og -- --force`. `landing/tests/og.test.mjs` is the strict check |
| `landing/master/` | Private store-analytics dashboard served at `/master/` — framework-free HTML/CSS/JS, inlined into one prerendered page by `landing/src/routes/master/`, signed in via Cognito. Installs as a PWA (manifest + service worker in `landing/static/master/`), paints from its localStorage cache and refreshes every 5 minutes. See `MASTER_DASHBOARD.md` |
| `sls/` | The `/master` dashboard's API + DynamoDB table. **Nothing the mobile app uses** |
| `mobile-dashboard/` | Austin's PERSONAL phone version of `/master` (Expo, not for the store): same `/api/master` + Cognito sign-in, reads `PINGS` in its `compact` form (gzipped) and tops it up rather than refetching, and gets instant Expo pushes for new installs, sales and hard crashes, sent by the ping handler (`sls/lambdas/push/expo.js`). Needs a native build for push. **Nothing the mobile app uses** |
| `infrastructure/` | CodePipeline / CodeBuild stack; `buildspec.yml` at the root drives it |
| `FABLE_BUILD_PROMPT.md` | Historical build spec used to bootstrap the native app |

Pushing to `main` builds the landing site, syncs it to S3, invalidates
CloudFront and runs `sls deploy` — one pipeline for all three.

## Inside `mobile/`

| Area | Location |
| --- | --- |
| Routes (Journal · Analysis · Milestones · Insights + full-screen HRV) | `app/` (expo-router) |
| Built-in type registry (`READING_TYPES` / `ACTIVITY_TYPES` / `MED_TYPES` / `SYMPTOM_TYPES` / `TRIGGER_TYPES` / `MEAL_TYPES`) + field/summary helpers | `src/lib/registry.ts` |
| User-defined types layered over the registry (`typesFor`, `addCustomType`, `deleteType`) | `src/lib/typeCatalog.ts` |
| Scoring/grading (`computeScores`, `bandsFor`, `rowScoreCategory`, `hrvComposite`) | `src/lib/scoring/` |
| HRV pipeline (artifact correction, time/frequency domain, coherence) | `src/lib/hrv/` |
| Analysis / milestones / AI-insights builders | `src/lib/analysis/` |
| BLE heart-rate manager (0x180D / 0x2A37 RR parsing) | `src/lib/ble/` |
| Health wrapper (HealthKit on iOS · Health Connect on Android, one `HealthApi`) | `src/lib/health/` |
| MMKV store + `save()` | `src/store/store.ts` |
| Theme (light/dark), component library, charts, sheets | `src/theme/`, `src/components/` |
| Journal sections / summaries / forms / live capture / settings | `src/features/` |
| Unit tests (scoring + HRV) | `src/lib/**/__tests__/` |

## State shape (the persisted JSON)

State is a single object persisted to **MMKV** under the key
`autonomic.journal.v1` (`STORAGE_KEY` in `src/store/store.ts`), same schema as the
old web app so old `export.json` files import directly.

```jsonc
{
  "version": 1,
  "settings": { "theme": "light" | "dark",
                "units": "imperial" | "metric",   // display only; undefined = imperial (lib/units)
                "reminder": { "enabled": true, "time": "08:00" },  // daily morning nudge; source of truth for the OS schedule
                "cycle": { "enabled": true, "mode": "regular" },   // cycle-aware tracking (lib/cycle); phases are derived, never stored
                "protocolHistory": [ { "from": "YYYY-MM-DD", "protocol": { /* Protocol */ } } ] },  // append-only; past days are judged by protocolForDay (scoring/day.ts), so a stricter protocol never shortens an earlier streak
  "profile": { "sex", "birthday", "weight", "height", "pacemaker?", "cpap?" },  // read into every ScoreContext via profileCtx: age recentres the baseline RMSSD band, pacemaker and cpap change grading (below)
  "customTypes": { "meds": { "custom-magnesium": { /* pure-JSON TypeDef */ } } },  // user-created types (activities/meds/symptoms/triggers)
  "hiddenTypes": { "symptoms": ["nausea"] },  // built-in types the user deleted (only allowed while unused)
  "meta": {
    "lastUpdated": "<ISO timestamp>",      // stamped by save(); see rule below
    "lastImport":  { "name": "file.json", "at": "<ISO timestamp>" }
  },
  "days": {
    "YYYY-MM-DD": {
      "sleep":      { "bed": "HH:MM", "wake": "HH:MM", "quality", "hrLow?", "hrHigh?",
                      "stages?": { "deep": 0, "rem": 0, "core": 0, "awake": 0 } },  // minutes, Health-staged nights only
      // readings/activities/meds/symptoms are logged-entry ARRAYS, each item
      // { id, type, time, note, ...templateFields }, where `type` keys into a
      // registry map (READING_TYPES / ACTIVITY_TYPES / MED_TYPES / SYMPTOM_TYPES)
      // or into state.customTypes for user-created types. Entries use an ordered,
      // typed field schema (number / select / time / check / text / textarea /
      // {divider:true}).
      "readings":   [ { "id", "type", "time", "note", ...fields } ],
      "activities": [ { "id", "type", "time", "note", ...fields } ],
      "meds":       [ { "id", "type", "time", "amount", "note" } ],
      "symptoms":   [ { "id", "type", "time", "note", ...fields } ],
      "food":       { "water": 0, "salt?": 0, "meals": [], "triggers": { "<triggerType>": count } },  // water in litres; salt in mg of SALT (not sodium) in every unit system, absent = not logged
      "digestion":  { "movements": [ { "id", "time", ...fields } ] },
      "cycle":      { "flow": "spotting" | "light" | "medium" | "heavy", "imported?", "note?" }  // logged bleeding only
    }
  },
  "bodyTemp": { "YYYY-MM-DD": { "wrist?", "bbt?", "skin?" } }  // overnight °C (skin = delta); top level, never a logged day
}
```

## Important behaviors / conventions

- **Every mutation flows through `save()`** in `src/store/store.ts`, which stamps
  `meta.lastUpdated = new Date().toISOString()`. **Never write MMKV directly** —
  the store exposes an external store + `useSyncExternalStore` so React re-renders.
  The disk write is **debounced** (`src/lib/persist.ts`) and flushed whenever the
  app leaves the foreground; call `flushSave()` if a write must not wait.
  `save()` re-wraps `state.days` **only when a day was touched**, so the
  O(history) `useMemo`s keyed on `days` (Analysis sections, milestones) skip
  settings-only saves — day writes must go through `ensureDay` / `upsertEntry` /
  `deleteEntry` / `mutate` (they mark the flag), never via `getState().days`.
  Nested maps consumed by memo deps (`customTypes`, `hiddenTypes`) are replaced
  wholesale on edit (`typeCatalog.ts`), not mutated in place, for the same
  reason. Cheap subscribers should use `useStore(selector)` returning a
  primitive rather than `useAppState()`.
- **Waveform arrays never live in the journal.** `rrRaw` / `sampledHr` /
  `sampledSdnn` go to a sidecar MMKV instance keyed by entry id — write via
  `storeWaveform()`, read via `getWaveform()` (`src/lib/waveforms.ts` has the pure
  split/extract/import helpers). Readings AND activities: a workout imported from
  the health store keeps its full HR trace as `sampledHr`, which powers the
  workout report (`WorkoutSummary` + `WorkoutHrChart`, zones in
  `src/lib/workoutZones.ts`); tapping such an activity row opens the report
  instead of the edit form. `rrClean` isn't stored at all (re-derived via
  `correctArtifacts`). Exports carry a top-level `waveforms` map; old exports with
  embedded arrays still import. A dev-build warning fires if an inline array ever
  reaches the persisted journal.
- **Imports** record `meta.lastImport` (`{ name, at }`) before calling `save()`.
- **Periodic health-store import pill.** With Health connected, the app quietly
  checks today's Apple Health / Health Connect data on launch, on EVERY
  foreground and on the Journal's pull-to-refresh (iOS: custom overscroll brand
  mark; Android: RefreshControl) — `<HealthUpdatePill/>` in the root layout +
  `src/features/HealthUpdates.tsx`. **There is no throttle on the foreground
  check and that is deliberate**: opening the app IS the request to bring it up
  to date, there is no background execution here so a foreground is the only
  moment a check can happen at all, and the hourly pacing it used to carry meant
  a reading taken minutes ago was invisible unless the user remembered to pull
  the Journal down. Nothing is needed to keep it cheap — the check is silent
  unless it finds something not already offered, and `runCheck` refuses to start
  while one is running or while the pill or import card is up, so foregrounds
  cannot stack. Every check calls `HealthApi.requestAuth()`
  first — a permission we never asked for otherwise reads back as "nothing new"
  forever. That request is self-gating (`src/lib/health/askedAuth.ts`): silent
  when the platform has nothing left to ask, at most one prompt per app launch
  otherwise, concurrent callers coalesced into one sheet, and only the Connect
  buttons pass `force`. It covers the whole set both devices need (the watch's
  workout SHARE included) plus ECG, which rides on the local
  `modules/ecg-health` module because the kingstinct library can't express it.
  It offers only non-duplicates not authored by
  this app (dedup rules are pure + tested in `src/lib/health/updateSet.ts`; HRV
  needs real RR ≥ 4 min). Imports file themselves; the pill is a receipt that
  NAMES the newest thing a check wrote ("Imported sleep from Apple Health" +2)
  and fades after `RECEIPT_MS` unless a poor-quality reading awaits a decision.
  Tapping opens the WHOLE DAY's imports, newest first by when they happened,
  read out of the journal (`importedRows`, `src/lib/health/importLog.ts`, pure +
  tested: entries with `imported`, plus a night with `sleep.imported`), never a
  per-check list. Settings → Apple Health shows the same `ImportedList` under
  "Imported today", which is what let the pill stop standing until tapped. A
  tick there removes and declines; the night is listed but not removable.
  Viewing the card or dismissing the pill marks those item keys "seen" (plaintext
  `autonomic.flags` MMKV, 48h TTL) so the pill never re-offers them. Deleting an
  imported entry is stronger: `deleteEntry` records its `healthKey` (stamped at
  import) plus a day/kind/type/time fingerprint in a permanent declined list
  (`src/lib/health/declined.ts`), and `filterDeclined` keeps the pill from ever
  suggesting that sample again. The fingerprint is a TOMBSTONE with the journal's
  own tolerance (same type within `NEAR_MIN`), not an exact-minute match: one
  workout reaches a health store more than once (the watch, then Garmin
  Connect's or Strava's copy an hour later, a minute either side), and the
  later copy was imported straight back after a delete. Settings →
  Apple Health → "Check for updates" ignores that memory and sweeps the last 24h
  (`checkHealthUpdatesLast24h`). Imports write through the normal store paths
  (scores + waveform sidecar).
- **ONE Apple Health sample is ONE journal reading, whoever files it first.**
  A watch session reaches the journal two ways — the watch-sync card (and the
  on-demand "import from Apple Health" card) building a reading out of the
  heartbeat series, and the quiet import check filing the same series on its
  own initiative. There is no throttle on that check and a foreground is what
  triggers it, so putting the phone down to use the watch and picking it up
  again IS the moment it fires; it filed the sample under a kind nobody told it
  (`kindOpen`, "Apple Watch HRV") and the card then wrote a second copy beside
  it as "Baseline HRV". The sample therefore has ONE identity, the import's own
  item key (`hrv-<startMs>`, from the series' `startDate`, which `rrSearch` and
  the daily read derive identically): `HrvResults` takes it as `healthKey`,
  stamps it on the entry, and `filedFromSample` (`health/updateSet.ts`, pure +
  tested) asks whether the day already holds it — by key first, then by the
  same type/time tolerance the check itself uses. If it does, the write lands
  ON that entry (same id, so the sidecar blob replaces the import's rather than
  orphaning it) and the kind the user chose in the session replaces the
  undecided one. The import's note is kept when the card has none; `imported`
  deliberately is NOT, because the trust rule for an imported HRV reading gates
  on `durationSec` meaning real RR coverage and this entry's is the session's
  elapsed time. `buildUpdateSet` skips a candidate whose key is already stamped
  on a reading, which is the one rule that still holds when the two paths
  disagree about the minute. And a `healthKey` alone now tombstones on delete
  (`noteDeclinedImport`): a watch-synced reading is not marked `imported`, so
  deleting one used to leave the sample free for the next check to file
  straight back. The pairs already in a journal are two entries with two ids,
  so fixing the write paths cannot merge them: `repairDuplicateWristReadings`
  (`health/updates.ts`, over `health/dupeRepair.ts`, pure + tested) folds them
  ONCE per install. It needs no health read and no permission — the evidence is
  entirely in the journal — which is why it sweeps the WHOLE of it rather than a
  recent window, and runs whether or not Health is still connected. The rule is
  deliberately only this bug's own signature: two wrist HRV readings close
  enough to be one series (the key when both carry one, else `NEAR_MIN`), one of
  them `imported` and one not, EACH MATCHING ONLY THE OTHER. Two readings
  somebody genuinely took minutes apart are both un-imported, and two copies
  from the check cannot exist, so the mixed pair is the fingerprint; an
  ambiguous day is left alone, because deleting a measurement on a guess is not
  a tidying job. The card's own entry stays (it carries the kind the user chose
  and the capture-quality stamp) and takes the sample's key BEFORE the copy is
  deleted — the delete tombstones the sample, so the entry that will be the only
  thing claiming it has to be holding its key first. JS only.
- **What the user logs in Health ITSELF — symptoms and medication doses — is
  imported too, and the two halves are asked for in completely different ways,
  because they are not the same kind of object** (1.39, iOS only: Health
  Connect has no record for either, which is why the write side has none, and
  why `scope: 'connect'` resolves to the core set there — a record type with no
  `android.permission.health.*` behind it is the consent-loop trap).
  **A SYMPTOM is an ordinary HealthKit read permission, so it rides the Apple
  Health CONNECT ask** (`scope: 'connect'`, `HK_CONNECT_SET_KEY`, `hk1connect:`
  = `CORE_READ_IDS` + `LOGS_READ_IDS`, passed by exactly the two Connect
  buttons — the wizard's "Connect your data" and Settings → Connect Apple
  Health). Connecting Apple Health IS the consent, the way it already is for
  readings, sleep and workouts. It is its OWN scope under its OWN key and may
  never join `CORE_READ_IDS`: that set's key is the once-only ask latch for
  every BACKGROUND path, so widening it makes `hasAskedAuth` read false for
  every existing install and the next quiet update check raises a HealthKit
  sheet nobody tapped anything to get. `CORE_READ_IDS` / `WRITE_IDS` /
  `HK_SET_KEY` stay byte-identical, pinned by
  `health/__tests__/authSets.test.ts`. The other `requestAuth({ force: true })`
  call sites stay on the CORE set (`WatchPrep`, `HealthImport`, `WatchBrands`,
  `health/sources.ts`): those are mid-flow asks for one feature, and a strap
  setup card has no business listing 23 symptom types. An install that already
  connected meets a ONE-TIME catch-up row in Settings → Apple Health
  (`LogsCatchUpRow`, "Also import what you log in Health"), shown only while
  `readAuthStatus('logs') === 'shouldRequest'` — the one honest question iOS
  allows, meaning the sheet has never been shown for these types — which
  disappears for good once it has, with no toggle and no stored flag: the
  platform already holds the answer and a second copy could only disagree.
  `settings.healthLogs` is GONE (1.40); `migrate` DELETES the key rather than
  normalising it, because `settings` is spread from the stored object rather
  than rebuilt field by field, so an untouched key would sit in the journal and
  in every export of it for good.
  **The two logs reads are the one PACED part of the import check**
  (`lib/health/logsSweep.ts` pure + tested, `logsSweepMemory.ts` the flags-MMKV
  shell): at most once per `LOGS_SWEEP_MIN_MS` (1h) per day key, always on the
  first check of a new day key, always on an explicit user action
  (`checkHealthUpdatesLast24h` and the Journal's pull-to-refresh both pass
  `explicit`), and stamped only after a read actually went out so a skipped one
  never pushes the next sweep an hour away. `readSymptoms` is one native
  category query per mapped type and `checkHealthUpdates` runs on every
  foreground; HealthKit never reports read grants, so somebody who DENIED the
  symptom types in the connect sheet is indistinguishable from somebody with
  nothing logged there and would be swept forever. **The no-throttle rule for
  the check AS A WHOLE is untouched** — opening the app is the request to bring
  it up to date — and there is deliberately no "stop after N empty sweeps"
  back-off, which would silently retire the feature for anyone who logs
  symptoms in Health only occasionally.
  **Symptoms** are a curated join
  (`src/lib/health/symptomMap.ts`, pure + tested): a HealthKit type is mapped
  only where the journal means the SAME thing, every omission is a decision
  (diarrhea and constipation are BOWEL MOVEMENTS here, with a Bristol form, so
  importing them as symptoms would count one event twice), two HK types may map
  to one journal type, and **value 1 is never imported** — it is `notPresent` in
  both `HKCategoryValueSeverity` and `HKCategoryValuePresence`, so one rule
  reads either enum and the one case that must never become an entry is the one
  the two enums agree on. Severity lands in the entry's own `severity`
  field (below); imports from before it existed wrote it at the start of the
  NOTE ("Moderate · From Apple Health"), which `severityOf` still reads.
  **A MEDICATION is a PER-OBJECT authorization, so it is not a permission
  toggle at all — it is a "manage which medications" ACTION, closer to the
  strap picker than to a switch.** Doses need iOS 26 and ride
  `modules/ecg-health`, not the kingstinct bridge: a dose event is neither a
  quantity nor a category type, and its name is not even on it —
  `HKMedicationDoseEvent` carries the dose, unit and log status plus a
  `medicationConceptIdentifier`, and the NAME lives on
  `HKUserAnnotatedMedication`, so the module runs the medication-list query
  first and joins on that identifier (a dose it cannot name is DROPPED rather
  than filed as an unnamed medication). **The batch API is fatal**: a medication
  is an object authorized one tick at a time rather than a sample type, so
  `requestMedicationAuth` calls `requestPerObjectReadAuthorization` for
  `HKUserAnnotatedMedicationType` alone, and naming either medication type in
  `requestAuthorization(toShare:read:)` does not fail — HealthKit RAISES
  (`_throwIfAuthorizationDisallowedForSharing`), which no Swift `catch` can
  reach, so the process aborts. 1.39.0 (92) shipped that and SIGABRTed on every
  phone that turned the toggle on. The DOSE type is never asked for at all:
  authorizing a medication grants its doses with it, and the type is read-only
  to third parties. The picker may only ever be reached from a TAP, since it may
  present a sheet on any call.
  **It is NOT in fact "presented on every call, granted or not" — that claim was
  wrong and the whole shape of this row rested on it.** Measured on a real
  phone: with the install's medications already shared and the rest archived,
  HealthKit had nothing to ask, returned `ok` INSTANTLY and presented nothing,
  so the button visibly did nothing. A sheet appears only when something is
  undetermined AND unarchived. Apple also asks about a medication when it is
  ADDED in the Health app, which is why a new prescription is less invisible
  than the row's original justification assumed. The shape of that call is
  pinned from the Swift source in `health/__tests__/authSets.test.ts`, since no
  JS test can reach it.
  **Because a grant covers only the medications ticked AT THAT MOMENT, there is
  a permanent way back to the picker**: `MedicationsRow` in Settings → Apple
  Health ("Choose which medications to import"), rendered only when
  `medicationsSupported()` (iOS 26), over the dedicated `openMedicationPicker`.
  Without it a prescription added later imported nothing and said nothing, and
  the only route back was turning the feature off and on. It deliberately does
  NOT go through `requestAuth({ scope: 'logs' })` (the symptom batch is settled
  once; this half never is), marks NO latch (a latch would be a claim about a
  sheet that always shows), and its answer is NOT a grant: Apple's `success` is
  false only on an error, so nothing is persisted on it and nothing reports
  "shared". There is no "on" state to draw and inventing one would be a claim
  the OS does not support.
  **The picker reports its own reason, and most not-successes are HealthKit
  ERRORS rather than `success == false`**: Apple's own example catches
  `errorUserCanceled` for a closed picker and a Health app with no medications
  answers `errorNoData`. The native side used to resolve a bare `false` for all
  of it, so one sentence ("Could not open the medication list") stood for four
  different outcomes and was WRONG about the two commonest. `hkCode` in the
  Swift maps each error to one stable word (`canceled`, `nodata`, `denied`,
  `notdetermined`, `unavailable`, `restricted`, `invalid`, `locked`, and
  `hk<code>` for the case nobody anticipated, which stays identifiable from a
  support dump rather than flattened into the general failure); the call
  resolves `{ ok, code, message? }` and runs inside `DispatchQueue.main.async`,
  since its whole purpose is to PRESENT a sheet and an Expo `AsyncFunction` body
  does not run there. `lib/health/medPicker.ts` (pure + tested) reads all three
  shapes — the structured answer, an older binary's bare boolean as `ok`/
  `failed`, and absent as `missing` — and `medPickerNote` gives every
  not-success its own sentence: **null for `ok` AND for `canceled`** (the Health
  sheet just answered is the receipt, and `success` is not a grant, so there is
  nothing to claim either way), `nodata` as INFO rather than an error (the fix
  is in the Health app, which this button can do nothing about), `denied` /
  `notdetermined` pointing at `healthPermissionPath()` (passed in, so the module
  stays pure), and the default branch putting the CODE in the sentence — that
  branch exists because nobody knew what would land in it, so the word a support
  dump and a `/fault` row carry has to be the word on screen too. Reported
  inside the sheet (`StoreError` for an error, the sheet's own body text for
  info), never with `toast()`, which cannot be seen from in there.
  **An `ok` is TIMED, because `success` cannot say whether a sheet was SHOWN**
  (`MED_PICKER_PRESENT_MS` = 800, `resolveMedPicker`, pure + tested): HealthKit
  reports it both ways, and only one of the two needs a HUMAN — a presented
  sheet costs its animation up, a decision and its animation down, over a
  second even when dismissed at once, while a non-presentation returns in
  milliseconds. Under the bar an `ok` becomes `nosheet`, which is the ONE case
  that must say something, since the user tapped a button and watched nothing
  happen; the note is INFO and says what they can do (add or unarchive a
  medication in Health, which asks there), never what is or is not shared —
  only the medication-list query knows that. It is a HEURISTIC and is named as
  one in the source; the exact alternative is a second native function
  returning the medication-list count, which is more Swift for one sentence.
  Nothing else is timed: a cancel, a denial or a failure means what it says at
  any speed, and an `ok` that cannot be timed is left alone rather than given
  an invented verdict.
  `isMedPickerFault` is false for `ok`, `canceled`, `nodata` and `nosheet` — a cancel is
  the commonest outcome there is and an empty medication list is the person's
  own data, and `nosheet` describes somebody's own Health app and is the NORMAL
  answer once their medications are settled, so a `/fault` row for any of them
  would count people USING the feature as people hitting a bug —
  and `health.medPicker` carries the code for everything else. `medPickerMemory.ts` keeps the LAST answer only (code, age, the OS's
  words, capped; NO medication name ever reaches it) for the support dump's
  `medication picker` row, where `never opened` is itself the finding for a
  phone that imports no doses.
  Only `logStatus == .taken` is read, as a
  predicate AND re-checked in JS: a skipped, snoozed or untouched reminder is a
  dose that did not happen. `src/lib/health/medications.ts` (pure + tested) is
  the matching and the dose text. A name is reduced to a CANONICAL form —
  strength and dose form stripped, a small synonym table applied — and BOTH
  sides go through it, so brand↔generic matches either way ("Fexofenadine
  Hydrochloride 180 mg tablet" → Allegra) and a custom type the user created is
  matched exactly like a built-in. **There is deliberately no fuzzy match**:
  a prefix rule pairs Magnesium Citrate with Magnesium Glycinate, and the
  Insights sweep would then publish findings about the wrong product. A dose
  that matches nothing is still OFFERED, with the type it would CREATE
  (`UpdateMed.create`), because a strict label match imported almost nothing and
  that is the failure mode that looks like the feature working. **Creating a
  type is held for review** (`splitForReview` now returns `ReviewItem`s, a
  reading OR a dose): a silent foreground check may file an entry, which the
  receipt can undo, but it may not reach into the type catalog on its own. The
  amount is filed WHOLE, unit included ("400 mg", "2 capsules" — `medAmountText`
  says what a `count` is counting from the medication's form), because the dose
  field is free text that holds its unit everywhere else in the app; the import
  used to strip everything but the digits. A dose with no recorded amount gets
  NO amount, never "0". The support dump carries the logs PERMISSION
  (`readAuthStatus('logs')`), the OS support and the picker's last answer, since
  all three gates fail silently. Native build (new read types + the module's
  changed signature).
- **One-time historical backfill.** Connecting Health in the welcome wizard offers
  a one-shot import of the last year (`HealthApi.readHistory`, `HISTORY_DAYS` in
  `src/features/Onboarding.tsx`): readings (HRV only with real RR ≥ 4 min; Android
  imports no historical HRV at all — Health Connect has no beat-to-beat series),
  nights of sleep with overnight HR + stages, workouts with their HR trace, and
  meds (which read EMPTY — there is no historical dose query — and which may
  never create a type: a year-long sweep would mint them in bulk with nobody
  looking). It deliberately imports NO historical symptoms either, opt-in or
  not: that is 23 queries × a year, a different cost question, and it has never
  been imported. Guarded by `meta.healthHistoryImported` and written
  in a single `mutate()`. Sleep uses one range query bucketed by `groupNights`
  (`src/lib/health/sleepSummary.ts`, pure + tested) instead of 365 per-day reads;
  per-night HR and per-workout HR are the only per-item queries, pooled a few at
  a time, with `onProgress` driving the sheet's status line. On Android a
  workout's distance and HR come from the SESSION'S OWN APP's records, never
  every app's summed (`lib/health/workoutDistance.ts`, pure + tested): a Garmin
  run plus the phone's step-based distance was filed at 18.76 km for 10.75.
  `repairWorkoutDistances` (flags `workoutDistanceRepaired`) re-read and
  LOWERED the inflated ones once; it never raises a distance.
- **Reading heart rate from Health Connect can KILL THE PROCESS, and the
  breaker for it is per DAY, not per install** (1.40, `lib/health/hrPoison.ts`
  pure + tested, `hrPoisonMemory.ts` the flags-MMKV shell). Android's own
  module validates a heart-rate record in the Builder's CONSTRUCTOR
  (`if (heartRateSamples.isEmpty()) throw new IllegalArgumentException("record
  samples should not be empty")`), and the READ path builds every returned
  record through it — `HeartRateRecordInternal.toExternalRecord()` calls
  `buildWithoutValidation()`, which was plainly written to skip exactly that
  check and cannot, because the check sits one level up. So a stored record
  with no samples (the APK-based Health Connect on Android 13 validated
  nothing, so one could be written then and read now) takes down any app that
  reads heart rate over the window holding it. **No `catch` of ours can see
  it**: the conversion runs in the platform's read callback
  (`HealthConnectManager$ReadRecordsResponseCallback`), in a lambda posted to
  the executor Jetpack handed it — a `Dispatchers.Default` worker per Play
  Console's trace, NOT a binder thread — so it never reaches the library's
  coroutine, never becomes a rejected promise, never reaches `readAll`'s
  catch, and the awaiting promise simply never settles. **Since the build
  after 2.0 the process SURVIVES it**: that worker's `runSafely` hands the
  throw to the uncaught handler and keeps running, so the Android handler
  (`HrSampleCrash.kt` in `modules/app-env`) swallows this ONE exception —
  exact sentence, `IllegalArgumentException`, a `HealthConnectManager` frame
  in its stack, never on the main thread — records it as `kind: swallowed`
  (`native.swallowed`, NOT fatal), and does not chain. `readHr` bounds every
  read with `HR_READ_TIMEOUT_MS` (15 s) and, on a timeout, asks native
  (`takeSwallowedHrRead`) whether a throw was swallowed since the read began:
  yes poisons that read's own days (`poisonHrRead`, `hc.hrPoison`), no is a
  slow read (`hc.hrTimeout`, poisons nothing); either way the read returns
  null and the caller falls back. `REHEARSE_HR_POISON` in `hrPoisonMemory.ts`
  rehearses it in a debug build (native throws a simulated copy on a
  background thread; nobody can create the real record any more). A binary
  without the native half, or a process killed before its read timed out,
  still lands as a `native.crash` row on the NEXT launch, which is why the
  signature matched there is the platform's SENTENCE and not
  `IllegalArgumentException` (half of Android throws that). Every HeartRate
  read therefore goes through `readHr`, which returns NULL — never `[]`, or a
  poisoned day would read as a day the user's heart was never measured — for a
  window already known to crash us. The breaker is a set of DAY KEYS and a read
  is refused when any day it touches is in it: coarse in the safe direction (a
  poisoned night also blocks that day's pacing read, which is right — the
  record is somewhere in those hours), and narrow enough that every other day
  keeps its full curve. **Per install would be the wrong unit**: the poison is
  one record from one app, and switching raw reads off for the install would
  cost every day its heart-rate bands and recovery credit for ever. **BOTH
  HALVES ARE REQUIRED.** The crash says nothing about which window, so the
  shell stamps the days it is about to read BEFORE reading them (MMKV lands
  synchronously, which is the only reason a dying process can be trusted to
  have written it) and a day is poisoned only when a left-behind marker and a
  matching crash are both found; a marker alone is a swipe-away or an OOM and
  blacklisting on it would cost a user their curve for nothing. The marker is
  the UNION of concurrent reads (the year backfill pools nights, so a crash
  there poisons the batch — over-blocking beats a backfill that crashes,
  restarts and crashes on the same night for ever) and it is MOVED to
  `hrReadPrev` rather than deleted on capture, cleared only by the drain:
  the Android background wake-up reads the day's heart rate every quarter hour
  and never mounts the app, so it would otherwise eat the evidence before
  anything looked at it. Fallbacks go through `hrAggregate`, which returns
  scalars and never materialises a record: a night keeps its low and high (so
  the nocturnal dip still works) and a workout keeps min/avg/max, merged across
  apps — a mean cannot double-count the way a summed distance can. The pacing
  day load gets NO fallback (`hr: null`), because the curve is the one thing a
  scalar cannot stand in for and a thin day is a state the budget already draws
  honestly. Reported as `hc.hrPoison` once per state change, never per skipped
  read, and standing in the support dump as `heart rate reads blocked`. JS only.
- **A night is STITCHED, and an imported night can still grow.** Google Health
  (Fitbit, Pixel Watch) writes one night to Health Connect as several sessions
  cut wherever the wearer woke, and Android used to file the longest PIECE
  ("1:27 to 5:56, uninterrupted" for a night that ran to 10:40).
  `summarizeHcSessions` (`lib/health/sleepSummary.ts`, pure + tested) now runs
  every session in the window through `summarizeSleep`, per writing app (two
  apps are never mixed; the one that saw more sleep wins), with a wider gap
  (`HC_SESSION_GAP_MS`, 3h) because Google still calls a night with a 2½-hour
  waking one night. Separately, a night used to be final once filed, so a
  check at 6am froze the night as it stood then: `sleepToFile`
  (`lib/health/updateSet.ts`) now replaces an `imported` night with a LONGER
  read, never a night the user typed or corrected (`sleep.edited`, set by the
  sleep editor and by a confirm sheet whose times were changed).
  `repairSplitNights` (`lib/health/updates.ts`) re-reads the last 30 days once
  per install (`sleepStitchRepaired`, flags MMKV) for the nights filed before
  1.36. **iOS split nights too**, at a waking: `summarizeSleep` measured a
  session gap as everything between asleep blocks, so a 2h20m stretch the watch
  recorded as Awake cut a 6h39m night in two and filed the bigger half. Only
  UNRECORDED time counts toward the gap now (Awake is part of the night, both
  platforms), and the repair runs once more under `sleepStitchRepaired2`. The
  Journal's Sleep tile shows time ASLEEP for a staged night (`stagesForWindow`);
  the sleep GRADE still reads bed→wake, deliberately unchanged.
  **iOS never stitches ACROSS sources either** (2.1, `summarizeNight`): it
  used to union every app's samples, so a second sleep app (Bevel) writing the
  same night as the watch stretched it at both ends (a 4h night filed as
  10h 6m), and the year backfill, bucketing by END, let a sample begun the
  previous morning set bedtime (filed 5:42am to 5:22am, "23h 40m"). Each source
  is now summarized alone and one is the night: the Apple Watch first (Apple's
  default priority, which the API cannot read), then a staged source, then the
  most sleep. `groupNights` drops a sample that began before its window, as
  the per-day read's strict predicate does. `repairMixedSourceNights`
  (`sleepSourceRepaired`) re-reads filed nights once, since `sleepToFile`
  only accepts a LONGER night and these were too long.
- **An imported HRV reading only counts if it carries ≥ 4 min of real RR.**
  Health stores are full of short HRV samples (the watch's passive ~1-minute
  background measurement, a truncated Breathe session, another app's RMSSD
  record); they aren't comparable to a seated 5-minute reading and a year of them
  wrecks every average. The import paths refuse them (`health/updateSet`,
  `readHistory`), and `src/lib/hrvQuality.ts` is the second line of defence:
  `isTrustedReading` / `trustedReadings` drop `imported` HRV entries whose
  `durationSec` (stamped with real RR coverage at import) is under
  `IMPORTED_HRV_MIN_SEC`, in the Journal list, `scoreSet` / `blueZone` /
  `metricHistory`, `acReadVals` (so all of Analysis, Progress and
  the widgets), milestones and the Insights prompts. Readings captured in-app are
  never filtered, however short. Journals imported by older builds are repaired on
  load by `stampImportedHrvCoverage` (store `loadState`), which stamps coverage
  from the waveform sidecar — no RR ⇒ 0 ⇒ permanently excluded. Nothing is
  deleted: the entries stay in the journal and in exports, they just don't count.
  **Note `durationSec` means two different things.** On an IMPORTED reading it is
  real RR coverage, which is what the rule above gates on; on an IN-APP capture it
  is the elapsed session. So the 4-minute bar would pass a 5-minute camera reading
  holding 90 seconds of usable pulse, and it is not the field to reach for when
  asking about capture quality.
- **A capture's own quality is stamped on the reading** (`artifactPct`,
  `coverageSec`, `confidence` — `src/lib/hrv` computes them, `features/hrv/Results.tsx`
  writes them). It shipped in 1.25.2 (OTA); before that the results card SHOWED all
  three and the entry carried none, so a reading could not be judged on its own
  quality once the card closed — which is exactly the question about camera
  readings, and it was thrown away on every one. Stamped only when the metrics came
  from the beat series: the watch-summary fallback has no RR behind it, and a 0%
  artifact rate there would be a quality claim about a measurement we never saw.
  Capture-time gating is unchanged and is stricter for the camera already
  (`maxArtifactPct` 15 vs 30, plus beat repair and segment triage in `lib/hrv`), so
  these say how MARGINAL a kept reading was, not whether to keep it. **An IMPORTED
  reading now carries the same stamp, and says so before it is accepted**:
  `computeHrv` already runs inside `readImports` / `readHistory`, so the candidate
  rides its `quality` (artifact rate, confidence, beat count) to the import sheet,
  where `isPoorImport` (`lib/hrvQuality.ts`, pure + tested) puts a gold "Poor
  quality" chip beside the row and the artifact rate in its sub-line, and the same
  three land on the entry. The bar is the `confidence` ladder's own 'fair' edge
  (10% artifacts), NOT the capture gate (15/30%): capture REFUSES a reading over
  that, an import refuses nothing, so this is a warning at the only moment the user
  chooses. Unknown is never reported as poor — an SDNN-only sample has no series to
  grade. **Nothing de-weights on them yet** — they are recorded first so there is something to
  decide with, and a reading from an older build carries none of them, so every
  consumer must read `undefined` as UNKNOWN rather than as clean.
- **A REFUSED reading is offered, stopped early, and explained — a camera
  capture used to fail silently and expensively.** A review (Galaxy A54)
  described twenty to thirty minutes of attempts where "every recording has too
  much artifact to be saved", and every part of that was the app's doing. Five
  changes, and their order is the argument.
  (1) **Artifacts are charged over the beats the statistics are BUILT from.**
  `computeHrv` charged them over the dropped beats too, and charged those TWICE
  (once through `flaggedBeats`, which summed every cleaned segment including the
  discarded ones, and again as `droppedBeats`), so a reading that lost the finger
  three times could blow a 15% ceiling with every kept beat pristine — refused
  for a dropout `triageSegments` had ALREADY handled by throwing the stretch
  away. Two mechanisms doing one job, the second priced for a continuous strap
  trace. Dropouts are still reported, as `segmentsDropped` / `coverageSec` / the
  `thin` gate, and `confidence` still refuses 'high' to a reading that dropped
  one.
  (2) **`salvageable` is a first-class verdict beside `ok`**: refused, and the
  numbers are still a noisy version of the truth rather than of our own
  interpolation. Both bars hold or it is false — `SALVAGE_MAX_ARTIFACT_PCT` (30,
  which is already `SEGMENT_MAX_ARTIFACT` and the strap's own ceiling: past it
  SDNN is mostly interpolated intervals) and `SALVAGE_MIN_COVERAGE_SEC` (60).
  `Results` then does not auto-save but ASKS, once, on the reading in front of
  the user with the artifact rate in the sentence above the button; the entry
  carries `degraded: true`, the journal row wears the gold alert mark and the
  summary opens on a `CautionNote`. **It COUNTS** — day score, trends, insights,
  like any other reading — because a reading that saves and silently buys the
  user nothing is a worse answer to "I cannot get a reading" than the refusal
  was. The ONE behavioural difference is that it is not published to Apple
  Health / Health Connect, which have nowhere to carry the mark. **There is
  deliberately no "less strict mode"**: a setting flipped once in frustration
  degrades every later reading with nobody remembering it is on, and `trends/` /
  `insights/` would build claims about somebody's body on the result.
  Per-reading, no memory, or not at all.
  (3) **A reading that cannot get there is STOPPED where it is.**
  `hopelessCoverage` (pure + tested, beside the floors in `lib/hrv`) is half
  proof and half judgement and says which: the best coverage the remaining time
  could add still missing `MIN_COVERAGE_RATIO` is arithmetic, and a pulse
  arriving at under `TROUBLE_MIN_RATE` of the clock after `TROUBLE_GRACE_SEC` is
  a call. It never stops a reading already holding enough pulse to be
  salvageable. **It is fed what triage would KEEP, never the raw sum of
  collected intervals** (`liveCoverage`: kept seconds plus the stretch still
  being collected, which is undecided rather than lost). The raw sum was the
  bug behind the fault log's commonest camera row: a lock that breaks every
  fifteen seconds collects minutes of pulse while every stretch falls under
  `MIN_SEGMENT_BEATS`, so the rule saw a healthy reading, never stopped it, and
  `Results` refused it five minutes later holding zero beats (`art?`, which
  forces `cov<25`, so that signature never meant "no pulse"). The judgement
  half is deferred while pulse is arriving (`isRecovering`), so a fumbled first
  half minute is not stopped the second it settles, but only up to
  `TROUBLE_MAX_DISCARDED` broken stretches: past that it is a pattern. It is
  asked BEFORE the duration check, or a reading left in the background and
  returned to after its five minutes finishes instead. **A camera reading
  finished by hand inside the grace period is an abandon** (`'early'`), not a
  refusal. A stop by the app is FELT (`stopBuzz`, two short error pulses, never
  the sustained completion buzz): the phone is face down and the screen was the
  only thing that used to change. **The pulse gate accepts a smooth SWEEP as
  steady** (`assessPulse` in `lib/ppg/detect.ts`: CV under `STEADY_MAX_CV`, or
  `neighbourDeviation` under `STEADY_MAX_NEIGHBOUR_DEV`). Spread around the mean
  cannot tell noise from a trend, and deep paced breathing sweeps the rate far
  enough to cross 0.18 once per breath, which closed the gate once per breath
  and left a clean signal with minutes of pulse and no stretch long enough to
  keep. The second bar sits well inside what the first tolerates, so it admits
  nothing for being noisy; do not replace it with "ignore the worst interval",
  which was measured letting noisy readings through at double their RMSSD. The session store's own clock runs it — camera only, since a
  strap's answer is `rrSupport` and is known before the reading starts — and
  calls `abandonSession('signal')`, which writes NO result and fires neither
  `pingCaptureCompleted` nor `pingActivation`: the gap between `cap` and `hrv` is
  the only place an abandoned capture exists in the counters, and crediting one
  would close it. It DOES report `hrv.abandoned` on the fault route (below).
  (4) **The advice is real, and it arrives at the moment of failure.**
  `lib/ppg/tips.ts` (pure + tested) is ordered by how often each thing is the
  CAUSE, which is why pressure leads — pressing occludes the capillaries whose
  pulsation IS the measurement, so the harder somebody tries the worse their
  reading gets, and that sentence was nowhere in the app. `leadTipId` promotes
  one tip from what `ppgTrace` actually saw ("frames arrived, lens never covered"
  and "locked, then lost repeatedly" have different answers) and returns null
  rather than guessing; the promoted row is labelled MOST LIKELY in words and
  still wears its number, because the list IS an ordered set of things to try.
  `features/hrv/Trouble.tsx` renders it and is raised four ways — by the app on
  an early stop, from `Having issues?` on the reading card (which ABANDONS: a
  user saying they have trouble is saying this reading is no good), from the same
  button on the camera setup card after `TROUBLE_WAIT_SEC` of no pulse lock (20s,
  not 10 — a good lock routinely takes 8-12s, and a help link that appears on
  successful attempts teaches the reader to distrust every one), and from the
  refusal card. **It must not be opened `fitContent`**: that path is a plain View
  capped at 92% with NO ScrollView, so a six-tip list has its buttons clipped
  off. Its `onRetry` is INJECTED rather than reaching for `openCapture`, which
  would close a require cycle (Setup → CameraSetup → Trouble; and
  Setup → HealthImport → WatchSync → Results, which is why `HrvResults.onRetry`
  exists too). The camera setup card's first step carries `CAMERA_PREP_TIPS` —
  the `prep` subset, as four brief lines — because warming your hands or taking a
  case off can only be acted on BEFORE the reading, while the rest is diagnosis,
  and six paragraphs in front of a new user's first reading is what the welcome
  wizard deleted a whole step to avoid.
  (5) **A refusal is REPORTED.** `logError` was the wrong tool: it spends the
  once-per-install `/ping/err` population counter and would conflate a fingertip
  placement problem with a phone worth asking for a support dump. So `Results`
  calls `reportFault` directly with `hrv.refused` (and `hrv.salvaged` when the
  user keeps one), over `lib/hrv/refusal.ts` — pure + tested, and BANDED, because
  the message IS the fault signature and a raw artifact rate would file every
  refusal as its own bug. **The artifact band takes a BEAT COUNT and reports
  `art?` when it is zero**: `computeHrv` divides the flagged beats by the KEPT
  beats (`clean.length ? … : 0`), so a reading that kept none arrives claiming
  0% and banded as `art<5` — the cleanest band there is, on a reading with no
  signal in it at all. It is the `isPoorImport` rule in the other direction, and
  the cost of getting it wrong is not cosmetic: the signature exists to separate
  "the finger was there and noisy" from "the pulse was barely arriving", a
  fabricated clean band puts every no-data refusal in the wrong one, and read
  across a whole report it looks like proof that nothing is ever refused for
  noise. Note it is NOT the same question as `hasFields` — a reading can keep
  beats and still compute no metrics, and there the rate is real. That buys occurrences beside install-days, split by
  platform / build / tier and ranked by breadth in the dashboard's Failures tab,
  with no new route, no lambda change and no deploy ordering. **The whole
  capture funnel now rides that route, per ATTEMPT** (`CAPTURE_TAGS` in
  `lib/hrv/refusal.ts`), for the phone-read sensors only: `hrv.attempt` from
  `beginCollection`, `hrv.filed` when the app saves one, `hrv.refused`,
  `hrv.salvaged`, and `hrv.abandoned` (`signal` / `user` / `early`) from
  `abandonSession`. The pings count people, once a day, so six failed tries and
  a success read as one start and one completion; here each try is one count,
  and "failed" is `attempt - filed - salvaged`. `hrv.attempt`, `hrv.filed` and
  `hrv.salvaged` are NOT failures (`CAPTURE_EVENT_TAGS`): they go through
  `reportEvent`, which always waits for the debounce, and every consumer that
  counts failures must leave them out (`isFailure` in the phone dashboard,
  `failuresOf` in the web one). The signature also says what was COLLECTED
  (`raw`), in how many stretches (`seg`), for how long (`dur`) and whether paced:
  `cov<25 raw50+ seg5+` is a lock that would not hold, `cov<25 raw<25` a pulse
  that never came. A refusal with no `dur` token is from a build that reported
  no attempts and is kept out of the per-attempt rate. Before this,
  `finishSession` fired `pingCaptureCompleted` and `pingActivation` BEFORE
  anything judged the beats, so a phone that could never get a reading read as
  activated with a full set of completed captures, and `hrv / cap` — the
  completion rate — counted every refusal as a completion.
- **Progress falls back to demo data on an empty journal. Insights does NOT.** `src/lib/demo.ts`
  generates a deterministic **60-day** sample history (`DEMO_DAYS`; seeded PRNG, keyed
  off today so it lands in the Analysis buckets and report ranges) that arcs from crash
  days up into the green. Two months, not one, because every windowed comparison in the
  app is a month against the month before — a 30-day sample gave the Insights view only
  one window and almost nothing to show. Each domain (sleep, BP, symptoms, gut, HRV)
  draws its own reading of the day around the shared arc rather than being one function
  of it, and `DEMO_MAG_START` puts a supplement onset mid-history so the before/after
  card has something real to find. Progress renders it behind `<DemoBanner/>` whenever
  `hasOwnData(days)` is false, and swaps to real data on the user's first entry.
  **Never fake the Journal**
  — it's where real data goes in, so a demo entry there would be tappable fiction; the
  demo only ever feeds derived views. `hasOwnData` is deliberately broader than the
  view's "is there anything to chart" gate (a single logged glass of water counts), so
  demo data can never sit on top of real data. **The Insights tab has no demo
  fallback**: its header states "57 days" beside a confidence ring, which is a
  first-person claim about the reader, and a user who had just erased everything read it
  as data that survived the wipe. It shows `InsightsEmpty` ("0 of 14 days", what to log,
  what arrives at 14) instead — the honest answer, and the one a brand new user needs.
  Everything the tab opens follows it: the AI report prompts (`AskAi.reportState`), the
  correlations prompt and `SinceExplain` all build from `getState()` with no fallback.
  The engine keeps its `demo` option and `WELCOME_CHANGE` ("You downloaded this app",
  the only fabricated finding anywhere in it) for the tests and the skeleton's
  measured-sample fallback; nothing in the app passes it any more. See
  `src/lib/__tests__/demo.test.ts`, which asserts the arc through the real scoring engine
  and the findings through the real insights engine.
- **"Clear all data" must leave nothing that was computed FROM the data.** The
  journal, the waveform sidecar and the plaintext backup snapshots go
  (`clearAllData` in `src/store/store.ts` + `deleteAllBackups`); the plaintext
  `autonomic.flags` MMKV deliberately stays, because it is about the PERSON and not
  the journal — install/cohort day, tier + trial start, ping flags, what's-new seen,
  and the review/founder/annual pacing all survive, so erasing a journal is
  not a way to re-earn a trial or be sold to again. The exceptions are the things in
  there that are CLAIMS about the erased data, and `clearAllData` resets each:
  retained Insights findings (`resetFindingMemory`), the report cached from them
  (`resetInsightsCache`), the Trend card's pinned headline (`resetTrendMemory` — a
  claim is live for the rest of its journal day, so a wiped app went on
  congratulating the user on numbers it no longer held), and the chosen "day one"
  (`setInsightsAnchor(null)`, a date pointing into a journal that no longer exists).
  `healthImportDeclined` is the one judgement call left the other way: keeping it is
  the never-nag direction. **Export is the mirror image** — `serializeState` writes
  the whole journal plus every referenced waveform (RR traces, workout HR traces,
  overnight sleep series), and none of the flags store, which is why an export/import
  round trip carries all the health data and no device bookkeeping.
- **A journal can VANISH, and until 1.40.1 nothing said so.** MMKV validates a
  store against its `.crc` sibling on open and DISCARDS the contents on a
  mismatch — silently, inside the native library: no exception, no rejected
  promise, `getString` simply returns undefined and `loadIssue` reads `'fresh'`.
  A file left inconsistent by a process that died mid-write (an iOS memory kill
  is the likeliest, and the one termination that raises no signal) therefore
  costs the whole journal on the NEXT launch, with the file still at its old
  size, because MMKV's allocation is a high-water mark and never shrinks.
  `_layout` reported only `'corrupt'`, so the case that actually happens
  reported NOTHING — indistinguishable from a fresh install, which is also
  `'fresh'`. **Snapshots on disk beside an empty journal is the signature**: a
  fresh install cannot produce it, since a snapshot is only ever written from a
  journal holding days. RestoreGate now reports it as `store.vanished`
  (`vanishMessage` in `lib/errorReport.ts`, pure + tested — BANDED, or every
  affected install files its own bug; `enc` splits "unreadable" from "gone",
  `kind` splits an empty store from an unparseable one) and stamps
  `lib/vanish.ts` (flags MMKV, so it survives the event it describes). Three
  things hang off that flag and each closed a way the recovery path ate itself.
  **`runDailyBackup` WRITES but never ROTATES while it is set** — `KEEP` is 5,
  so a user who loses a journal, taps "Start fresh" and logs one thing a day
  had every good snapshot rotated out inside five days, the app looking like it
  worked throughout. **`pruneWaveforms` refuses to run against a journal with
  no days**: reaching its success path empty means a journal that was emptied
  and written back, and pruning on it deletes every RR trace, workout curve and
  sleep series in the sidecar on the launch after the loss. And
  **`migrateLegacyJournal` needs NOT-SMALLER as well as newer**: "newer wins"
  was written for an interrupted migration, where it means better, and could
  not tell that from a session that fell back to the plaintext store because
  the Keychain was locked, started empty, and stamped it when the user typed
  one entry — always newer than the real journal in `secure`. A journal with
  fewer logged days now never overwrites one with more, whatever its timestamp.
- **The journal is TWO copies in two MMKV files, written alternately, and a
  journal that cannot be opened is NOT an empty journal.** The vanish above was
  reproduced against the real MMKV core (a harness that SIGKILLs a writer at a
  random instant): a store holding ONE key is overwritten in place from offset 0
  on every `set`, with the CRC written last (`doOverrideDataWithKey`), so a kill
  anywhere inside a save leaves data and CRC disagreeing and the next open
  discards the file. 295 of 300 kills emptied the store. It is every save, not a
  rare rewrite, and two KEYS in one file do not fix it (35 of 300 still lost the
  journal), which is why the second copy is a second FILE: copy A is
  `autonomic.secure`, the file every earlier build used, copy B is
  `autonomic.secure.b`, and `autonomic.journal.marker` says which is current and
  whether a write was in flight. `lib/journalSlots.ts` (pure + tested) is the
  rules; `store/store.ts` is the wiring. Order per save: marker "writing
  target, stamp S" → the copy that is NOT the newest → marker "current". A
  marker left "writing" at launch is resolved by the STAMP it recorded, never by
  comparing clocks, and files `store.interrupted` (a save that was cut off and
  cost nothing). **There is no migration to run**: the journal on a phone IS
  copy A, loading writes nothing, the first save lands in B, and an older build
  still reads A. **An older build writes A and knows nothing of the marker**, so
  an update rolled back and published again would return to a marker naming a
  stale B: the marker therefore records each copy's stamp, and an A that no
  longer carries its recorded stamp is the newest copy (`how: 'foreign'`). It is
  the RECORDED stamp that decides, never a comparison of the two, or a phone
  whose clock was once set ahead would prefer a stale copy on every launch.
  Nothing else may be stored beside the journal key (the recovery
  blob moved to its own store): a second key changes MMKV's write path. Same
  harness on this layout: 299 of 300 survived with one copy torn in 291, and the
  one loss was a kill inside the first write of an install with nothing in it.
  **The key has two rules of its own** (`lib/journalKey.ts`, pure + tested). A
  key that cannot be READ (`threw`: a device not yet unlocked since restart, or
  any Keychain failure) is not a missing key: no store is opened, plaintext
  included, the app holds a blank stand-in that `persistNow` refuses to write,
  and `retryStoreLoad` (every AppState change, a 5 s poll while blocked, and
  RestoreGate) swaps the real journal in when the key reads. And a key is never
  MADE while an encrypted journal is on disk (`missing`, read off the file's
  first four bytes, which MMKV zeroes when it discards): an encrypted file
  opened with a new key, or with none, reads as EMPTY and is overwritten by the
  first write, which is also why the waveform sidecar now throws while the
  stores are shut instead of opening its file without a key. `loadIssue` gained
  `'locked'` and `'keyLost'` for these; RestoreGate waits out a locked key
  (`UNLOCK_WAIT_TRIES`, counted only with the app on screen) and then offers a
  way on. `startOverWithoutJournal` is the ONLY path that gives up on the
  journal on disk and is only reached from a tap there: `keyLost` renames the
  files `<name>.lost-<stamp>` (kept, never deleted) and makes a key; `locked`
  touches nothing and runs on the plaintext ids, remembered in the flags MMKV
  until the key reads again. **Nothing that reads the journal at startup may
  run against the stand-in**: the root layout retries the load before its first
  render and runs everything past `drainNativeCrashes` only once
  `useStoreLoaded()` is true, or a once-per-install repair would find nothing
  and mark itself done and `syncPacingBackground` would read "not wanted" and
  UNREGISTER the job (it also refuses on its own, since foreground calls it
  too). The widget push and the Android headless render skip while it is not
  loaded, and `onStoreLoaded` re-asks the HealthKit observer question in a
  process that started locked. **`enc` in `store.vanished` used to be read when
  the report was built**, so `enc1` never proved the key was in hand at load;
  it is now what the journal actually opened on, beside `key:` / `mark:` /
  `copy:`, and a second row `store.vanishedWhy` carries the files' size bands,
  the launch kind, the previous app version and `run1` for a first launch after
  an update (`lib/storeMemory.ts`). Snapshots are also taken on every return to
  the foreground and, from the background wake-up, once the newest is
  `BACKGROUND_SNAPSHOT_STALE_DAYS` old (`lib/backupDue.ts`). **A snapshot is
  built in slices and never re-serializes a waveform** (`serializeStateSliced`
  over `lib/snapshotText.ts`, pure + tested): each blob's stored text is spliced
  straight into the output a few at a time, so the longest unbroken block is the
  journal's own stringify rather than one that grows with every reading ever
  taken. Each blob is still PARSED and the result thrown away, because one
  malformed blob spliced in would make the recovery file unreadable. The
  journal text and the id set are taken in one synchronous step, and
  `journalEpoch` aborts a snapshot whose journal was erased or replaced while
  it was being built. The Settings export still uses the one-shot
  `serializeState`. JS only.
- **The orphan sweep is the most destructive thing the app does unprompted, so
  it is gated three ways.** `pruneWaveforms` is a mark-and-sweep whose ROOT SET
  is the journal (`waveformIds`): anything in the sidecar the journal does not
  reference is deleted, so a journal that is empty, truncated or mid-repair
  condemns every RR trace, workout curve and sleep series on the device. It used
  to run on every launch inside `loadState` — which is MODULE LOAD, and
  `index.js` loads the bundle in headless background wake-ups that never mount
  the app, so it could sweep in a process with no screen and nobody watching.
  Now: the empty-journal check inside `pruneWaveforms`; the weekly clock
  (`lib/waveformPrune.ts` pure + `waveformPruneMemory.ts` the flags-MMKV shell,
  stamped BEFORE the sweep so one that throws is not retried every launch, and
  an unreadable or FUTURE stamp reads as DUE, since a clock moved backwards must
  not park it for a week); and `pruneOrphanWaveforms` in `store/store.ts`,
  called from the ROOT LAYOUT behind `runAfterInteractions` (`lib/defer.ts`)
  beside `runDailyBackup`, so it can only run in a process that actually opened
  the app. **The deferral and the clock answer different questions** — one is
  WHEN within a launch, the other HOW OFTEN across launches — and only the
  second cuts blast radius. A deferred task must not throw (an uncaught throw there is an uncaught
  fatal), so it swallows its own failures.
  Reclaiming bytes may never be the reason anything else fails: the sweep's own
  catch says it, "strays cost bytes, not correctness", and the support dump's
  `orphan waveforms` row is almost always 0.
- **`fillWatchHrvBands` is on the LAUNCH path, so both its guards are answered
  from the ENTRY.** It runs inside `loadState`, synchronously, before React
  mounts, and the sidecar read it makes is an encrypted MMKV get plus a JSON
  parse of a whole beat series — deliberately uncached (`readWaveformUncached`,
  so the sweep cannot evict the curves the Journal is about to draw), so an
  unguarded read is paid in full on every launch for every watch reading ever
  taken. `couldGainABand` asks whether the reading can gain anything at ALL
  before paying for `sec`. And a reading the repair CANNOT finish is marked
  `bandsTried`: the "idempotent with no flag" claim only ever held for readings
  it could complete, and one it could not re-ran a decrypt, a parse and a full
  artifact-correction + FFT on every launch, for ever, writing nothing. Mark
  ONLY where `missing` was non-empty and `add` came back empty — an empty
  `missing` is a reading already complete, not a repair that failed.
- **A memory kill is the one termination that leaves no trace, so MetricKit's
  `MXAppExitMetric` is drained too** (`native.exit`, `CrashLog.swift`). It is
  not an exception: no signal is raised, no handler runs, `crashDiagnostics`
  never mentions it, and neither the Java nor the ObjC hook can see it — so an
  app being jetsammed daily looks, in every other row of the error log, exactly
  like an app that never fails. It is also the termination most likely to stop
  a process mid-write and leave a storage file inconsistent, which is the whole
  reason it is collected. NOT fatal (`isFatalNativeCrash`): the counts describe
  a window already over and the app plainly relaunched to report them. Written
  only when something abnormal is in the payload. Native build, not OTA.
- **A spreadsheet export sits beside the JSON one, and JSON is ALWAYS the whole
  journal.** Import REPLACES everything on the device, so a partial JSON is a
  data-loss trap wearing a backup's name: the date range belongs to the two CSV
  shapes alone and the JSON row says so. Reached by a 3-second hold on
  Settings → Export data (`EXPORT_HOLD_MS`, deliberately shorter than the
  support dumps' 8s `DIAGNOSTICS_HOLD_MS`: this one hides a feature testers are
  meant to REACH, not a diagnostic reached once by being told where it is; a
  tap is still the immediate full JSON export it always was) — `features/ExportSheet.tsx`, beta, and `openExportSheet` is all a
  plain tap would need later. `src/lib/export/csv.ts` is pure + tested and must
  go through the app's OWN logic rather than a second copy of it, because the
  numbers people read are computed and stored nowhere: `dayScore` for the score,
  `sleepGradeParts` for the duration and grade, `stagesForWindow` for the stage
  split (so a hand-corrected night shows none rather than one describing a
  window that no longer exists), `typesFor` so a custom type's own spelling is
  the header, `isTrustedReading` so a watch's one-minute background sample is
  absent exactly as it is from the Journal, `budgetSeries` for the published
  pacing figures, `lib/digestion` for the worst stool form, and `lib/units` in
  the user's CURRENT setting with the unit NAMED IN EVERY HEADER. It never reads
  the waveform sidecar or the flags MMKV. Two shapes: a DAILY summary, one row
  per logged day with any column that is empty across the whole range dropped
  (nobody tracks forty symptom types), and EVERY ENTRY, long format, one row per
  field, which is what a PivotTable rebuilds any view from. **A column a
  spreadsheet has to sum may never hold "1h 29m"** — durations are decimal hours
  or whole minutes, never the `hm()` copy form. CSV hygiene is load-bearing and
  tested: RFC 4180 quoting, CRLF, a UTF-8 BOM (Excel on Windows reads a BOM-less
  file as the system codepage and turns every accent in a custom type's name to
  mojibake), and a leading `'` on any TEXT cell opening with `= + - @` or tab,
  since a note someone typed starting "=" is otherwise a formula in their
  doctor's spreadsheet — a NUMBER stays bare, negatives included. The range's
  own cycle data raises the same confirm the JSON path does
  (`rangeHasCycle`, the exported window rather than the whole journal), the file
  is deleted from the cache after the share, and a failure is reported INSIDE
  the sheet (`StoreError`), never with `toast()`. Free on every tier: no gate,
  no paywall, no ping. JS only.
- **The Autonomic Report is a one-page PDF made on the phone** (Reports tab →
  "Autonomic Report", "One pager for doctor visit"). `lib/report/model.ts`
  (pure + tested) decides what the page says over the last `REPORT_DAYS` (90),
  `lib/report/html.ts` draws it from the Claude Design comp ("Visit Summary
  PDF": Letter, Inconsolata at width 115 + Manrope, both embedded base64 in
  `lib/report/fonts.ts`), and `store/report.ts` prints it with **expo-print**
  and keeps it in the app's documents folder under `Autonomic Reports/`, one
  per day (the page's HTML beside it, which is what the preview card draws in a
  **react-native-webview**, since Android's WebView cannot draw a PDF). Rules
  from the comp's spec, each pinned: every module but header and footer is
  optional and an absent one is GONE; it is ONE page, and `fitToPage` applies
  the drop order from row counts before rendering (Also tracked items cycle →
  bowel → sleep, then the longest list down to its floor, ending in
  "+ n more"); it reports measurements and never grades (the brand red is
  identity only); unknown is an empty cell, never 0; the page runs no script.
  Figures go through the app's own logic (`isTrustedReading`,
  `sleepGradeParts`, `summarizeGut`). There is NO pacing line: an
  app-fitted budget means nothing to a clinician. The footer states how HRV
  (a 5 minute morning reading, not a Holter value) and the stand test were
  measured, one sentence per method on the page, and the reference line is
  `potsThresholdFor(age)` (40 bpm at 12-19). The serious symptoms
  (`SERIOUS` in `lib/report/serious.ts`: fainting, fall, chest pain, shortness
  of breath, near fainting, in that order, shared with the Symptom Report) are
  starred, listed first and get their own finding. A custom symptom named like
  one of them counts AS it (`reportSymptomType`), and `typesFor` hides a
  built-in whose label a custom type already uses, so neither the picker nor
  a report lists one thing twice. Fluids are a vitals row, a day with no water logged unknown. The
  header leads with `profile.name` when set (optional, Settings → Profile,
  used for nothing else). A hidden built-in type an entry still uses keeps
  its built-in name (`defOf`), since a fresh install hides the med catalog.
  The tap raises the `report` pill (`PILL_RANK`, after `health`), which opens
  the card when done. **Download is the system save dialog** (`saveFileAs` in
  `modules/app-env`: the Files export picker on iOS, ACTION_CREATE_DOCUMENT on
  Android, a binary without it falls back to the share sheet) and Share is the
  share sheet. A tap on the preview opens
  it in the system viewer (`openFile`: Quick Look on iOS, the default PDF app
  via ACTION_VIEW on a FileProvider URI on Android). A report of more than one page
  previews EVERY page, stacked with a gap (`withZoom`'s `gapPx`), at the full
  height of the stack: the sheet scrolls, never a window inside it. A tap on
  any page opens the viewer; the subtext says how many pages (`countPages`). Outcomes are reported
  inside the card. "Clear all data" deletes
  the folder (`deleteAllReports`). Native build (expo-print, webview, the
  module). Past reports lists the stored files.
  **The Stand Test Report is its twin** (tile "Stand Test Report",
  `lib/report/stand.ts` + `standHtml.ts`, both pure + tested, sharing
  `headerHtml` / `footerHtml` / `CSS` and `patientLine`; `startReport('stand')`,
  files `Stand Test Report <dk>.pdf` beside the other kind). Every stand test,
  not a window: a summary strip, then every test with a trace overlaid as its
  RISE above its own lying HR (10 s means of the sidecar's `sampledHr`, two
  minutes lying and ten standing, a gap where no sample fell, never a zero),
  then a table, newest first, that gives up its oldest rows to stay on one
  page. **Recency is the only thing shade says**: the latest is heavy ink, each
  older test a lighter grey (`shadeColor`), the two ends named at the right,
  at most `CHART_MAX` (12) curves. A hand-entered test is a table row and never
  a curve (`pots/manual.ts`'s rule). Rise is sustained where recorded (the Autonomic
  Report's column says "Sustained rise", peak where none was), and "Over +30" is time standing at the age's reference
  or more. A tap with no stand tests toasts instead of making an empty page.
  **The Medication and Activity Report is the one that runs to several
  pages** (tile "Meds and Activities", card and list title "Meds & Activities",
  file `Meds & Activities Report <dk>.pdf`, `lib/report/meds.ts` + `medsHtml.ts`,
  pure + tested, `startReport('meds')`). Timeline pages put RMSSD, SDNN and
  resting HR (7-day medians of the first baseline each morning, gaps bridged)
  over one date axis with a bar per medication (taken / day not logged / logged
  without it) and a mark per activity day; when the rows run out of room the
  next page REPEATS the charts so its rows still line up. The key is one
  horizontal band directly above the footer on every timeline page; the
  numbered "Changes in this period" table is said ONCE, straight after the
  last timeline row (it used to sit beside the key on every page, and a long
  list squeezed the rows to two a page: 21 pages). The detail tables follow,
  splitting with a "continued" label. A change has to be EARNED: started needs `OBSERVED_BEFORE`
  (14) logged days in the month before the first dose, stopped needs a run of
  doses and other medications still logged after it, a dose change needs the
  dose steady on both sides. Something already taken when the log began is
  "By <first day>", never a start date. Before and after figures are medians of
  14 days either side (blank under 3 readings) and name the other changes in
  that window; the "Correlations in data" rows are the engine's own findings for
  these items (the screen's cached build, else a read-only build that never
  touches the finding memory), never the demo, and both say in words that they
  are correlations, not causes.
  **The Symptom Report** (tile "Symptom Tracker Report", `lib/report/symptoms.ts`
  + `symptomsHtml.ts`, pure + tested, `startReport('symptoms')`, file
  `Symptom Report <dk>.pdf`): a box of the five SERIOUS symptoms in a fixed
  order (`SERIOUS`: fainting, fall, chest pain, shortness of breath, near
  fainting; shown even at 0, as "None logged"), one strip per symptom with a
  mark on each day it was logged, then a table. Serious first, the rest by
  days. Counts are DAYS out of days LOGGED; a day's severity is its WORST
  grade and an ungraded day is "Not rated", never Mild; "Last 30 vs prior 30"
  is blank unless both windows hold `WINDOW_MIN_LOGGED` logged days. A long
  list carries on to more pages, "continued".
  **Making any doctor PDF is Pro** (`usePaywall('reports-pdf')`, `pay` letter `D`);
  reports already made stay listed and open on every tier.
- **A finished reading is SAVED, not offered.** The HRV and POTS results cards
  (`features/hrv/Results.tsx`, `features/pots/common.tsx`) write the entry the
  moment they open — journal + waveform sidecar, plus the health store on the
  same terms a manually logged reading is published (`settings.healthEnabled`,
  never a watch reading, which came FROM there). There is no Save/Discard pair
  and no "also write to Apple Health" toggle: a measurement somebody sat still
  for five minutes to take is not a draft, and the question turned every reading
  into a second decision. The card is a receipt — it says what it did, its note
  field edits the saved entry in place, and its one button is Done. Undoing is a
  DELETE, which is a real thing the user can see and reverse-engineer, and it
  lives on the card's own trash button. The single exception is a reading with no
  usable data, which is never written: there is nothing to keep. **The other
  exception is a reading the app REFUSES, which is offered** — see the
  refused-reading bullet above. That is not the old Save/Discard pair returning:
  a reading that passes is still filed with no question asked, and the offer
  exists only where the app has declined to file one on the user's behalf.
- **A finished reading and the strap stand test's two cues PLAY A TONE**
  (`lib/tone.ts`, `assets/sounds/tone.mp3`, over `expo-audio`):
  `finishSession` (every HRV reading, baseline or training, any sensor), and
  in `StandTestSession` when it is time to stand and when the test runs out
  (not when it is ended by hand). It plays with the ringer on silent and
  ducks other audio, because the person is still with the phone face down and
  a muted "stand up now" times the test wrong. Foreground only: the
  `expo-audio` plugin is configured with `enableBackgroundPlayback: false`,
  `microphonePermission: false` and `recordAudioAndroid: false`, because its
  defaults add `UIBackgroundModes audio`, a microphone usage string, RECORD_AUDIO
  and a media-playback foreground service, none of which this app may claim.
  The module is required lazily inside a try, so a binary without it (an OTA
  reaching an older build) stays silent rather than crashing. Native build.
- **Every entry CARD carries edit, delete and close, in that order.**
  `SheetOptions.destructive` (`components/Sheet.tsx`) puts a red trash button in
  the header pill, furthest from the ✕ so the two taps that end the card are
  never neighbours. It always goes through `confirmDelete` (`features/forms.tsx`)
  → `<ConfirmDeleteSheet/>` (`components/ui.tsx`), a `fitContent` card asking one
  question, which then closes the WHOLE stack: the card beneath is a view of an
  entry that no longer exists. **Forms follow the same rule**: an edit form
  arms the pill's trash through `useDeleteButton` (`features/EntryForm.tsx`)
  and never carries a red Delete in its footer, which holds the save alone.
- **A live HRV reading outlives the card that shows it.** The capture engine is
  `src/features/hrv/sessionStore.ts` (timer, BLE/PPG collection, rolling SDNN,
  breathing clock, haptics, keep-awake) in the same module-store shape as
  `watchSyncStore`, because the card can now be MINIMIZED into a pill and the
  reading must not notice. `Session.tsx` is a view over it, `SessionHost.tsx`
  (root layout, inside SheetProvider) owns the floating pill AND the hand-off to
  the results / watch-sync sheet — a reading can finish while minimized, so the
  card cannot be the thing that opens Results. The session is torn down when the
  sheet stack empties again, not when the results sheet unmounts, or the session
  card beneath would blank out mid-exit. **The breathing pace is derived from the
  wall clock**, never animated from wherever a component mounted:
  `src/lib/breathClock.ts` (pure + tested) answers "where in the breath are we
  now" and both the card's rings and the pill's bars seed the same Reanimated
  pair from it, so a minimize/restore cannot jump the pattern — a paced reading
  whose pattern jumps is a ruined reading, not a cosmetic glitch. Minimizing closes the WHOLE sheet stack, not just the card: the
  picker that launched the reading is still mounted underneath (WatchPrep stays
  on purpose so its ✕ backs out there), and dismissing one card would leave the
  user looking at a setup sheet for a reading already running. **Camera
  readings cannot be minimized** (`canMinimize`): the finger stream is served by
  the camera view mounted in the setup card BENEATH, and closing the stack would
  unmount it. The pill ranks FIRST in `PILL_RANK`. Under the timer sit three live
  cards (`LiveStats.tsx`): heart rate and SDNN sparklines drawn through a light
  EMA, and the beat-to-beat RR trace drawn RAW because its wobble IS the
  measurement — that trace is the card's real answer to "is this working", which
  is why the signal-quality dot lives there. They are readouts, NOT buttons: the
  design they came from gave each a chevron and a full chart behind it, and there
  is no such screen. The Apple Watch source shows one honest line beside the
  Mindfulness mark instead of three dashes, because nothing streams off the wrist.
  The eye button is focus mode: rings, phase word and a dimmed timer on black,
  with NOTHING moving as it toggles (the header is a FIXED height, not two rows
  that happen to measure the same), and its own outlined Finish button inline
  rather than the sheet's footer, which paints the sheet's surface colour. The
  **status takes the title's slot**, as a tinted pill ("Connecting to strap…" in
  gold, "Signal noisy" in red): "Training" never changes and the reader chose it
  two cards ago, whereas a status line under the charts sat below the fold on a
  small phone — the one time it mattered was the one time it was not seen.
- **A strap that streams a pulse and no beats is refused BEFORE the reading, not
  after it.** The Heart Rate Measurement characteristic (0x2A37) carries RR
  intervals only when bit 4 of its flags byte is set, and plenty of devices
  advertising 0x180D never set it: a Fitbit Charge 6 sharing to gym equipment
  connects, pairs cleanly in the strap picker and sends `71 bpm` in a TWO-BYTE
  packet with nowhere for an interval to live. Every metric in `lib/hrv` is a
  statistic over the intervals, so such a device can produce nothing — yet it
  used to buy a full five-minute paced session that `Results` then declined to
  save, which is the right outcome at the worst possible moment and, on a
  clean-day protocol, a reading that cannot be retaken.
  `src/lib/ble/rrSupport.ts` (pure + tested) folds each sample into a
  three-valued verdict, fed from `connectStrap`'s own callback rather than from
  `collect` because pre-start nothing is collected and pre-start is exactly when
  the answer is worth having. **`'unknown'` is never reported as `'absent'`**:
  the bar is 20 pulse-carrying notifications (~20 s at 1 Hz) with no interval,
  and a sample with `hr: 0` — a strap connected but not yet on the chest — is
  not evidence and does not count, since accusing somebody's working strap of a
  fault is a worse failure than making them wait a few seconds longer. One RR
  interval latches `'present'` for good, so a slow starter is never convicted.
  On `'absent'` the header pill says so, the live tiles give way to
  `NoBeatsNote` — the `WatchNote` / `GarminNote` treatment, for the same reason
  those exist: a real heart rate beside a permanently blank SDNN and an empty
  trace reads as the app failing rather than as the device declining — and Start
  is DISABLED, the impossible option made unavailable rather than
  tappable-then-refused.
- **An optical Polar band (360, Verity Sense, OH1) sends beats over Polar's own
  PMD service, not 0x2A37.** `src/lib/ble/pmd.ts` (pure + tested) is the wire
  format; `connect(..., { beats: true })` in `ble/manager.ts` reads the PMD
  features, starts a PPI stream when offered (an H10 offers none and stays on
  the standard path), retries once at `PMD_MTU` on an MTU refusal, and feeds the
  intervals through the same `onSample`, dropping 0x2A37's RR while it runs.
  Only the HRV session asks for beats: PPI slows the band's own HR to 5 s and
  cancels its workout, so the POTS capture never starts it. PPI takes tens of
  seconds to deliver, so the session holds Start (`warming`, "Warming up
  sensor…") until the first beats rather than padding the reading, and gives up
  after `PPI_GIVE_UP_MS` (`ppiStalled`, its own `NoBeatsNote` copy). Blocker-bit
  intervals are kept for the artifact correction to judge. The scan is
  unfiltered and filtered in JS (0x180D, PMD, or a `Polar` name), since a band
  may not advertise 0x180D. Outcomes ride the fault route by model:
  `ble.ppi` (event, banded warm-up) and `ble.ppiFail`, listed in both
  dashboards' event tags. JS only, OTA-able.
- **A Garmin reading takes its KIND from the phone, not the watch.** The watch
  app records beats and always sends `type: 'hrv'`; whether it was a baseline
  or paced training is chosen on the phone. `beginCollection` arms an intent
  (`src/lib/garmin/intent.ts`, pure + tested) for a Garmin session, and the
  receiver files the arriving reading as `breathHrv` (with `style` / `period`)
  when its own `startedAt` is within `INTENT_WINDOW_MS` of the phone's start.
  One intent claims one reading; a re-delivery keeps the label it was first
  filed under. Before this every Garmin training reading landed as a baseline.
- **A Garmin reading that cannot get a signal is stopped, explained, and
  REPORTED; the watch never spins for ever.** The sensor rules live in
  `garmin/README.md` and `garmin/source/RrCollector.mc`. The short version:
  a feed that produces nothing is re-armed at 25 s and 50 s and given up on
  at 75 s with a TRY AGAIN and a sentence that depends on whether a pulse was
  ever seen. In place of the reading the watch sends a `type: 'diag'`
  message, which `lib/garmin/receiver.ts` files through `reportFault` as
  `garmin.noSignal` (`lib/garmin/diag.ts`, pure + tested: model + firmware +
  `nopulse`/`nobeats`/`thin` + feed state + reason + re-arms + duration band)
  and acks. An old phone build acks it as an unmappable payload and counts
  nothing, so the watch ships first without harm. **Every reading that
  ARRIVES is counted on the same route as `garmin.reading`** (`reportEvent`,
  never a failure: it is in the event-tag lists of both dashboards), with the
  watch's model first (`Venu 4 ok rearm0`, `late` when delivered after its
  day), so the phone dashboard's "Garmin watches" card and the prompt export
  can put each model's readings beside its failures with the server's own
  timestamps for when each last happened. **A throwaway activity
  session (the `Fit` permission + `ActivityRecording`) was tried as the way
  to force the optical sensor out of its low-power mode and must NOT come
  back**: on the Venu 4 it stopped beat-to-beat entirely and listed the app
  under the watch's Activities instead of Apps. Watch-app release; the phone
  side is JS and ships OTA.
- **The app's local notifications live in `src/lib/reminders.ts`, plus pacing
  alerts in `src/store/pacingAlerts.ts` (next bullet).**
  (1) The morning reminder: `settings.reminder` is the source of truth and the OS
  schedule is derived, reconciled by `syncReminder()` on launch (covers reinstall, an
  imported journal, or permission revoked in system settings). It schedules under one
  stable id, so re-scheduling replaces rather than stacks. iOS **throws** from
  `scheduleNotificationAsync` when unauthorized — always request permission first and
  only persist `enabled: true` once the schedule actually succeeded. It is armed as a
  WEEK OF ONE-SHOTS (`morningFireTimes` in `src/lib/notifications.ts`, pure + tested),
  not one repeating DAILY trigger, because a repeating trigger cannot skip a day and
  told somebody who had measured at 7:30 to take their morning reading at 8:00.
  `initMorningWatcher()` re-plans on journal change and foreground, dropping today's
  once `hasHrvReadingOn(today)`. The legacy `morning-reminder` id is still cancelled
  on every sync so the old repeating trigger dies on phones that carry it. (2) The crash
  warning (`settings.crashAlert`): `checkCrashRisk()` runs `detectDownturn` on today —
  on launch and, debounced, after journal changes via `initCrashWatcher()` — and fires
  an immediate notification reusing the Outlook downturn copy, at most once per day
  (`crashAlert.lastFired`). (3) Reading complete (`notifyHrvComplete`), for a reading
  that finished while backgrounded. It runs `computeHrv` first and says what the
  results card will (`readingDoneCopy`): the reading's own RMSSD and heart rate when
  it was filed, "needs a decision" with its artifact rate when salvageable, "could not
  be used" when refused. It never says "save it" (a reading is SAVED, not offered).
  (4) Low pressure (`checkPressureAlert`, `settings.pressureAlert`, undefined = on):
  only on a day that reads LOW and only on a link the Insights sweep FOUND
  (`pressureLink`), the Journal card's own rule, in its own words; once a day,
  7am-8pm, never beside a downturn, strain or crash alert. With the app open it
  stamps the day and posts nothing, because the card is already on screen. It runs
  after every pressure sample, and the pacing background wake-up now samples the
  barometer so it can arrive before the app is opened. **A grant turns on everything never chosen**:
  when `requestReminderPermission` produces a fresh grant it runs
  `applyNotificationDefaults()`, and `syncNotificationPermission()` (launch +
  foreground, last answer remembered as `notifPermissionSeen` in `autonomic.flags`)
  does the same for a grant made in system settings. Every undefined setting goes on
  (morning reminder at 08:00, crash warnings, every pacing kind); an explicit off is
  never overridden; a phone whose permission predates this is only recorded, not
  treated as a new yes. UI: Settings → `NotificationsRow` opens `NotificationsSheet`
  (`src/features/Reminders.tsx`), whose pacing rows show only while pacing is
  unlocked and read OFF whenever the OS permission is missing. The wizard no longer
  asks: the reminder card is gone from its last step, which now holds nothing but the
  sensor choice.
- **Pacing alerts are paced harder than the budget they describe, and they are the
  only thing the app does with the app closed.** `src/lib/budget/alerts.ts` (pure +
  tested) decides; `src/store/pacingAlerts.ts` gathers the inputs (the same
  `buildBudget` the strip runs, `brief`) and posts on its own HIGH Android channel;
  `src/lib/budget/alertMemory.ts` (flags MMKV, stamped BEFORE scheduling, reset by
  Clear all data) remembers what fired today. A master switch
  (`settings.pacingAlertsEnabled`, off silences all five without forgetting them) over
  five kinds in `settings.pacingAlerts`, undefined = on for both. Every budget alert
  says "pacing budget" in its body ("Over by 25m of your pacing budget"), because a
  notification arrives with no screen around it to say what the minutes are of. The
  kinds: **over**, **nearly spent** (85%), **heart rate** (a stretch above
  the user's own exertion line still running, 20 min, and the copy NAMES THE BPM,
  "Heart rate above 95 bpm for 28m", never "your line"), **the morning after** an
  over day (before noon) and **ahead of pace** (after 90 min of day and a quarter of
  the budget). One per check; one of each per day (heart rate: two, 3h apart); 45 min
  between any two; three a day; escalation only; nothing before the logged wake or
  after `DAY_END_MIN`; nothing on a day the crash warning fired; no budget number on a
  suppressed day (the heart-rate alert carries none, so it may still speak); a stretch
  inside a logged activity is not news; and no alert ever invites spending what is
  left. **Background is `src/store/pacingBackground.ts`.** `definePacingBackground()`
  runs from `index.js` at bundle load, because TaskManager only finds tasks defined in
  the global scope and a WorkManager job can start a headless runtime that never
  mounts the app. Each wake-up is `refreshDayLoad(requireEvidence)` →
  `checkPacingAlerts` → `syncWidgetsNow` → `flushSave`. Android: expo-background-task,
  every 15 min at best, and Health Connect reads nothing from the background without
  `READ_HEALTH_DATA_IN_BACKGROUND` (declared in app.json, asked by
  `requestBackgroundRead` from the tap that turns an alert on, never from a launch
  path). iOS: HealthKit background delivery (`healthkit.background-delivery`
  entitlement; observers on heart rate and steps, steps capped hourly by Apple),
  holding extra time through `modules/app-env`'s `beginBackgroundTask`; the same task
  is registered but iOS runs it mostly overnight. HealthKit reads EMPTY while the
  phone is locked, which the evidence guards turn into "write nothing", so on iOS an
  alert usually lands shortly after the next unlock. `syncPacingBackground()`
  registers only while Health is on and pacing is unlocked, and undoes it
  otherwise. **It is deliberately NOT gated on the alerts or on notification
  permission**: the same wake-up refreshes the pacing widgets and the wrist, and
  gating it that way gave a user who never granted notifications, or who simply
  switched the alerts off, a widget that only moved when the app was opened with
  nothing on screen to say why. A widget is not a notification.
  `checkPacingAlerts` asks every part of its own question (unlocked, enabled,
  granted) and is caught separately inside the wake-up, so the half the user
  switched off can never cost the widgets their refresh.
  `pacingBackgroundStatus()` reports the registration, HealthKit delivery and
  the live observers into the support dump, because every gate here fails
  silently and "my widget never changes" is otherwise unanswerable. The pacing sheet shows a "Turn
  on pacing alerts" card under the steps ask while permission is missing. Turning one
  on sends `not` letter `P`. None of this is OTA-able: it needs a native build.
- **The store review ask is earned, never scheduled.** `src/lib/review/` decides
  it: `eligibility.ts` is pure, and `index.ts` is the shell (memory in the
  plaintext `autonomic.flags` MMKV, `expo-store-review`). **Two doors**: door B
  is four days holding the user's OWN entries (imported Health rows don't count)
  plus `detectUpturn`, the mirror of `detectDownturn` in
  `src/lib/scoring/upturn.ts` — a day trending clearly above the user's own
  recent baseline, NOT a green day. Door A (`engagedDoorOpen`) is ENGAGEMENT:
  seven own-entry days, five trusted HRV readings, and Pro or a 14-day-old
  install; it exists because door B alone asked ~5% of installs, and for a
  chronic illness staying level is the value. Both doors take every suppression
  below. Door A's Bad-day floor is STRICT — today scored and at least
  `MIN_TODAY` — because the floor otherwise lives only inside `detectUpturn`
  and an unscored day is unknown, not safe. Never below a Bad-day floor, never
  during a downturn, never on the day the crash warning fired, and never in a
  session where the paywall came up (`notePaywallSeen()`). Our memory is stricter
  than the OS quota (once per app version, ~120 days apart) because iOS allows
  only 3 prompts a year and silently swallows the rest; the ask is therefore
  stamped BEFORE it's requested, since nothing tells us whether the sheet
  appeared. Each ask is counted on the anonymous `rvw` ping, as an ask and not a
  showing. `<ReviewPrompt/>` (root layout) owns the "calm moment" half: sheet
  stack empty, app foreground, 25s after launch, 4s after a journal change.
- **The review REQUEST CARD is the other way that ask can happen, and only one
  of the two ever fires.** `src/lib/review/card.ts` (pure + tested) +
  `cardMemory.ts` (flags MMKV) behind `features/ReviewRequestCard.tsx`, rendered
  in the Journal directly ABOVE Milestones, on today only. It is Austin's own
  note in the first person over two doors — the store's review composer
  (`?action=write-review` on iOS, the Play listing elsewhere) and an in-app
  NOTE card (`ReviewNoteCard`, `fitContent`: a multiline field, Send, and a
  "Want a reply? Email me instead" mailto to `SUPPORT_EMAIL`). The note goes as
  `POST /ping/rvt/{code}` with `{ text }` (`postReviewNote`;
  `sls/lambdas/ping/reviewNote.js`, line breaks kept, addresses replaced,
  `PK REVIEWNOTE`) and is read back ONLY through the authenticated `/master`
  API (`REVIEW_NOTES`), listed under the review lines in both dashboards. The
  ✕ and both buttons are the SAME answer: asked once, never again. `reviewCardAnswered()` silences `maybeAskForReview`, and an
  install the OS prompt already spent never meets the card, so one install is
  asked once by one of them. **That race only works if the OS prompt yields
  while the card is still WAITING to be allowed to go, and for 1.39-1.40 it did
  not** — `maybeAskForReview` stood down only for a card already ANSWERED or
  STANDING, neither of which can be true inside `WATCH_DAYS`, while the card
  bars itself PERMANENTLY on a spent OS ask. So the watch window was a
  seven-day head start handed to the OS prompt on every install, and the card
  shipped on a new version number, which is exactly what clears the prompt's
  own `asked-this-version` bar — the engaged population was handed to it on the
  one launch where the card was locked out, and the card was raised zero times
  in its first week alive. Two halves, both JS: `reviewCardReserves` makes
  `watching` a RESERVATION the prompt reads (it is the one refusal that is a
  not-yet rather than a no, and it is bounded — after `WATCH_DAYS` the card
  either opens or is disqualified, and every disqualifying reason releases it
  on the same pass), and `osAskSpent` FORGIVES an ask that landed between
  `watchingSince` and `watchingSince + WATCH_DAYS`, which is the bug's own
  signature and nothing else: an ask from before the watch began is a real
  spend (the card did not exist on that build), one from after the window
  closed is the honest race, and an install never watched has no window to have
  been robbed of. A forgiven ask still waits `WATCH_DAYS` from ITSELF, so
  nobody meets a sheet and this card in the same week. Both call sites build
  the input through one builder (`review/cardContext.ts`), because a
  reservation computed from a different journal than the raise is the same race
  with extra steps. The bar is a week of the user's OWN entries
  (`engagedDayCount`, the OS prompt's own `ENGAGED_DOOR_DAYS`) **and a clean
  capture record**, and the two are different kinds of claim: the first is read
  off the journal, the second CANNOT be — a refused or abandoned reading leaves
  nothing in it — so `noteReadingFailure()` counts forward from the three places
  a reading fails (`Results`'s refusal on any sensor, a session the app stopped
  or the user gave up on, a Garmin `diag` from the wrist; `'early'` is an
  abandon, not a failure), and the card will not open until the install has been
  WATCHED for `WATCH_DAYS`. A phone that updated into this yesterday has a clean
  record because nobody was looking, and "no failures" has to mean we were there
  to see. ONE failure retires it for good. It is never shown to an **iOS** user
  whose `lastHrvSource` is the camera or a Garmin (`weakSensorFor`): those are
  the two weak sensors, their readings are the ones the app refuses, and asking
  for five stars while the measurement keeps failing is the ask that earns one
  back; an UNSET source is unknown, never read as the camera. Every suppression
  the OS prompt carries applies (crash-alert day, downturn, strain, a session
  that met the paywall), plus the two offer cards — the Journal has one slot for
  something the app raised on its own initiative. The tile is the design's SOLID
  gold star on dark translucent gold (`STAR_GOLD`, a warmer amber than
  `CAUTION_GOLD`, and the ONE place in the app gold is not a grade); Milestones
  sits directly below with an outlined star in RED, so the two are told apart by
  colour and weight rather than by shape. `Icon` gained a `filled` option for
  it, opt-in per call site because an open path thickens into a blob.
  **Once RAISED it STANDS** (`standing` in the memory, `reviewCardLive`): every
  rule in `reviewCardDue` is about whether to START asking, so a card already on
  screen renders from its own memory alone and nothing below may take it
  down — not a downturn beginning, not an offer appearing, not a reading failing
  overnight. The annual card's rule, for the annual card's reason: a question
  withdrawn while the reader was still deciding reads as a bug. It is stamped
  and pinged BEFORE it renders, since nothing reports back that it was seen.
  **It is counted on its own `rvc` route** (`pingReviewCard`, per-letter capped
  like `mbp`): `S` shown, `R` review tapped, `N` note tapped, `X` dismissed, so
  `R/S`, `N/S` and `X/S` are the split and the gap is the people who did
  neither. Deliberately not the three offer routes (no revenue behind it, three
  ways to answer) and deliberately not `rvw`, which counts the OS prompt — the
  two asks are mutually exclusive per install, so `rvw + rvc S` is everyone
  asked and the split between them is which ask they met. **The lambda must be
  deployed before a build sending it ships**: an unknown ROUTE is refused
  outright (an unknown letter is merely dropped), so it would land as nothing at
  all. Drawn by both dashboards' event lists.
- **Capture is never metered; Pro is what the app makes of the readings.**
  The freemium line runs between *taking* a measurement and *analysing* it.
  Free forever, with no cap: journaling, manual readings, the daily score and
  Outlook, backups/export, the Apple Watch HR monitor, **live HRV capture
  as often as the user likes** (strap, camera or watch), and **both POTS
  captures, on the watch and on a strap**. Pro: Progress
  week/month/year (free clips at the 14-day Day view), full historical metric
  analysis, the whole Insights tab, **reading a POTS RESULT**, the AI report
  cards, **making a doctor PDF** (both reports on the Reports tab) and **reading an experiment result**. The watch used to lock its POTS Test and POTS Episode rows on
  `relay.pro` and the picker locked the in-app stand test; neither gates
  anything now (the flag is still mirrored). A stand test and an episode happen
  at a moment that cannot be rescheduled around a subscription, and a device
  that refuses to record one loses it for good — so the capture runs, syncs and
  saves on every tier, and the gate sits on the RESULT: `src/features/PotsLock.tsx`.
  It is a CARD, not a mask, and that is the one place it parts company with
  Progress and Insights. Those build the real document and blur it, because
  there the SHAPE of what is locked is itself information and the header that
  raised the gate has to stay live. A single reading has neither — the shape
  behind the blur is one number the user just measured, so a dimmed preview is a
  tease rather than an honest one — so the tap opens the lock card and nothing
  else, `fitContent`, which is to say it rises from the bottom of the device
  like every other one-answer card. `openPotsLockIfNeeded` in `features/forms.tsx`
  is the single choke point (journal row + watch/Garmin arrival); the live
  session's own results sheet renders the card in place of the summary, keeps
  its "Saved to your journal" line, and swaps the real summary in if the user
  upgrades from it rather than closing — it is the receipt for a capture they
  just sat through. Delete stays armed on a locked result and the pencil does
  not, since the edit form is the numbers, listed. Live
  HRV capture WAS capped at one a day on the free tier and no longer is (1.25):
  a user who has run out of the thing the app exists to do has no reason to
  open it again until tomorrow, and the cap taught them to stop measuring on
  exactly the days worth measuring twice. So `src/lib/gating.ts` now holds no
  limit at all — only `hrvCaptureUsedToday`, which survives because the
  clean-day protocol counts a reading with it. **Nothing in the paywall,
  Settings, the Free-vs-Pro sheet, `store-listing.md` or the landing page's
  pricing table may promise unlimited capture as a Pro benefit**; those five
  places state the same boundary and drift apart silently if one moves.
  Reactive only: `usePaywall()` is raised by tapping a locked thing, never on
  launch (`SubscriptionGate` is long gone).
- **The pacing budget is Pro, and has NO free window of its own.** It is on
  during the 14-day install trial and locks with everything else when that
  lapses. **`isPacingUnlocked()` (`src/store/pacingAccess.ts`) is the single
  question** — `getTier() !== 'free'` — asked at tap time by `isBudgetLocked`
  (`features/budget/open.tsx`), by `liveWidgetOpts` (so the Journal and the home
  screen can never disagree), by the pacing alerts and background wake-up, and
  as `usePacingUnlocked()` by the strip; nothing else may compose it from the
  tier itself. It used to carry a separate seven-day window for free installs
  (`pacingTrial.ts`, removed after 1.29): for a new install that meant pacing
  outlived the rest of the trial by a week and then vanished on its own — two
  losses, the second reading as a fault. Its old `pacingTrialStartedAt` flag
  may still sit in the flags MMKV and is read by nothing. **Nothing in the
  paywall, the store listing or the landing site may promise a free week of
  pacing.**
- **The app raises exactly THREE offers on its own initiative, and each owns its
  own rules.** `src/lib/upsell/` holds only `annual.ts` + `annualMemory.ts`,
  `founder.ts` + `founderMemory.ts`, `holiday.ts` + `holidayMemory.ts` and the
  one thing they SHARE, `pacing.ts` + `pacingMemory.ts` (each a pure module plus
  its flags-MMKV shell). **The offers share ONE cool-down clock**: an offer may only be
  RAISED when nothing else has been raised in the last 7 days, whichever opens
  first stamps it, and a blocked offer is DEFERRED, never spent. That gate is on
  STARTING only — a window already claimed (the annual card's live 24 hours, the
  founder card's claimed day) renders from its own memory, or the clock it set
  would retire it a frame after it appeared. It exists because the two were not
  in fact independent: the annual card's 24h unlock reports `'trial'`, which is
  exactly the state the founder card waits for, so opening the half-price year
  made "join us early" due underneath it. A phone that raised an offer before
  this shipped has its clock backfilled once from the two offer memories.
  **`holiday.ts` is the one offer whose trigger is a DATE, and the one that
  TAKES PRECEDENCE.** Black Friday through 11:59pm Cyber Monday US Eastern
  (`HOLIDAY_START_MS` / `HOLIDAY_END_MS`, written with an explicit offset so the
  window is one global four days rather than one per timezone; `
  HOLIDAY_OFFER_ENABLED` is the switch and next November is those three
  constants). Free AND trial — the other two split the tiers between them, and a
  seasonal sale is not an argument about where somebody is in their trial. It
  sells `saleSku()`, the same permanently discounted year the other two
  sell, so the promotion is the OCCASION and not a fourth price. The card is the
  design's: the wordmark stacked against the price, a WEEKEND pill, a live
  DAYS/HRS/MIN/SEC countdown (`holidayCountdown`, pure + tested; the hero price
  SHRINKS to fit, because the design budgeted 46px for "$36" and the store
  returns "$35.99" or something longer again). **Its window cannot be deferred,
  which is why it treats the shared clock asymmetrically**: it STAMPS the clock
  when raised (so neither other card may open during the sale or for a week
  after) and never ASKS it, since four days is shorter than the cool-down and an
  install that met either other card last week would otherwise miss the sale
  entirely. **And it reaches a card already STANDING**, which the clock cannot:
  `holidayOwnsSlot` is read by `AnnualOffer`, `FounderOffer` and
  `ReviewRequestCard`, and it answers from the WINDOW rather than from whether
  this card has been raised — the raise happens in an effect, so a liveness read
  that waited for it would let the annual card paint one frame beside it on the
  launch that opens the sale. Nothing is answered or spent by standing down: a
  standing annual card is exactly where it was on the Tuesday. Once raised it
  STANDS for the rest of the window (the bad-day gates are gates on STARTING, so
  a downturn beginning on the Saturday cannot withdraw a card the reader was
  still deciding on) and the ✕ ends it for good. Ping letter `H` on
  `osh`/`odm`/`oac`/`ofl` and as a `-W` door on `sub`, purchase origin
  `'holiday'`; **the lambda must be deployed before a build carrying it ships**,
  or the letter is dropped and the offer reports nothing.
  There is deliberately no generic surface engine: `eligibility.ts` /
  `index.ts` (`nextUpsell`, a rotating six-surface rota with a shared pacing
  clock, retirement counters and a `lastUpsellSurface` diagnostics row) was built
  and never wired to anything — four of its six surfaces were permanent TODOs,
  its two live triggers fired on engaged-day COUNTS regardless of whether the
  user had taken enough readings for the app to have anything to show them, and
  its only remaining callers were bookkeeping for itself. It is gone; do not
  reintroduce a generic rota. A new proactive offer is a new module beside those
  three, with its own trigger stated in terms of the user's own data — or, as
  `holiday.ts` is, in terms of a date, which buys it precedence and costs it the
  right to be deferred.
  **Reactive paywalls are not
  upsells**: a user who taps a locked thing gets `usePaywall()` instantly and is
  never gated, delayed or counted. Greyed-out UI is neither, and never counted.
- **"Has this metric moved?" is answered in exactly one place: `src/lib/trends/`.**
  `metrics.ts` is a REGISTRY (the way `registry.ts` is for entry types): each
  metric declares its extractor, direction, aggregate, thresholds and copy, and
  `series.ts` / `compare.ts` are generic machinery over that table. Adding a
  metric is a row there, never a comparison at a call site. The statistics are
  the product: **medians, not means** (one 130 bpm artifact is normal here and
  drags a mean into a false claim), `minPoints` enforced in **each** window
  independently, `minDelta` set at "worth telling someone about", and
  `'unknown'` a first-class result that is never reported as `'flat'`. **A
  dispersion metric's headline carries NO number** — the one exception in the
  registry, enforced by the coverage test. `sleepConsistency` is a stdev, so its
  delta is a change in night-to-night scatter, a second-order quantity nobody
  can picture; "steadier by 89 min" and "swings 1h 29m less" both shipped and
  both read as nonsense, because there is no question "89 minutes" answers. It
  says "much more consistent" instead, with the magnitude word banded so a
  just-past-threshold change doesn't get the superlative, and a `tail` of "than
  last month" because a comparative needs it. The `fmt` readout column stays
  numeric — there the ± spread IS interpretable. Durations elsewhere in copy go
  through `hm()` ("1h 29m"), never bare minutes or decimal hours. HRV
  extraction goes through `isTrustedReading`, sleep duration is banded (`[7,9]`
  — 11h is not better than 8h), bedtime consistency is a stdev of minutes past
  noon so midnight doesn't wrap. **`findTrend` returns improvements ONLY** and
  returns null during a downturn even when something improved — telling someone
  with a chronic illness their HRV fell is a crash trigger, and decline is
  `detectDownturn`'s job. The lower-level `compareWindows` / `trendDirection`
  are neutral, which is what the widget arrows use. Consumers: `<TrendCard/>`
  in the Journal (**every tier** — free and Pro see the same headline; only the
  tap destination differs, landing a free user on their own masked Month) and
  `src/lib/widgets.ts` (which lost its local today-vs-week-mean helper, so
  arrows no longer flip on 1% noise; SDNN has no registry entry and so carries
  no arrow). `downturn.ts` / `upturn.ts` consume `metricSeries` for scored-day
  extraction but keep their own thresholds — both are safety-adjacent (a crash
  notification and the review ask), and their tests pass unchanged.
  `TREND_PRIORITY` is the curated 6 the Journal card walks; `INSIGHT_OUTCOMES` is
  every row (what `src/lib/insights/` may correlate), `WATCH_PRIORITY` the subset
  Trend Watch may display, `OUTCOME_FAMILY` which rows say the same thing. A
  metric that should never be shown a trend for (MxDMn, AMo50, stress index) is
  kept out simply by never being a row.
- **A congratulation that arrives daily isn't one, so the Trend card is PACED.**
  On an improving journal `findTrend` has an answer every single day, and the
  card shipped restating it with a slightly worse number each morning ("steadier
  by 130 min", then 125, then 120), which reads as noise. `src/lib/trends/pacing.ts`
  (pure + tested) + `memory.ts` (the ONE stateful file in `trends/`, flags MMKV,
  never exported from `index.ts` so the engine stays pure) make a finding
  **claimed** rather than recomputed: the headline is **pinned** to the journal
  day it was computed for and cannot drift under the reader, the card then goes
  quiet for **7 days**, and the SUBJECT is retired for **30 days**. Retirement is
  by `OUTCOME_FAMILY`, not by metric — muting `sleepConsistency` alone would just
  hand the slot to `sleepDuration` and say the same thing in different units — and
  it is enforced by `findTrend`'s `exclude` argument, so the next thing the card
  says is about something else or it says nothing. The headline ends in an
  exclamation mark: this is the only place the app congratulates anyone, and the
  pacing is what keeps that earned. **Bump `TREND_COPY_VERSION` whenever a
  headline's wording changes** — a claim pins the finished SENTENCE, so a copy
  fix cannot otherwise reach phones already holding one, and an OTA update would
  leave the old wording on the Journal for a day and its subject retired for a
  month. A bump discards the stored memory wholesale.
- **The downturn card and the Trend card are the same object.** `WarningCard`
  (`src/features/DaySummary.tsx`, once `DownturnWarning`) was tinted in the severity colour with a
  title over a "Down 8 points over the last 3 days" readout — the loudest thing
  on a screen someone opens while already feeling bad, and a different kind of
  notice from the good news directly below it. Both are now a neutral surface
  card: sunk tile, ONE sentence, chevron. Severity rides the emoji (⚠️ watch,
  🛑 alert) and the sentence carries its own numbers — `Downturn.headline`
  ("Autonomic score trending down 8 points over the last 3 days"), which is a
  separate field from `title` because `title` still feeds the crash notification
  in `src/lib/reminders.ts`. The explain SHEET keeps the colour; that is where
  the user went looking for it.
- **TWO detectors feed that one card, and the second one fires before the score
  does.** `detectDownturn` asks whether the daily score is sliding, which catches
  a crash only once it has reached the number. `src/lib/scoring/strain.ts` (pure
  + tested) asks the earlier question: heart-rate recovery after a workout
  (`hr60` against the session peak), legs-up low HR, resting HR, overnight low
  HR, standing HR rise, symptom load — each a MEDIAN over the last 7 days against
  that user's own previous 42, never a textbook range, because this population
  runs "abnormal" numbers every day of the week and only the move away from their
  own normal means anything. The design problem is restraint, not sensitivity: a
  card that fires on one wobbling marker is one the user learns to ignore, so it
  takes **two distinct signals and a combined weight of 3** (weight 2 is reserved
  for a move that could lead on its own, and even that needs a second signal),
  every window enforces its own coverage bar, at least one signal must be a
  MEASUREMENT (heavy activity is context and never carries the card), and it is
  suppressed on an Excellent day so it can never argue with the Outlook directly
  above it. The downturn wins when both would fire — one warning card, ever.
  It is deliberately quieter: it does NOT fire the crash notification (a push is
  the loudest thing the app does and this is a caution), but it DOES suppress the
  annual/founder offers and the review ask, since nothing is sold to somebody the
  Journal just told to rest. Its sheet shares `WarnTile` / `InvestigateButton` /
  `RestNote` with the downturn's and lists each marker beside its own baseline;
  `buildStrainPrompt` asks the AI for the case AGAINST the flag as well as for
  it, because the question here is "early warning or noise".
- **Progress's fifth range is a window the user picks, and it REPLACES the four
  tabs rather than joining them.** The three dots ride on the tabs' own capsule
  (`trailing` on `Segmented`, so the header band's height never moves) and open
  `CustomRangeSheet` (`src/features/ProgressRange.tsx`): two dates, three presets,
  and a "Compare by" row reusing the same four words. A custom window travels
  ALONGSIDE `mode` rather than replacing it — `mode` stays the grouping in both
  states, so bucket labels, `bucketWhen`'s phrasing and the rolling-average window
  all keep reading the one value they always did, and only `acBuckets` sees the
  window. Buckets are **clamped to the window at both ends**: a month bucket for a
  range starting on the 12th starts on the 12th, or the average would cover days
  the user did not ask for. Applying goes through the same veil as a tab change
  (one `rangeKey` identifies a range for the build cache, the commit's no-op check
  and the body's remount key), but does NOT wait on the pill's spring — the control
  cross-fades to the chip instead of the pill travelling, and gating on a spring
  that will never run held the veil up for the full backstop. The chip is
  tappable (reopens the sheet with the current values, so changing just the
  grouping is one tap) and its ✕ is a separate target back to Day. A grouping too
  fine for its window is REFUSED in the sheet (`MAX_CUSTOM_BUCKETS`), never
  silently coarsened. Free tier meets it the way it meets Week/Month/Year: the
  document builds for real and `<LockedOverlay/>` masks it.
- **"What is linked to what?" is `src/lib/insights/`, and every guard in it is
  load-bearing.** One entry point, `buildInsights(state, dk)`, returns the whole
  Insights view: the headline change, ranked correlations, heuristic observations,
  trend watch and a data-confidence score. Outcomes are rows in
  `trends/metrics.ts` (never a second registry); **factors are generated** from
  whatever this user logs, custom types included (`factors.ts`), and everything
  reads one `buildDayMatrix` pass. **The analysis window ends at the last COMPLETE
  day** (`analysisDk = dk - 1`): today is a day in progress, and `matrix.ts` writes
  its not-yet-logged categories as a real 0, so a half-logged today entered every
  window as a genuine "drank nothing, took nothing" day and then flipped as the user
  logged. That is noise in a 180-day sweep but 1/30 of Trend Watch and 1/14 of
  `changeSinceStart` — one symptom logged at 3pm deleted a whole Trend Watch row.
  Measured: 39 of 150 in-day rebuilds changed the report with today in, 0 of 150 with
  it out. `detectDownturn` is the ONE thing still anchored to `dk`, because
  "are you heading into a crash" is a question about now. The rules, all of which
  exist because the alternative is confidently telling someone something false about
  their body:
  **rank statistics only** (Spearman / Mann–Whitney, tie-corrected — a 130 bpm
  artifact must not invent a relationship); **one Benjamini–Hochberg family per
  sweep at `FDR_Q = 0.05`**, measured against 30 noise journals, and the clinical
  filters (`MIN_EFFECT`, "both medians inside a target band is not a finding") run
  **after** the correction, never before, because shrinking the family raises
  every BH threshold; **factors have active windows** (`presence`), so the months
  before someone started logging supplements are unknown rather than
  supplement-free; **onset analysis needs `onsetNoun`**, since starting magnesium
  is a decision with a date and the first night you slept 7h is not; **dispersion
  metrics can't be correlation outcomes** (one night's bedtime is a bedtime, not a
  consistency); **copy is associational, never causal**; **a row's readout is the gap
  between the two groups' medians in the metric's own unit** (`deltaText`, "+12 ms"),
  never the coefficient — a signed decimal with no unit reads as a percentage, and a
  rho is a statement about ordering nobody can act on, so `rText` now survives only in
  the AI prompt; **a family's reported metric is a REGISTRY fact, not a data fact**
  (`FAMILY_RANK` in `trends/metrics.ts`) — RMSSD, SDNN and pNN50 are near-collinear,
  so the old "keep the strongest survivor" collapse let noise pick the label and
  "quercetin days show higher RMSSD" silently became "...higher pNN50" in 10 of 160
  perturbations of an effect that never once appeared or disappeared; the group still
  takes its POSITION from its strongest member, but its representative is
  `familyRank`, so the sentence cannot drift under the reader; and **an empty report is
  a correct answer**. **A finding can be OPENED**, and when it is, the sheet draws
  the columns the claim was computed from and never a second extraction of them:
  `detail.ts` (pure + tested) keeps the outcome and factor columns per finding,
  the report carries them as `detail[findingId]`, and
  `features/insights/FindingSheet.tsx` renders the Biggest change card's own tile +
  confidence shape over a `LineChart` whose new `marks` prop shades the days the
  factor was present (`divider` marks an onset's before/after split). Unknown days
  are never shaded — that is the same "months before you started logging are not
  supplement-free days" rule, in pixels — a continuous factor is split at its own
  median, and a lag is reported but never applied to the shading. A correlation row
  and the Biggest change card open the SAME sheet, which is why the change is not
  also listed as a correlation row. **Every row on the Insights screen opens a
  sheet, and nothing there navigates.** Trend watch used to hand off to Progress —
  switching tab, forcing the range to Month and scrolling to a card — which
  answered a different question in a different view and was the one path that
  could leave Progress mid-rebuild. Its rows now open `WatchSheet`
  (`features/insights/FindingSheet.tsx`), the same `FindingCard` + evidence chart
  a correlation opens: the two window medians as tiles, a divider where last
  month begins, and a dashed least-squares `trendLine` (a new `LineChart` prop)
  because the claim IS a direction of travel across 60 noisy days. It carries
  **no confidence strip** — a windowed median against the window before it is not
  a hypothesis test — and states its coverage instead ("24 logged days vs 19 the
  month before"), so `FindingCard`'s `pips`/`confidence` are optional and paired
  with a `note`. A dispersion metric gets no Change tile, the same rule its row's
  readout follows. `watch.ts` is the ONE place the app volunteers bad news —
  Insights is a view the user deliberately opened — but it stays silent during a
  downturn, and `findTrend`'s improvements-only rule is untouched. Results are
  cached in `cache.ts` keyed `todayKey()|meta.lastUpdated|demo`; the screen's
  render path only ever calls `getCachedInsights`, and builds run in
  `runAfterInteractions` (`src/lib/defer.ts`) behind a skeleton. That helper replaced
  React Native's `InteractionManager`, which RN 0.88 removed: it is `requestIdleCallback`
  with a timeout, and each task is INDEPENDENT. The old shared queue was not — a task
  that threw stopped it for every screen, so one Insights failure once left Progress
  sitting on its skeletons at every range with no visible connection to Insights at all.
  **A deferred task still must not throw**: it would now be an uncaught fatal instead. The build
  and the shape write in `app/(tabs)/insights.tsx` are therefore wrapped and reported
  through `logError` ("finding nothing" is a state this view already renders). The
  app's own error log is how that was diagnosed — `errorLog` in the plaintext
  `autonomic.flags` MMKV, readable straight out of a simulator's container. The demo
  month's correlations all read ~1.00 for a structural reason documented in `demo.ts`,
  not a bug.
  Five later additions, each with its own guard: **water is a factor, never an
  outcome** (`waterIntake` is a fourth `CORRELATION_OUTCOMES` exclusion — drinking is
  a behavior, so "drug X → +0.5 L water" was backwards; water keeps its Trend Watch
  row). **Findings have hysteresis** (`stability.ts` pure + `findingMemory.ts` flags
  MMKV, wired in `cache.ts` so the engine stays pure): strict to ENTER (BH at
  `FDR_Q`), and once shown a finding is retained while raw `p ≤ RETAIN_P` and the
  clinical bars hold, with pips computed from its current q so confidence honestly
  sags — this is what stops a strong claim vanishing overnight because the BH family
  re-formed. The memory resets on import/Clear-all (a retained claim is about THIS
  journal) and demo builds never touch it. **One row per driver**: `Correlation`
  carries `driverKey`, `groupCorrelations` folds the list, and the sheet stacks every
  member's card + evidence chart. The row carries NO "+N" pill any more: it took the
  width the pair needed ("Magnesiu… → RM…"). A next-day finding says so on the row
  instead ("pNN50 next day", the lag in grey), since the lag is half the claim. The
  card shows `VISIBLE_CORRELATIONS` (3) drivers. **An early
  tier** (`findEarlySignals`, run ONLY when the strict list is empty, on a matrix
  rebuilt at `EARLY_MIN_FACTOR_DAYS`): relaxed coverage, much higher evidence bar
  (`|r| ≥ 0.5`, raw p, BH at `EARLY_FDR_Q`), pinned to one pip, under an "Early signals" card that sits ABOVE the countdown
  screen and carries the qualifier in its own title (the rows wear no badge — inside
  that card it is said twice, and the pill cost the pair labels the width they need
  to be readable) —
  measured against 14-day noise journals like `FDR_Q`, bound pinned in the tests.
  Beside it, `factorProgress` feeds the empty screen's "Almost testable" rows
  ("Magnesium · 5 of 8 days"). **A "No detected impact" card** (`findNoImpact`,
  meds/supplements only, ≥21 days on / ≥14 off / ≥5 outcomes genuinely tested, zero
  findings of any tier for the driverKey) sits between Worth a look and Trend Watch —
  it is a skeleton card, so its key runs through the whole `shape.ts` list. And the
  tab bar shows a violet **unseen-findings dot** (`insights/seen.ts` ids +
  `store/insightsBadge.ts` external store, refreshed by a wrapped deferred build from
  the root layout, stamped seen on screen focus; fresh installs stamp silently, the
  `whatsNewSeen` rule).
- **Three rules keep the sweep's OUTPUT worth reading, all measured against a real
  81-day journal that the engine answered with two claims, both about LF peak
  frequency.** (1) **A start/stop is not an on/off comparison.** `isRegimeChange` /
  `regimeFactorIds` in `correlate.ts` (pure + tested): a binary factor whose
  MINORITY group sits mostly in one block — the shortest stretch of known days holding
  `MAX_MINORITY_RUN_SHARE` (0.75) of it is at least `REGIME_MIN_DENSITY` (0.85)
  minority — is a before/after wearing a correlation's clothes, and is excluded from
  `findCorrelations`, `findEarlySignals` AND `findNoImpact` — never tested means
  never a null result either. It goes to `change.ts` instead, whose split point is
  fixed by the data and whose windows are equal either side. This is not a corner
  case: it is how people take supplements. On that journal quercetin was 64 days on
  and 14 off with 13 of the off-days one block at the start, and quercetin → RMSSD
  read r = +0.75 in June, +0.39 in July and −0.03 in August as the on-group swallowed
  a declining summer while the off-group stayed frozen — same supplement, opposite
  answer, pure calendar. The demo month models magnesium the same way, so `demo.ts`'s
  finding is now correctly the onset card rather than a correlation row. (2)
  **`lfPeak` is never the subject of a claim** (a fifth `CORRELATION_OUTCOMES`
  exclusion). It is a LOCATION not a magnitude, its healthy direction is not
  monotone, its row reads "+0.03 Hz", and a spectral argmax hops a bin on one
  corrected beat — so it is the HRV family member most likely to separate two groups
  by chance, and `FAMILY_RANK` cannot save the sentence because the collapse only
  chooses among SURVIVORS. It keeps its score component, its Trend Watch row and its
  Progress chart. `totalPower` deliberately stays. (3) **A finding needs a delta the
  row can print** (`hasVisibleDelta`): a rank test answers "does one group order
  above the other", which is not the question the readout asks, and "Quercetin days
  show lower daily score" over a readout of "0" is the app contradicting itself
  inside one row. Checked through `def.fmt`, so the bar is the precision the user
  actually sees.
- **A real 118-day journal answered with 24 correlations, and most were the
  calendar.** RMSSD fell 19% in its last month, and every supplement whose days
  leaned toward that month read as "X days show lower next-day RMSSD": 8 of the top
  rows were one switchover (magnesium stopped, vitamin C and Zyrtec started the same
  week). Four guards now stand between a period and a claim, all pure + tested.
  (1) **The regime rule tolerates a skipped day** (`REGIME_MIN_DENSITY` above). It
  used to ask for one UNBROKEN run, and vitamin C taken on 47 of 48 days split into
  runs of 24 and 23 (share 0.51) and was tested as an on/off. Every-other-day still
  has density ~0.5 however long it runs, so genuine alternation is still tested.
  (2) **A finding must survive its own month** (`detrended` / `holdsWithinPeriod` in
  `correlate.ts`): after BH and the clinical bars, the same test is re-run on each
  day's departure from the median of the 29 days around it (symmetric, shrinking at
  the ends — a one-sided window at the recent edge re-creates the very bias), and
  must still point the same way at raw p ≤ `DETREND_MAX_P`. This catches what the
  regime rule cannot: a factor taken in scattered clusters that happen to sit in one
  stretch (MCT oil), or taken daily with its OFF days bunched early (CoQ10). A
  finding the user has already been SHOWN gets `RETAIN_P` here, whether or not it
  also passed strictly this build — keying it on "passed strictly" dropped a
  remembered finding on exactly the build its evidence got stronger. **It skips a
  journal shorter than `DETREND_MIN_SPAN`** and keeps a finding it cannot test:
  measured with a planted +8 ms effect, the first version found it on 0 of 20
  twenty-day journals (12 of 20 without the check), because there is no month
  around each day to compare against. From 30 days on the two agree. Drivers it
  removes come back from `sweepCorrelations` as `confounded` and are kept OFF the
  No detected impact card: the data cannot separate them from their period, which
  is not the same as a null result. It runs on the `'unconfirmed'` tier too, never
  the `'early'` one. (3) **Stops are changes** (`regimenEvents` / `stopCandidates`
  in `change.ts`): "RMSSD is down since you stopped magnesium citrate", in the same
  BH family as onsets and shifts. A stop has to EARN the word — a regimen before it
  (`REGIME_MIN_DENSITY` over `STOP_REGIMEN_DAYS`, the regime rule's own bar, so the
  two modules agree what a regimen is), a sustained absence after, and OTHER meds
  still logged on `STOP_MIN_LOGGING` of the days after, or "stopped everything" is
  really "stopped logging" (a span never closes, so the active-window rule cannot
  see it). Things started (or stopped) within `CO_START_DAYS` of each other are named
  together in the headline. (4) **A change says what ELSE changed in the stretch it
  compares** (`BiggestChange.context`, rendered as a second note in the change
  sheet, now titled "Change details"): "You also started X and stopped Y in this
  stretch, so the change cannot be pinned on any one of them", and for a monthly
  shift "In these two months you started…". A medication anywhere in it adds "Talk
  to your doctor before changing a medication" — nothing here may read as a reason
  to start, stop or restart one. The card body itself is NOT rendered anywhere but
  the AI prompt; anything the user must read goes in `context`. A med type the user
  CREATED keeps its own spelling in these sentences ("Vitamin C", "MCT Oil"); a
  built-in lowercases mid-sentence. Also from the same review: a month-on-month
  SHIFT at the top drops its own Trend Watch row (it was the same two windows said
  twice), and the confidence word and bar never wear red — a bad finding's are grey,
  since they grade the evidence, not the news. **The noise suite asserts a RATE**:
  at most 1 of 30 noise journals may report anything, which is what `FDR_Q` was
  measured at. It used to be 12 seeds that each had to report nothing, passing on an
  accident: `bmCount` read a day with no movement as 0, so a journal that never logs
  movements carried a constant column whose p = 1 tests padded the BH family and made
  it stricter than `FDR_Q` says. Reading those days as unknown is correct; the
  padding went and seed 12 became the 1 in 30.
- **"Since you started X" has to be EARNED twice, and a slide that was already
  under way belongs to nobody.** A real 133-day journal headlined "RMSSD is down
  since you started MCT Oil" about a supplement taken on 15 of the 49 days it was
  credited with, for a fall that began seven weeks before the first dose. Three
  rules in `change.ts`, pure + tested (`changeRules.test.ts`). (1) **Started
  means kept up**: `ONSET_MIN_DENSITY` (0.6) of the known days after the first
  dose, or it was tried, not started. (2) **The before has to be level**
  (`alreadyMoving`, applied to onsets AND stops): the same movement worth
  `PRETREND_SHARE` of the claimed change, across the before window's two halves
  or from the window before it, means the event did not start it; unknown is
  never read as movement. (3) **The slow slide has a home**: shifts are tested
  at two windows, a month (`shift:`) and `LONG_SHIFT_DAYS` (`shift2:`, "over the
  last two months"), because a metric losing a little every month never moves
  enough inside one pair of months and was left to be explained by whatever
  started nearby. Only `shift:` drops its Trend Watch row (same two windows);
  a shift now carries `onsetIndex` (where its recent window begins) so the sheet
  draws the split. And an onset or stop with `CROWDED_EVENTS` (3) other starts
  or stops inside its stretch keeps its date and numbers and loses the name
  ("RMSSD has been lower since August 23rd").
- **"Best vs hardest weeks" is a DESCRIPTION, not a test** (`insights/weeks.ts`,
  pure + tested; `WeeksCard` in `features/insights/Sections.tsx`, under Biggest
  change). Seven-day blocks counted back from the last complete day, ranked by
  median score (`MIN_WEEK_DAYS` scored days to be ranked), three a side from
  nine ranked weeks and two from six, nothing when the sets are under `MIN_GAP`
  points apart. Rows are registry metrics held to their own `minDelta`, habits
  as days a week, and what was taken through one set and rarely in the other;
  a week from before a category was logged is unknown, never "not taken". The
  strip draws every week so the reader sees WHEN the chosen ones were, which is
  the card's whole honesty: good weeks sit together, so everything that changed
  between the two stretches shows up at once and the copy must never say why.
  Its rows are one sunk table, not bubbles (bubbles open things). Skeleton
  height rides `shape.weeks` / `weeksHeight`, optional so an older stored shape
  still parses.
- **An EXPERIMENT is a name the user checks off on the days it happens, and
  the engine finds the rest** (`src/lib/experiments/`, pure + tested;
  `store/experiments.ts`; `features/experiments/`). `state.experiments` is top
  level (a NAME, never a catalog type) and the checks live on the day as
  `days[dk].experiments: { [id]: true }`, written through `mutate` /
  `ensureDay`; both have cleaners in `migrate.ts` (a check for a deleted
  experiment is dropped there too), and the checks are kept OUT of the
  Insights sweep (a test pins `buildFactors` blind to them). **A day without a
  check is a without-day ONLY when it is engaged** (`isEngagedDay`, the
  `isTrackedDay` rule); anything else is "not logged", never "it didn't
  happen", and a check alone does not make a day engaged. **The DELAY is found,
  not asked**: four fixed outcomes (first trusted baseline RMSSD via
  `firstBaselineRmssd`, sleep via `sleepGradeParts`, `dayScore`, symptom count,
  0 only on an engaged day) at lags 0-3, all 16 tests in ONE BH family, rank
  statistics, medians, `hasVisibleDelta`, and the detrended re-test on a run of
  `DETREND_MIN_SPAN` days. At lag k an outcome day t is EXPOSED when t-k was
  checked and WITHOUT only when every day t-k..t is a known without-day, so
  yesterday's check never sits in today's without group. **Looks are FIXED
  checkpoints** (6th/10th/15th/20th exposure + `MAX_LAG`, and day 60), at most
  `MAX_LOOKS`, each at `LOOK_Q` = 0.10/5, replayed from the journal so a
  relaunch adds no look. MEASURED: 6 of 300 noise journals concluded positive
  or negative, and an 8 ms next-day RMSSD drop on a 6 ms spread was found 66 in
  100; a 15-day cap at 0.01 found it 30 in 100, and 0.05 put noise past 1 in
  30. Move those together and re-measure. **The verdict is a WEIGHTED BALANCE**
  (RMSSD 3, symptoms 2, day score 1, sleep 1: the score already contains HRV
  and sleep): weight × signed effect × evidence strength, a survivor required,
  `LEAN_SHARE` (2/3) of the absolute total to call a side, a split is "No clear
  impact" (mixed), and a null is called only at a FINAL look. Once concluded
  the result is FROZEN on the experiment, chart columns included, and
  collection stops; "Keep testing" starts a fresh run and keeps the old one in
  `runs`. **Copy never touches the name**: it is a title and nothing else, and
  every sentence is a template from `lib/experiments/copy.ts` built only from
  outcomes, delay and counts (a test walks every combination); the context note
  names another item by its `typesFor` label and adds the medication sentence
  for a med. Max `MAX_RUNNING` (3) at once, said in the start sheet with the
  button disabled. Capture is FREE (start, check, end); READING a
  result is Pro (`openExperiment` raises a `fitContent` lock card on the free
  tier, `pay` letter `X`), and results are computed for everyone so an upgrade
  shows them at once. The Journal card sits directly below Triggers in
  `JournalSections`, built from that section's own parts (`Card`,
  `SectionHeader`, `Row`, `AddDashButton`) and always present like it; it also
  settles experiments, deferred and debounced. Its "Show past experiments"
  row (no outline, under the card's contents) switches to Insights and
  scrolls to the Experiments card (`requestInsightsCard('experiments')`, the
  pressure warning's mechanism); there is no separate past-list sheet.
  The Insights card sits directly below Biggest change (and leads the screen when there are no findings) and rides
  `shape.experiments` / `experimentsHeight`. Pings: `use` X started / K kept
  testing / E ended / H past list opened, `log` X a check (never the undo),
  `fnd` X / J / Q a result opened from Insights / the Journal / the past list,
  `pay` X, `use` T a negative result added as a trigger. **A negative result's
  sheet offers "Add as a trigger"** (`addExperimentAsTrigger`): a custom
  trigger under the experiment's name, so the trigger picker offers it from
  then on; already-there is read off the catalog (`isTriggerNamed`, any case,
  a hand-made one counts), never a stored flag. **The lambda must be deployed before a build carrying them ships.**
  JS only.
- **The weak tier answers TWO different empty screens** (`Correlation.tier`).
  `'early'` is the original: a journal too YOUNG for the main sweep, relaxed coverage
  floors, "Early signals". `'unconfirmed'` is the new one: a long, well-logged
  journal where the correction cleared the board, run at FULL `MIN_PAIRS` /
  `MIN_GROUP` on the matrix already built, titled "Unconfirmed patterns". The
  distinction is not cosmetic — those rows are short of EVIDENCE, not of days, and
  calling them "first hints from your first days" to somebody eighty days in is false
  about their journal. `index.ts` tries `'unconfirmed'` first and only falls back to
  the young-journal pass when it finds nothing, so one build never mixes the two and
  the card can read its tier off `list[0]`. It exists because the honest alternative
  was silence: that same 81-day journal ran 772 tests, of which 124 reached raw
  p < 0.05 and 35 reached p < 0.01, and exactly ONE survived BH at `FDR_Q`. **The BH
  step inside this tier is load-bearing and the naive measurement says otherwise** —
  against noise journals with only BALANCED factors, removing it costs nothing,
  because |r| ≥ 0.5 at 60-vs-60 is out of noise's reach. Add RARE factors (a trigger
  eight days in a hundred, the shape of the most actionable thing in a real journal)
  and it goes from 1 seed in 40 to 5 seeds and 12 invented rows. The noise test
  therefore carries rare factors on purpose; do not weaken that model, and do not
  drop the BH step, however redundant it looks beside the raw-p bar.
- **Insights wears Progress's card grammar, not its own.** Each section is ONE
  card (`InsightCard` in `src/features/insights/Sections.tsx`) holding its title,
  a `HelpDot`, an optional plain-language sentence, and then its rows as inset
  BUBBLES (`ROW` in `style.ts`) rather than hairline-divided lines: every row goes
  somewhere, so it reads as a button, and the treatment matches the stat tiles so a
  card holds one kind of object throughout. A card that has more to show ends with a
  full-width `CardButton` ("Show all 24 correlations") rather than a link in its
  title, and the claim's chevron opens `SinceExplain` — the same "How this was
  calculated" shape the Outlook's "What powers this" opens, wearing the Journal's own
  `ScoreGauge` (extended with a `marker` tick for where the comparison began), with
  the component breakdown normalised by the score's `confidence` so the parts genuinely
  SUM to the headline (dividing by 100 instead understated them fourfold). Day one is
  user-changeable via the Journal's `Calendar` sheet, stored in
  `insights/anchorMemory.ts` and part of the cache key. Every
  measurement lives in `src/features/insights/style.ts`, which lifts them from
  `CardView` and is imported by BOTH the content and the skeleton, so the two
  cannot drift; `ProgressSkeleton` copies its constants with a warning comment
  instead, which is the weaker version of the same idea. The skeleton's other two
  rules: chrome whose text never depends on data is rendered FOR REAL (titles,
  help dots, descriptions, tile labels, "Confidence", the footer), and **the skeleton
  does not rebuild a card's interior, it reproduces the card's HEIGHT**. Rebuilding
  can never be exact (a headline wraps to one line or two, a body to three or four),
  so `insights/shape.ts` (pure, tested) + `shapeMemory.ts` (flags MMKV, the
  `annual.ts`/`annualMemory.ts` split) remember both the row counts AND each card's
  measured height from `onLayout`, and the placeholder pins each card to it with
  `overflow: hidden`. Inside that height it draws the real title and `HelpDot` plus
  ONE ghost bar, nothing more. The measured-sample fallback runs once per install,
  guarded by `insights/__tests__/skeleton.test.ts`. Note the trap it fixed: text the
  real row clamps with `numberOfLines={1}` must be measured from a ONE-CHARACTER
  sample, because a full sample wraps inside the placeholder and makes it a line
  taller than the row it becomes. Two more traps it fixed: `onLayout` on a WRAPPER
  reports the child's margin too, so measuring a wrapper and pinning the card made
  every skeleton card 12pt tall (48pt down the page) — measure the card itself; and row
  heights are stored PER ROW, because observation rows genuinely differ and one figure
  put later bubbles where no row would be.
- **Four overlays share the floating pill slot, as a STACK.** `src/lib/pillStack.ts`
  (pure, tested) owns `PILL_RANK` — watch sync, health import, what's new, then the
  Insights AI button — and the recede geometry; `src/store/pillSlot.ts` keeps the live
  claims. Each pill claims its own rank and reads `pillDepth(key)`, receding one step
  per pill ABOVE it. The old binary "is anything claimed" counted a pill against
  itself, which only showed up once a third layer existed. Note the iOS trap in
  `AskAi.tsx`: a shadow and `overflow: hidden` on the same view cancel out, so the
  shadow lives on an outer layer and the clip on an inner one. The "new" dot is PER CARD (`insights/seen.ts` stores
  The header is the claim `changeSinceStart` makes — "12 pts better than day one", bold and coloured,
  with the reference in grey — beside a bare confidence ring. It is POINTS on the
  score's own 0-100 index, never a ratio: a ratio called the same move "251% better",
  which is unbounded and hype. It used to be written "64% better", which sat above
  Trend Watch's "down 11.5 pts" and read as two answers in two units; it now says
  "pts", as the explain sheet's "Points lost" always did. It scores only the
  earliest and latest fortnight of LOGGED days, so "day one" is genuinely day one
  rather than the start of the 180-day analysis window, and it falls back to stating
  the window when there is too little to compare.
- **"How much can today absorb?" is `src/lib/budget/`, and every bound in it is
  load-bearing.** One entry point, `buildBudget(state, dk, ctx, opts)`, returns
  the whole pacing view: an envelope in EFFORT MINUTES (a minute of moderate
  effort costs one; `LOAD_TABLE` in `load.ts` is the product, the way the
  scoring thresholds are), what the day has spent, the pace marker, and how
  often the estimate has held. The unit is minutes EVERYWHERE the user reads it
  — points exist only inside the module and a percent would be a second score
  competing with the Outlook's. The strip lives inside the Outlook card between
  the guidance paragraph and the three tiles, and the whole thing is one tap
  target. **The shell is `src/store/budget.ts`** and is the only impure part:
  it reads steps, stand time and the all-day heart rate, summarises them into
  `days[dk].load`, and puts the thinned curve in the waveform sidecar under
  `load:<dk>` (listed in `waveformIds`, or `pruneWaveforms` deletes it on the
  next launch). **`days[dk].load` is written ONCE, on the day itself**, so
  everything that touches it has to preserve it: `migrate()` rebuilds every day
  record field by field and for one release simply dropped `load`, which erased
  every past day's pacing on the next launch — the app opened each morning
  having forgotten what yesterday cost and reported it as "logged activities
  only". `cleanLoad` in `src/lib/migrate.ts` is the fix, and a new `DayLoad`
  field must be added there too. Fixing the migrator did not return what it
  had already erased, so `restoreErasedDays` (`src/lib/budget/restore.ts`, pure
  + tested) reads those days back from Health ONCE: only when steps have reached
  this install (`pacingStepsSeen`, outside the journal) and yet no past day in
  the last 42 holds a record, newest first, skipped on a launch known to be in
  the background (a foreground cold start can report `'unknown'`), capped at three
  launches, self-retiring on the first day restored. And `refreshDayLoad`
  refuses any read that LOSES a source the stored record already had
  (`readLosesEvidence`): a locked iPhone reads HealthKit as empty rather than
  failing, and the seal below is a forced write. The day is also SEALED once: on launch and
  foreground `sealYesterday` re-reads the previous day in full if its `readAt`
  predates that day's end, because a record only ever ran to the last moment
  the app was open and the missing evening then fed the ceiling medians and the
  accuracy strip. A day that was never read at all is left alone — reading it
  now would invent a record for a day nobody watched. There is NO memory file: the ceiling is a pure function of
  history, so "has it moved this month" is `ceilingAt` at two dates and
  "Clear all data" needs no new reset. The rules, all of which exist because the
  alternative is confidently telling a chronically ill person something false
  about their body: **the outcome window is +1 AND +2, never tomorrow** (PEM is
  delayed, and a verdict read off tomorrow alone clears a day that put somebody
  on the floor on Thursday); **a minute above the exertion line is priced by how
  far above it sat** (`hrBoostFor` in `budget/load.ts` is the ONE slope and cap,
  shared by a logged activity's `avgHr` and the passive row, so the same
  afternoon cannot be worth two numbers depending on how diligent the journal
  was — it is relative to the person, never a textbook rate, and continuous, so
  somebody hovering at their own line is not one beat of watch error away from a
  different day; the journal cannot hold the curve, so `DayLoad.hrBands` keeps
  the minutes in three bands, `null` there means UNKNOWN and is charged FLAT,
  and `backfillHrBands` re-prices older days from the sidecar curve because the
  ceiling medians graded and flat days together); **a spend row explains ITSELF**
  (`SpendRow.parts`, built where the charge is made): the drill-in draws the
  row's own arithmetic and never a second extraction of `DayLoad`, which is how
  a 7m Upright row came to open on 1h 59m + 3h 58m + 34m of components and the
  heart-rate bands listed the STORED minutes rather than the ones left after a
  logged workout came off the top; a test pins that the parts SUM to the row.
  **Apple Stand Time is a FLOOR, not a verdict** — the watch credits a stand
  hour from a short burst and wrote 34m for a day holding 1h 59m of measured
  walking, so `uprightMinutes` takes whichever source saw more of the day
  rather than always preferring the watch. **A stretch has to last
  `STRETCH_MIN_MIN`**, or "73 stretches" is a heart hovering at its own line
  while a watch samples it every forty seconds; the row's own total minutes
  lead its detail line, since naming only the sub-quantities described a number
  the row never stated. **The envelope's morning readings come out of the
  SCORE** (`compValue` over a shared `makeSetLookup`), never the trends
  registry: the registry averages TRAINING and BASELINE RMSSD into one figure
  graded on one band's scale, so the budget sheet's "HRV this morning"
  contradicted the Journal's own HRV tile one card above it — the same bug
  DaySummary's key figures already fixed. **steps are a FLOOR, never a sum** (a day with
  nothing logged still shows a number, and on iOS the total must come from a
  statistics query, since a paired watch writes the same minutes as the phone
  and summing the samples double-counts them); **the ember is the only CONTINUOUS
  animation in the card and runs only when over ON TODAY** — gold is ahead of
  pace, red is over, and slow motion reads as heat rather than as loading; a
  finished day keeps the red and loses the motion, enforced in the bar itself
  (`final-over` can never be hot) rather than only at the call site; **a movement
  narrates itself once and then stops** (`src/lib/budget/delta.ts` pure +
  `features/budget/pulse.ts`, one timeline in `features/budget/style.ts` shared
  by the bar and the subtext): the bar simply travels to its new length while
  the subtext steps aside for the phrase naming the movement ("+14m · HR above
  95 bpm"). **LENGTH AND COLOUR ARE THE BAR'S WHOLE VOCABULARY, a colour is
  always a STATE, and CONFIDENCE IS NEVER ONE.** Low confidence used to be a
  sixth state that outranked the pace and drew the fill in the placeholder
  grey (`DIM` and a `LOW CONFIDENCE` badge on the widget). A user who
  hand-entered a night of sleep with no overnight HR opened the Journal to a
  faded-out budget and read it, correctly, as a broken feature — and for
  plenty of people, who have no watch or cannot wear one, a thin day is every
  day. The estimate is real on all of them, so the state is the day's own pace
  and the graphic is drawn at full strength; how sure the app is is said in
  WORDS, in three places that already say it (the softened "About 3h" figure,
  the `rightLabel`, and the Todo on the subtext line, which is the one useful
  thing a thin estimate can add — what would sharpen it). `BudgetView.lowConfidence`
  carries it for copy. The app may RECOMMEND; it may never diminish or
  de-emphasise its own feature. It used to grow the moved slice in a colour of its own —
  red for minutes spent, green for minutes bought back — which put a red chip
  on a plain green bar for two seconds on a day that was never over anything,
  reading as a verdict on the minutes rather than as the bar arriving
  somewhere new. What changes colour now is the WHOLE fill, and only when the
  state does: green to gold across the pace marker, gold to red past the
  ceiling, and back the same way when minutes are bought back, with the ember
  fading out on the same clock rather than snapping off (`PULSE_TINT_MS`). The
  phrase names the biggest SPEND ROW
  that moved the way the bar went, never the net and never a cause of its own
  invention; a movement it cannot attribute to a row gets no phrase. It is UI
  memory only, so the first build after a cold start never pulses; **filling the
  bar is never an achievement**, so nothing may congratulate it and no copy may imply
  unspent budget was wasted; **a downturn, a crash-grade day or a strain ALERT
  publishes NO number at all**, because a small budget on a bad day is still an
  invitation to spend it; and **credits REFUND** (legs-up and breathwork buy
  minutes back, capped at a quarter of what the day cost, and the copy says
  "bought back" — a test pins that it never says "eased", since the words and
  the maths have to agree). **There is a budget from day one.** `PRIOR_BY_GRADE`
  starts it from the day's own score and every held day pulls it toward what
  this person has actually absorbed; the strip wears "Learning · day 3" and the
  softened "About 4h" form until it is fitted, and it shows on the unscored and
  baseline-waiting cards too, which is the one thing on those cards that is not
  empty.
  **A finished day speaks in the past tense**, everywhere: the strip's figure
  is what the day COST, and the sheet, the spend drill-in and the envelope rows
  drop "today", "so far", "yet" and "this morning" (`past` is threaded into
  `buildBurn` and `buildEnvelope` for copy alone — the arithmetic is identical,
  and a coverage test pins that no present-tense string reaches a past view).
  **The steps ask is an accusation, so it is answered from the PERMISSION,
  never from whether steps landed** (`budget/stepsAsk.ts`, pure + tested). It
  used to be "a read ran and brought back no count", which is also what a
  granted permission over an empty store looks like, so the card survived the
  very grant it asked for on both platforms. Now it shows only for
  `readAuthStatus('steps')` = `shouldRequest` (never asked) or `denied`
  (Health Connect proves it); HealthKit's `unknown` means the sheet was
  answered and is never an accusation. Steps in hand still clear it for good
  (`budget/stepsMemory.ts` + the seven-day lookback). `connectPacingHealth`
  turns `settings.healthEnabled` on, since its request is the whole set and a
  user who skipped Health in the wizard otherwise granted everything into a
  switch that stopped every read. The strip and the OPEN sheet both read
  `useStepsMissing`, because the sheet is opened with a snapshot of the view
  and the Connect button lives inside it.
  **A finished day is graded against what it PUBLISHED**
  (`makeEnvelopeLookup` in `budget/envelope.ts`, memoized and sharing every
  other lookup): the accuracy strip, the Progress margin chart and the export
  all read the corrected ceiling as narrowed by that morning's readings and by
  an overspent day before it, because grading against `capacityBaseline` — the
  raw ceiling two stages upstream — let a day the card called under budget turn
  up later as an "over budget" cell. `calibrate.ts` is the ONE deliberate
  exception and must stay one: the correction is an input to that envelope, so
  judging its own days against the published number would recurse for ever, and
  its counts are internal and never rendered. A day that published nothing is a
  `pending` cell, not a verdict. **Held-day spend is a LOWER BOUND on capacity, never an estimate of
  it**: it may only RAISE the ceiling, and lowering needs a DIP as its reason
  (`calibrate.ts`). Letting a quiet week pull it down was this model's first real
  bug — run against the demo journal it collapsed a two-month recovery arc to a
  flat 33 minutes, which is not a person whose capacity is half an hour, it is a
  person whose phone only saw half an hour. For the same reason a finished day
  with no logged activity and no health read has an UNKNOWN margin on Progress,
  not a full one. **Standing still is INFERRED, and says so** (`upright.ts`): a
  run of minutes with no steps, outside sleep and outside a workout's recovery
  tail, where the heart sits in the user's own standing band. It needs a
  heart-rate series, caps at five hours, is dropped under six hours of coverage,
  and the row reads "estimated". **It is measured in TIME, not in samples, and
  its band has something to rise FROM** — both learned from one day wearing a
  chest strap. It used to call a minute standing when a sample landed in it and
  read in band, so the answer scaled with how often the sensor spoke: a watch
  offered a few hundred candidate minutes a day and a strap offered all 1,440,
  and the same afternoon read as twenty minutes upright or as the five-hour cap
  depending only on the device. It now integrates over the gaps between samples
  capped at `gapToleranceFor`, which is `hrMinutesAbove`'s own rule and exists
  for this reason. Band membership is still decided on an interval's own mean
  rather than interpolated (a band has two edges), so a sparse day UNDER-claims
  standing by a fifth or so; that is the direction to be wrong in, since
  over-claiming is the bug this module already shipped once. And the band's
  floor was the user's LAYING resting rate plus a
  fraction of their stand-test rise, which nobody sits at: an ordinary desk
  afternoon runs ten to twenty beats above it, so a strap streaming through one
  charged the cap to somebody who never got up. The floor now also has to clear
  the DAY's own quiet level (`QUIET_PCT` of its awake, unstepped, sub-line
  intervals) plus the same fraction of the rise. It may only RAISE the floor, so
  a day with no quiet level to read is charged exactly as it was, and the
  resolved threshold is stored as `DayLoad.stillFloorBpm` and stated in the
  drill-in, because "why does it think I was standing" is otherwise
  unanswerable. **The stored curve is thinned peak-first** (`thinHrCurve` in
  `budget/burn.ts`, NOT `thinSeries`): the drill-in draws that curve under a row
  counted from the RAW series and `backfillHrBands` re-prices old days from it,
  and a stride decimation dropped four of every five samples of a two-minute
  climb, so the row said "14m well above" over a trace that never left green and
  the reader found the spikes in Apple Health and concluded they had not been
  imported. It buckets the day and keeps each bucket's lowest AND highest
  sample. **A thin day says so rather than reading as a quiet one**: minutes are
  integrated between samples and a wider gap is unwatched, so a day of scattered
  background readings charges nothing, which used to happen in silence; the
  coverage sentence now names what was seen and `peakBpm` — computed and stored
  since the first release and rendered nowhere — is the honest answer to "did my
  heart go over the line at all".
  **THE GAP TOLERANCE IS FITTED TO THE DAY, and `HR_GAP_MIN` is now only its
  FLOOR** (`gapToleranceFor` in `budget/burn.ts`). A fixed five minutes was
  priced for a strap, and a wrist sampling in the background sits right on top
  of it: at an eight-minute cadence EVERY interval exceeded the threshold, so a
  fully worn watch reported a day the app could not see, the burn dropped its
  heart-rate row and its recovery credit, and the envelope called it low
  confidence. The tolerance is now the day's own cadence (`GAP_PCT` of its gaps,
  times `GAP_TOLERANCE_K`) clamped to `[HR_GAP_MIN, HR_GAP_MAX]`, so a strap day
  is byte-identical to what it was and a background day goes from under two
  hours of coverage to the whole waking day. **A FIXED CEILING HAS THE SAME
  SHAPE ONE CADENCE FURTHER OUT, so `HR_GAP_MAX` is no longer the last word**
  (`GAP_KEEP`): the tolerance may never land below the day's own spacing, or a
  ceiling tighter than the cadence marks every ordinary interval uncovered and
  reports a fully worn day as one nobody watched. Measured on one day resampled
  at every rate against 66 true minutes above the line: at 20 minutes the old
  cap returned **7 minutes** and 5½ hours of coverage, and at 30 minutes it
  returned **nothing at all** — no row, no minutes, low confidence — while the
  drill-in went on drawing the user's own spikes over the line. Now 35 and 37,
  with the whole waking day covered. But a handful of readings is NOT a cadence:
  four samples a day have a "typical gap" of hours, so `HR_GAP_HARD` (60) is the
  one thing nothing may stretch past. A charger break is an hour and is still
  unknown, on every cadence. Wrist rates still under-report by ~15% against
  truth, because a 2-minute excursion that no sample lands inside cannot be
  recovered from the series; the walking those minutes came with is charged on
  the upright row instead, and inflating the HR row to cover them would be
  inventing minutes rather than finding them. **And what the app SAW is charged
  even when it saw little of the day** — `HR_COUNT_MIN_COVERAGE` (30) is the bar
  for charging, `HR_MIN_COVERAGE` (120) stays the bar for calling the day well
  covered and anchors `coverageFactor`'s ramp. One constant used to answer both,
  and at two hours of wear the second answer was wrong: a watch put on for the
  hard part of the day, holding 19 real minutes above the line, charged exactly
  nothing. Counting watched minutes can never overstate a day — the integration
  only ever charges time inside a covered gap — so the honest pair is to charge
  them and let the coverage word say how thin the day was. **Widening it forced the charge to be INTERPOLATED**: an
  interval used to be billed whole whenever its two samples AVERAGED above the
  line, which is a step function on an estimate and biases upward as samples
  spread out — against one fixed day resampled at every rate it ran 15 to 31%
  over at wrist cadences, and linear interpolation of the crossing holds it
  inside a couple of per cent. `hrMinutesBelow` interpolates the same way or the
  two sides of the line would disagree about where it was.
  **And the stored days are RE-PRICED, because a rule change that reaches only
  future days puts today on one scale and the ceiling's forty-two on another**
  (`lib/budget/reprice.ts` pure + tested, `repriceStoredDays` in
  `store/budget.ts`, run from `initBudgetSync` BEFORE `backfillHrBands`, which
  skips a day that already holds bands). It re-charges each day from the sidecar
  curve, which is where `backfillHrBands` already reads. **`CURVE_MAX` is what
  stops it making things worse**: a curve is thinned to that many points at
  write time, so a day UNDER the cap was never thinned and its curve is exactly
  what was read, while a day sitting AT it had more and what survives is a lossy
  copy whose stored figures — computed from the raw series at read time — are
  the better answer. That constant therefore lives in `reprice.ts` and is
  imported by the shell that writes curves, or the writer and the re-pricer
  would drift. Happily the days it CANNOT re-price are the densely sampled ones
  and the days the tolerance broke are the sparse ones, so the repair lands
  where it is needed; a lossy day is still stamped with the cadence its spacing
  implies, which is enough for the ceiling filter above. Two things it does not
  touch: the EXERTION LINE is the one stored on the day (re-deriving it would
  let a later baseline shift re-mean a stored count), and STANDING is left
  alone, since `stillUprightMinutes` needs step spans to tell walking from
  standing and those were never stored. `DayLoad.pricedVersion` is the guard and
  lives on the DAY rather than in the flags store, so an imported journal is
  re-priced too; **bump `PRICE_VERSION` whenever a change to `burn.ts` or
  `upright.ts` would give a stored day a different answer from the same curve.**
  **A logged activity and the watch's record of it are ONE charge**
  (`loggedOverlap` in `budget/burn.ts`): `DayLoad.hrAboveSlots` keeps WHEN the
  minutes above the line fell, and each entry absorbs the heart-rate and upright
  effort inside its own window (its time is the START) up to its own cost, so a
  minute is charged at the dearer price, never both, and logging never makes a
  hard stretch cheaper. An entry with an average HR above the line keeps the
  older all-of-its-minutes rule (`hrCoveredMin`).
  **The ceiling is fitted only from COMPARABLE days.** Spend is a lower bound
  set by how much of the day the app saw, which is fine while every day is
  watched alike — the whole scale is then self-consistent and the bar fills at
  the right rate even if the minutes are low. It is not fine on a mixed journal,
  and `capacityBaseline` is asymmetric: `personal` only applies when it EXCEEDS
  the prior, so a strap day that reads high and holds RAISES the ceiling for
  good while forty background days can never pull it back. Wear a strap one day
  in ten and every ordinary day is then graded against an instrument the user
  was not wearing and reads comfortably under budget, which for this population
  is the dangerous direction. So a day sampled more than
  `RESOLUTION_OUTLIER_RATIO` finer than `typicalResolution` (the median cadence
  over complete days) is excluded from the evidence statistic — never from the
  journal, the strip or its own outcome. **The comparison is CADENCE, not
  coverage**: coverage was the obvious candidate and the tolerance fix retired
  it, since a strap day and a wrist day now both report most of the day as
  covered. What still separates them is `DayLoad.hrSampleGapMin`, and a day
  stored before it was kept reads as UNKNOWN rather than as fine, so no existing
  journal is retroactively thrown away.
  **Coverage moves confidence as a RAMP** (`coverageFactor` in
  `budget/envelope.ts`): `burn.coverage` stays a four-value word because the
  sheet has to name the day in English, but reading the weight straight off it
  made a cliff out of a threshold — 119 minutes weighted 0.6 and 121 weighted
  0.9, decided by whether the watch was charging over lunch. Each class now
  ramps to the next class's anchor and never past it, so nothing is weighted
  more than the word beside it claims and a day with no series keeps exactly the
  figure it always had. The drill-ins for Upright time and Recovery
  time draw WHEN, never heart rate: minutes per clock hour as stacked bars,
  from `DayLoad.uprightByHour` (walking, estimated standing, or Apple Stand
  Time) and `hrBelowByHour`, counted at read time from the same spans and
  exclusions as the totals, so the bars sum to the row. Progress gets a `pacing` category after Activity charting MARGIN, not
  spend, and the budget also **leaves the app in the exports**: `secPacing`
  (`lib/analysis/reports.ts`, over `budgetSeries`) is a section of the raw data
  export, the Overall Health Report, the crash analysis and the doctor summary,
  in effort minutes, with the ceiling framing intact and unobserved days OMITTED
  rather than reported as having cost nothing. The doctor document gets a
  matching "ACTIVITY & PACING" instruction saying in as many words that the
  budget is fitted from this patient's own history and is not a prescribed
  activity limit. **The Apple Watch mirrors the widgets' frames, it does not compute**
  (`targets/watch/PacingModel.swift` decodes the SAME `WidgetPacingFrame` the
  widget target does): `setWatchPacing` in `src/lib/watch/receiver.ts` rides
  `pushWidgetData`, so one budget build feeds the strip, the widgets and the
  wrist and three surfaces cannot answer differently. The block is deduped by
  `watchPacingKey` (`lib/watch/pacing.ts`, pure + tested) with every frame's
  `at` stripped — frames are absolute instants, so an unchanged budget is not
  news and the watch simply picks a later frame out of the list it holds, which
  is also what walks the pace marker while the phone is unreachable. It carries
  the day key and a block whose day has passed renders as "not reached your
  watch yet", never as yesterday's figure. The paywall surface is `'pacing'` → ping letter `B`, so **the lambda
  must be deployed before a build carrying it ships**. Adding steps changed the
  health read set, so it lives in `STEPS_READ_IDS` under its OWN latch key and is
  requested only from a tap (`connectPacingHealth`) — `CORE_READ_IDS` and
  `HK_SET_KEY` are byte-identical to what they were, pinned by
  `health/__tests__/authSets.test.ts`, or every existing install would meet a
  HealthKit sheet it tapped nothing to get.
- **A strap stand test keeps its beats and its own history, and can leave as
  one partner document.** `StandTestSession` records every RR interval with its
  packet arrival time and an event log (rest ended completed/skipped, stand
  tapped/auto, end completed/early, strap disconnect/reconnect) through
  `lib/pots/standCapture.ts`; they go to the waveform sidecar as `standRr` /
  `standRrArr` / `standSeams` / `standEvents`, deliberately NOT `rrRaw`, which
  means "an HRV reading's series" to everything that looks for it.
  `lib/pots/standHrv.ts` (pure + tested) derives beat times (running sum of the
  intervals aligned to the LEAST-delayed packet, since delay is never negative),
  seams (a lateness that PERSISTS is lost beats, one late packet is a stalled
  phone), per-step and rolling-60s HRV, and quality.
  `lib/pots/standExport.ts` builds the JSON in the PARTNER'S schema
  (`autonomic.mbl.standtest/1`, a draft 2020-12 JSON Schema they supplied):
  `test_id` is a UUID DERIVED from the entry id (stable, never random),
  `phases` are supine_rest / stand_transition / standing (only those reached),
  each with HR, RMSSD and the Kubios-style `sns_index` / `pns_index` from
  `timeDomainSegments` (norms exported as `PNS_SNS_NORMS`, spelled out in
  `index_definition`). Beyond the schema (allowed): `events`,
  `blood_pressure` and `series` (HR, every RR interval, rolling HRV), stamped
  as offset and epoch ms. The schema REQUIRES the beat-quality numbers, so a
  strap test with no beat log returns null and shows no button rather than
  claiming zeros. **The shape is the partner's**: change a field only when
  their schema does. The button
  (`features/pots/StandExport.tsx`, under the result card and the journal's
  reading sheet) shows for everyone, on every tier, on any strap test with a
  beat log. JS only.
- **A strap stand test can take blood pressure too** (`StandTestSession`,
  the intro's "Also take blood pressure" box, `StandIntro`'s `option`). Ticked,
  the steps change (a lying-down reading before standing, then readings at 5
  and 10 minutes; "Nothing to enter" is dropped because it is no longer true)
  and the test gains two held stages: `bpRest` (after the rest, before the
  stand prompt) and `bpEnd` (the stand has run out; the test ENDS at that
  moment, so `endT`, the end event and the tone are stamped there, and the
  results open once the last card is answered or skipped). The 5-minute
  reading is asked while the clock keeps running. Every card plays the tone,
  is skippable, and closes itself as missed after `BP_WINDOW_MS` (2 min): a
  cuff that will not read must not hold a 15-minute test hostage, and a
  reading taken later is no longer a reading at that mark. Entered readings
  fill a Lying / 5 min / 10 min row under HR / Rise / Peak (`BpRow`). Stored as
  `restSys` / `restDia` (the hand-entered test's own names) plus
  `standBp: [{ min, sys, dia }]`, never as `standReadings`, which means a test
  with no trace. The live row and the results card's "Blood pressure" section
  (after Heart rate) are one component, `components/BpTally.tsx`, fed by
  `strapBpSlots`; `strapBpRows` (`lib/pots/manual.ts`) is the text form that
  reaches the reports' ORTHOSTATIC section and the reading's AI insight
  prompt, which swaps its "heart-rate only, no blood pressure" caveat for the
  orthostatic-hypotension criterion whenever a reading is present. The dial's
  middle dot (5 minutes into the stand, `MID_STAND_MIN`) is drawn only with
  blood pressure on, since nothing happens there otherwise.
- **The pacing stand-test Todo is asked ONCE, and only of somebody who can
  take it.** "Log a standing test" (`nextRecommendation`, id `orthostatic`)
  opens the stand test through `openPotsCapture` (`features/forms.tsx`), the
  same card as + Add reading → Stand test; it once shared the HRV branch and
  opened a reading. The first tap retires it for good (`store/standTestAsk.ts`,
  flags MMKV): walking away from the test is an answer. And it needs
  `hasStandTestDevice` — a strap HRV reading, any `watch`-sourced entry
  (imported included) or a day holding Apple Stand Time — because a Todo the
  user has no device for is a nag.
- **The sleep report is the workout report's twin, and all its math is
  `src/lib/sleep/`.** Tapping the Journal's "Last night" card opens
  `<SleepReportSheet/>` (`src/features/SleepReport.tsx`) with the edit pencil in
  the sheet's action pill, exactly as an imported workout opens
  `WorkoutSummarySheet` — same `<Section>` / `<SectionHead>` blocks, now exported
  from `components/summary.tsx` rather than copied. `buildSleepReport` is pure
  (no store, no native; `addDays` is passed in) and returns one nullable field
  per section, because **absent, not empty** is the rule: a night with only bed,
  wake and quality must still read as a complete report, so a section with no
  data renders nothing rather than a dashed grid. The grade explanation comes
  from `sleepGradeParts` in `scoring/day.ts` — `sleepGrade` is now that
  function's `cat`, so the "why this grade" lines cannot drift from the
  thresholds that produced it. **Nocturnal dip** is the one piece of new math:
  the overnight low against the MEDIAN of the user's own recent `restingHr`
  readings (both registry positions count; there is no Standing option to
  exclude, and if one is ever added it must be), null below
  `DIP_MIN_BASELINE` readings so a two-reading baseline never becomes a
  percentage, banded by named constants in `sleep/dip.ts`, and it reports the
  `basis` it used ('single-minimum' today; the sleeping mean once the overnight
  series ships). Copy describes a pattern in the user's own log and never
  diagnoses. **Nothing in the report picks a colour**: the dip bands carry a
  grade `cat` and the UI resolves it through `SCORE_COLORS`, so a normal dip is
  the same green as an Excellent day. It renders as a Progress metric card —
  grade dot, the shared readout size, a dim `unit`/`when` tail, a one-line
  description — and selecting a night in the 10-night trend moves the headline,
  the band strip and the low/baseline block onto that night, the same gesture
  the Progress sparklines use. Any delta the report shows **names its window** —
  "vs month", never a vague "vs usual", which is a number the reader cannot
  use. Sleep stages are one always-overlaid chart (deep/REM/core, no
  picker: they trade against each other and the overlay IS the reading), which
  is why the numeric month deltas that preceded it are gone rather than sitting
  unused. **Awake time is not a stage** — it is the leftover and gets
  its own card, graded in MINUTES on the wake-after-sleep-onset ladder
  (`WAKE_MINUTES_BANDS`). Minutes, not a share of the night, because the scale
  has to be the number on the y-axis or the chart cannot grade itself the way
  every other chart does: zone lines, the grade-zone gradient on the trace and
  "Show zones" all need fixed boundaries, and a share-based grade's boundaries
  move with each night's length. Absolute bands are defensible there and not
  for bedtime, since how much of the night you were awake does not depend on
  WHEN you slept. **No hour of the night is ever graded** — the sleep
  schedule chart draws a rounded vertical bar per night (bed at the top, wake
  at the bottom, time running DOWNWARD) over the TRAILING rolling week as a
  soft band, and each bar is coloured by how LONG the night was
  (`SLEEP_DURATION_BANDS`, the duration ladder out of `sleepGradeParts` — move
  them together), so the colour and the bar's own length say the same thing.
  Drift stays legible as bars hanging outside the band, never as a grade:
  telling a night-shift nurse that 2am is a bad bedtime would be both wrong and
  useless. The rolling average excludes the night it sits behind, or a night
  grades against an average it is inside of. Clock times
  inside the module are **minutes past noon** so a bedtime past midnight reads
  as later rather than wrapping. Awake is charted on its own card, never as a
  fourth option in the stage picker: it is not a stage, it is the leftover.
  **The night is also kept as a SERIES, not just as totals.** `readSleep` /
  `readHistory` (and the Health Connect twin) used to fetch every overnight
  heart-rate sample and keep only min/max, and `summarizeSleep` built the stage
  and awake intervals then summed them away; both now keep what they read. The
  series — overnight HR, respiratory rate, and the hypnogram spans — goes to
  the **waveform sidecar** under `sleepWaveformId(dk)` (`sleep:<dk>`), NEVER
  into the journal, and that key must stay listed in `waveformIds` or
  `pruneWaveforms` deletes every curve on the next launch. It is thinned to
  `NIGHT_SERIES_MAX` at WRITE time, which is the only place a year-long
  backfill can be bounded. `storeSleepSeries(dk)` with no series CLEARS the
  night (an unstaged re-import). **A hand-corrected bed/wake KEEPS the
  series**: the times were wrong, not the measurement. It used to clear it, so
  fixing a bedtime the watch got wrong erased the overnight HR curve and its
  charts. The series is stored as offsets from bed, so a new bedtime SHIFTS
  every point (`rebaseNight`, lossless) and `buildSleepReport` reads only what
  falls inside bed → wake (`clipNight`); nothing is trimmed on disk, so moving a
  time back restores the night. With a hypnogram the stage minutes are
  re-summed over the new window (`stagesFromSpans`); without one,
  `stagesForWindow`'s drop rule still applies.
  Everything derived from the series is pure and tested in `sleep/night.ts`.
  Two consequences worth remembering: the dip's basis upgrades itself to
  `'rolling-low'` (the lowest settled ten minutes) whenever a curve exists,
  because a single-beat minimum moves several percent on one artifact; and the
  curve is coloured by `OVERNIGHT_HR_BANDS`, which are deliberately the same
  numbers `sleepGradeParts` demotes on, so the picture and the grade cannot
  tell different stories. **Nights imported before this shipped have no
  series** and fall back to the min/max tiles.
- **Two price lists, switched by the CLOCK on Jan 1 2027, on ANDROID ONLY**
  (`src/store/iap.ts`, pinned by `lib/__tests__/pricing2027.test.ts`). iOS
  never switches product: it keeps selling the 2026 ids, whose prices rise to
  the 2027 figures on the SAME products via a price change scheduled in App
  Store Connect, and only `fallbackPrice` knows the date there. From
  `PRICING_2027_START_MS` (midnight US Eastern) Android sells `yearly2027` $59.99, `monthly2027` $9.99
  and the ANNUAL SALE year `yearlypromo2027` $39.99 (it replaces the 2026
  "founder" year, $35.99); the $24.99 `yearly.promo` is unchanged. Call sites
  never name a product: they ask `yearlySku()` / `monthlySku()` / `saleSku()`
  at the moment of asking, and anything reading an active plan asks
  `isMonthlySku`. Every product of BOTH generations stays in `PRO_SKUS`, which
  is the whole grandfathering mechanism: never remove one. Customer copy calls
  the discounted year the "annual sale", never "founder"; code identifiers,
  flags keys and the ping letter `F` keep the old name so nothing resets.
  `planCode` maps each 2027 product onto the letter of the plan it replaces.
- **When the store cannot sell, nothing shows a price and Pro is bought on
  the web.** `billingUnavailable` (`lib/billingUnavailable.ts`, pure + tested)
  is: IAP `ready`, not Pro, not bypassed, and either `blocked` or no products
  once the launch attempts have finished (`initDone` in `store/iap.ts`, so a
  cold start still retrying never counts). It is reactive: products arriving
  later (paywall open, "Try the store again", foreground) flip it back.
  `useBillingUnavailable()` is the hook, `billingUnavailableNow()` the
  registered getter for `src/lib` readers that must not import the store. While
  it holds, the paywall and the Free vs Pro card show the benefits and
  `WebUpgrade`: "Upgrade to Pro" opens https://autonomic.care/pro/ (a one-time
  Pro code, nothing renews), "Have a code?" stacks `AccessCodeSheet`, and a
  small link retries the store. The paywall ping is unchanged. The three offer
  cards are DEFERRED, never spent (no memory stamped, no shared clock;
  `canRaiseOffer`), and `holidayOwnsSlot` answers false so the review card can
  still show. **A price is only ever one the store CONFIRMED**
  (`useConfirmedPrices`): no screen paints `fallbackPrice` on its own, so the
  plan rows, lock cards, plan tab and code/cancel cards show no price until the
  products load, and an offer card does not render at all until every price it
  shows is in (the pop-in is accepted). Dev preview: `FORCE_BILLING_UNAVAILABLE`
  in `store/iap.ts` with `FORCE_TIER = 'free'`; both off in committed code.
- **The half-off annual offer is the one offer that isn't a rotating surface,
  and it is a NOTE rather than a pitch.** `src/lib/upsell/annual.ts` (pure +
  tested) + `annualMemory.ts` (flags MMKV): at 50 / 90 / 365 **calendar
  days since install** — not engaged days, the deliberate difference from the
  surfaces above — a free user is asked once to pay for the app, at the
  annual sale price (`saleSku()`, the SAME product the in-trial card
  sells, which RENEWS at its own price; see `STORE_SETUP.md` Part 7). It used to
  sell a deeper half-price year, `PROMO_YEARLY_SKU`, which no card offers any
  more and which stays in `PRO_SKUS` only so its existing subscribers are still
  recognised as Pro. **It STANDS until it is answered**:
  the ✕ is the only thing that takes it down (`dismissOffer` clears the standing
  milestone and spends every milestone reached by then, so a card raised on day
  50 and dismissed on day 95 does not come straight back for day 90), and the
  next milestone still ahead is what brings it back. It used to be a
  24-hour window that ALSO unlocked Pro for the day, and both are gone — an
  unlock that has to be spent before the card expires is a countdown wearing a
  gift's clothes, and a card that took itself down overnight was never seen by
  the user who was too unwell to read it that day. `src/store/tier.ts` therefore
  grants nothing here; `accessMsLeft` is the install trial and nothing else. A
  milestone is spent when the card is RAISED (`startOffer` consumes every
  milestone at or below it), so a user returning on day 200 gets one ask, not
  four. It is not raised on a crash-alert day or during a downturn: the
  milestone stays due and lands on a calmer open rather than being wasted.
  `<AnnualOfferCard/>` renders it under the Journal's Outlook and stamps the
  shared pacing clock. The card itself is Austin's own first-person note, two
  paragraphs, over a yearly/monthly plan picker whose button goes STRAIGHT to
  the store (`subscribe(sku, 'annual')`), never to the paywall — the plan was
  already chosen on the card. **Every number on it is derived from the two
  prices the store returned**: the discount claim (`discountPct`, and "half off"
  only when the rounding really is 48-52%), the exact per-month division beside
  the yearly row, and the rounded one in the sentence, which is why that one
  says "about".
- **The founding-member offer is the other one, and it lives for a single day.
  It is ON** (`FOUNDER_ENABLED = true` in `src/lib/upsell/founder.ts`, back on
  since 1.29.0, selling the annual sale year, `saleSku()`; customer copy calls
  it the annual sale, never founder). `founderVerdict`
  checks that constant first, so switching it off silences even a phone that
  already claimed its day; the rules stay under test through `founderRules`
  (nothing in the app may call that directly). Being off SPENDS nothing: no
  memory is stamped, no day claimed, and the shared 7-day offer cool-down is
  never taken.
  `src/lib/upsell/founder.ts` (pure + tested) + `founderMemory.ts` (flags MMKV),
  rendered by `<FounderOfferCard/>` under the Journal's Outlook. It fires on the
  first launch AFTER five days carrying the user's OWN entries (`engagedBefore`
  reuses `engagedDayCount`, so a health-store backfill is not five days of use)
  and ONLY while the install trial is still running — day six of a fourteen-day
  trial is a user who has just been convinced, where the annual card above is
  aimed at one whose access lapsed months ago, which is why this one grants no
  extra unlock (the shared 7-day clock above is what keeps the two off the
  screen together). The day it claims
  is its whole life: `shownDk` is stamped once, the card renders only while
  `shownDk === todayKey()`, and the ✕ sets `dismissed` permanently (there is no
  second grey "No thanks" — one card, one way to say no). Because of that single
  day, a bad day DEFERS rather than spends it — a crash-alert day, a downturn or
  an open sheet simply leaves the offer due, where every other surface would
  suppress and move on. The single day is said out loud, since an offer that
  quietly expires reads as a bug the next morning, but it is said INSIDE the
  price sentence ("...your first year is 30% off. Offer is only available
  today.") rather than as its own red line under the button, which turned the
  card into a countdown ad. On both stores it sells its OWN product,
  `saleSku()` (`yearlypromo2027`, or `yearly.founder` before 2027), which renews at its own price. The annual card above now sells
  this same product, so the two cards are one price at two moments and a user
  who declines here cannot meet a lower one later. **Every number in the copy is derived from the prices the store
  returned** (`priceOf` + `discountPct`, which parses comma-decimal and grouped
  currencies), never hardcoded from the store setup. `STORE_SETUP.md` Part 7.
- **The only thing the app sends anywhere is an anonymous cohort ping.**
  `src/store/ping.ts` (shell) over `src/lib/ping.ts` (pure + tested) GETs
  `api.autonomic.care/ping/open/D{MMDDYY}{P}` on launch and on foreground,
  `/ping/sub/D{MMDDYY}{P}{L}` when this install MAKES a purchase, `/ping/rst/…{L}`
  when it finds a subscription that already existed, `/ping/lap/…{L}` when one
  it held lapses (see the subscriber paragraph below),
  `/ping/act/D{MMDDYY}{P}{M}` the first time an HRV reading ever COMPLETES
  (`pingActivation` from `features/hrv/sessionStore.ts`, once per install ever),
  `/ping/cap/D{MMDDYY}{P}{M}` when a reading STARTS and
  `/ping/hrv/D{MMDDYY}{P}{M}` when one COMPLETES (`pingCaptureStarted` /
  `pingCaptureCompleted`, both fired from the ENGINE — `beginCollection` and
  `finishSession` in `features/hrv/sessionStore.ts` — never from a view, since a
  reading can be minimized, restored and finished from three different places),
  `/ping/sav/D{MMDDYY}{P}{M}` when a reading is SAVED to the journal
  (`pingReadingSaved`, from `Results.persist` and the wrist receivers; the third
  phase, capped like its twins, so `sav / hrv` is the share of finished readings
  that became an entry and the gap is what the app refused),
  `/ping/pay/D{MMDDYY}{P}{S}` when a locked surface raises the paywall
  (`pingPaywall`, from `usePaywall()`), plus `not` (a notification turned on),
  `pot` (a POTS capture finished), `see` (a gated view opened — `I` Insights, `P`
  Progress, `B` the pacing strip tapped while locked, which opens the pitch card;
  with `use` `B` and `pay` `B` that is one funnel for the one surface, read down
  the column), `err` (something
  failed), `osh`/`odm`/`oac` (an offer shown, dismissed, accepted), and four
  routes for what people DO in the app, all per-letter capped: `log` (logged BY
  HAND — `S` sleep once bed and wake are both set, `A` activity, `M` med, `Y`
  symptom, `W` water, `B` bowel movement, `P` blood pressure, `R` resting HR;
  `pingLogged`, fired only for NEW entries, never an edit, a live capture or a
  health-store import, and sending nothing for a reading type with no letter),
  `use` (`M` Milestones sheet opened, `P` protocol saved, `B` the pacing budget
  sheet opened), `fnd` (a finding's
  deep dive opened, fired from `CorrelationSheet` / `ChangeSheet` themselves:
  `E` early, `U` unconfirmed, `C` biggest change, `R` correlation) and `rpt`
  (`D` data for prompt, `H` full health report, `C` doctor summary, counted when
  the prompt sheet opens). The dashboard draws them on *What they log* and *What
  they dig into*. Two more per-letter routes sit beside them: `rdg` (an HRV
  reading COMPLETED, by kind: `M` the day's first baseline, `B` a later one, `T`
  training; fired beside `hrv` from the engine and the wrist receivers,
  `isFirstBaseline` in `lib/ping.ts`) and `mbp` (the morning baseline card:
  `S` shown, `T` capture tapped, `X` closed — one card's outcomes on
  one route, each letter a headcount; `pingMorningPrompt`). And `rvw`, no letter,
  whole-route daily cap: the store review prompt was REQUESTED (`pingReviewAsked`,
  fired from `maybeAskForReview` beside the ask's own stamp, never for the dev
  force). Never "shown" — neither store reports that and iOS drops asks past three
  a year — so it is a ceiling on prompts seen, drawn as "Store review asked" on
  the dashboard's *What people do in there*. The lambda must be
  deployed before a build sending them ships.
  **An accepted offer that did not become a subscription is `POST /ping/ofl`,
  the one ping with a BODY** (`reportOfferOutcome`, fed by `onPurchaseOutcome`
  in `store/iap.ts`, which settles each `subscribe(sku, origin)` attempt ONCE as
  purchased / cancelled / failed / pending / unstarted / timeout; only attempts
  carrying an ORIGIN are reported, which for a long time meant only the two
  offer cards — so the ordinary paywall, the door most purchases go through,
  was the one path reporting no failures at all, and a store that could not
  sell to a large share of Android moved no counter for months. The paywall now
  passes `'paywall'` and takes the letter `P`). The body is `offerFailureBody` in
  `lib/ping.ts`: expo-iap's `code`, Play's `response` and `sub` codes, and the
  store's message + debugMessage redacted with the fault rules (again in the
  lambda). Every attempt lands on an `OFFERFAIL` row; `d` rides the first per
  offer per Eastern day and alone moves `PING#OFL`, so `ofl / oac` is a
  headcount — **per letter, and only for `A` and `F`**: `P` has no `oac` to be
  divided by (nothing SHOWS a paywall on the app's initiative), so its
  denominator is the `pay` route, which carries its own cap. `OAC`'s alphabet is
  a strict subset of `OFL`'s and a test pins it: every letter an accept can
  carry must exist on the failure route, or an accepted offer could fail into a
  letter that route cannot spell. Unlike every other ping it is QUEUED (`pingOflQueue`) and retried on
  foreground, since `network-error` is a likely reason the purchase failed at
  all. **A `timeout` is HELD in that queue until the buy tap's window
  (`TAP_WINDOW_MS`) ends, and withdrawn unsent when `onNewPurchase` confirms
  the tapped SKU inside it** (`lib/offerHold.ts`, pure + tested): a sheet that
  outlived the two-minute watchdog (slow Face ID, a bank's SCA page) and then
  sold used to count as a fall-through AND a sale. Its `d` claim is made on
  release. No new outcome string, so the lambda is untouched; every other
  outcome still settles once and is sent at once. Read back as `ofl` +
  `offerFailures` on the report (with `offerFailureCoverage`, as `faults` has
  `faultCoverage`: both reads run newest-first and say when they were cut).
  Both dashboards and the phone prompt export draw it per door (`P` Paywall
  included) by outcome, with the top store codes behind `failed`
  (`offerFailureBreakdown`, mirrored in landing/master/analytics.js and
  mobile-dashboard/src/lib/offerFailures.ts). The lambda refused slot `P` with
  a 204 until Dec 2026, so no paywall row predates that fix.
  **A reading taken on the WRIST fires `cap`, `hrv` and `act` from the RECEIVER
  instead** (`pingWristReading` in `store/ping.ts`, called by
  `lib/watch/receiver.ts` and `lib/garmin/receiver.ts` on a fresh HRV arrival
  dated today). The wearer starts it on the watch and the whole beat-to-beat
  series lands in one message, so no session ever ran and those readings were
  invisible — worse, an install whose FIRST ever reading was taken that way never
  registered as activated at all, and that is the normal way to use the Garmin
  app. It fires the STARTED ping as well as the completed one, because a reading
  that arrives did begin — we simply learn of both in the same instant — and
  `hrv / cap` is read as a completion rate, so crediting the completion alone
  would let `hrv` exceed `cap`. What it cannot see is an ABANDONED wrist reading:
  the watch sends nothing, so the completion rate is measured over phone-driven
  sessions and reads high for the watch sensors. The today gate is load-bearing —
  a watch queues while the phone is unreachable, and last night's reading
  delivered on this morning's launch is not a reading taken today — and the daily
  caps make a wrist arrival that follows a phone-driven reading a no-op.
  **NOTHING fires on Save.** The measurement is the event; whether the results
  card survived long enough to be filed is a different fact about a different
  moment, and counting the save undercounted every completed reading that was
  discarded, backgrounded or lost to a closing sheet stack — and could not see an
  abandoned session at all. `hrv / cap` is the completion rate, per sensor
  because both carry the letter, and the gap between them is the only place an
  abandoned reading exists.
  All three CAPTURE routes carry one extra letter for the sensor — `W` Apple Watch,
  `B` Bluetooth strap, `F` finger on camera, `G` Garmin watch — because "did
  onboarding work" and "with what" are the same question, and so are "are they
  still measuring" and "with what". Activation fires on the SAVE, never on the
  start of a capture: an abandoned session is the opposite of an activation. The path
  segment is the day this install FIRST ran (read from `trialStartedAt`, then
  frozen in its own flag) plus ONE letter for the platform (`I` iOS / `A`
  Android / `U` unknown, which is also how the server reads the missing letter
  older builds send); the server stamps the arrival day, so a row is
  (cohort day, platform, arrival day) → count, which is retention per store.
  A capture row is (cohort day, platform, method, arrival day) → count.
  **Every route also carries the install's TIER and the build's VERSION**, as
  tagged tokens behind the fixed head: `D082126IG-TP-V1.26.0`. Tagged, because
  the head cannot be extended — `[A-Z]?[A-Z]?` cannot tell a missing sensor from
  a tier letter in the sensor's place — so a new field costs a letter and breaks
  nothing, and a build sending no tokens is byte-identical to the old format.
  **The version carries the OTA iteration as a FOURTH part**
  (`buildVersion` in `lib/otaRevision.ts`: `2.3.0.2` is the ∞2 update on
  2.3.0, `2.3.0.0` the store build's own code or an unnumbered update), on the
  pings and on `/fault` alike, so the dashboards' build splits say whether a
  fix has reached people. A lambda older than this drops a four-part version
  (the count still lands, versionless), so deploy it first.
  Both are stamped inside `send()` rather than by each caller, which is the only
  reason "every ping carries them" is a fact about the app and not a convention
  four call sites must remember. **The lambda must be deployed before a build
  carrying the tail is released**: a decoder that predates it matches the whole
  segment against a fixed-width pattern, so the ping does not degrade, it fails
  outright — 204, no count, no log, and it looks exactly like nobody opened the
  app. Tier is `F`/`T`/`P` off `getTier()` at the
  instant of the send, so a cohort's drift from F to P IS the conversion curve;
  version is dropped rather than sent when it is not a dotted number, since it
  becomes a map key and an unreadable key is worse than an absent one.
  **Phases of one thing get their own ROUTE; flavours share a route and are told
  apart by the letter.** Started/completed and shown/dismissed/accepted are read
  AGAINST each other, and a route is the one distinction a consumer cannot
  accidentally pool away; a sensor, a wall, a view or an offer is a flavour.
  **Two shapes of daily cap, and the difference is load-bearing.** `open`, `cap`,
  `hrv` and `pay` are capped once per install per Eastern day for the WHOLE
  route, so a day's total is a headcount and the letter can only describe the
  day's FIRST event. `not`, `pot`, `see` and the three offer routes are capped
  per LETTER (`slotKey` in `store/ping.ts`), because their letters are choices
  the user made between real alternatives — a stand test is not an episode,
  Insights is not Progress — and a whole-route cap would silently drop whichever
  came second. There, each LETTER'S count is the headcount and the route's total
  is not; `A.isHeadcount(kind)` is the question to ask before dividing. `err` is
  neither: once per install EVER, carrying no tag and no message, so it is a
  running population of phones worth asking for a support dump and never a
  statement about what broke. It is deliberately left that blunt — what broke is
  `/fault`, a separate route that is not a ping at all (see the error-log bullet
  below), and because that one is grouped by FAILURE rather than by install,
  summing it would count one phone once per bug it hit.
  **The paywall route is the third daily counter**, capped for the same reason
  the other two are: uncapped it would count TAPS, and one user tapping a locked
  range four times would read as four people meeting a wall. Its letter names
  the surface (`R` Progress range / `I` Insights / `P` POTS / `O`,`M`,`N` the
  three AI reports / `D` a doctor PDF / `S` the Settings Upgrade button), it fires for EVERY tier
  (a pro user meeting a wall is a bug, and the counter that would hide it is the
  one filtered by tier), and `S` is kept out of every "top wall" ranking because
  it is not a wall — somebody who opened Settings and tapped Upgrade went
  looking. Like the sensor letter it names the day's FIRST wall, so it answers
  "what is the front door to Pro" and never "how often is each feature locked".
  **The HRV route is the open route's twin, and that symmetry is load-bearing**:
  same code, same one-per-Eastern-day cap, so `hrv[day] / open[day]` is a share
  of PEOPLE (of everyone in the app that day, how many measured) rather than of
  pings. Opening a journal app is not using it, and the open counter alone cannot
  tell a daily measurer from someone who launches it to look at yesterday's
  number. Nothing may be added to one of the two that CHANGES WHAT A COUNT MEANS
  in one and not the other — a second ping per day, a different boundary. The
  sensor letter is not such a thing and that is why this route carries one: it
  splits the KEY a count lands under, never the count, so a day's readings still
  sum to one per install and the share is untouched. What it cannot claim is a
  person's whole day, since the cap names whichever reading came FIRST — the
  dashboard says so (`hrvMethodsOn`), and the "What readings are taken with"
  card is where it is read. The route shipped later than the other three, so days
  before its first row are UNKNOWN, never 0% — `hrvFirst` / `hrvKnown` in
  `landing/master/analytics.js`, read off the unfiltered rows because Android
  shipped it in its own release; the sensor letter is later still, so a reading
  from before it reads as "no sensor" (`hrvMethodKnown`) rather than as a guess.
  There is no device id, no install id, no body, no health data — which is
  exactly why the server can't
  de-duplicate and the CLIENT must: one open ping per install per **US Eastern**
  day (the server's bucket — `easternDay` is duplicated verbatim on both sides
  and DST-aware; move one and you must move the other, or one install lands
  twice in a row), one subscriber ping per event, flags written
  only on a successful send so an offline launch retries. Dev builds send
  nothing; the subscriber pings also skip any build made Pro by the
  dev/TestFlight/sideload bypass (`paywallBypassed()` in `src/store/iap.ts`),
  since nobody paid there. **A device can be excluded outright**: the Settings
  support dump (8-second hold on the brand card) carries an "Exclude this device
  from analytics" switch (`setPingExcluded`, flags MMKV, shown as `analytics
  excluded` in the dump), and `send()` then drops every ping. It exists for the
  owner's and testers' phones — a Play license tester's purchase is free and
  real to the store, and nothing else keeps it off the dashboard. It does not
  cover `/fault`.
  **`sub` means somebody just PAID, and it used to mean something else.** It
  fired the first time an install saw itself entitled, so a reinstall, a second
  phone, a Restore purchases tap and a tester's purchase were all counted and
  celebrated as sales. `src/lib/subscriberPing.ts` (pure + tested) now splits the
  one fact into three routes: `sub` for a purchase this install made
  (`isNewPurchase`: an UNACKNOWLEDGED Play purchase, a StoreKit transaction that
  is its own original, or a buy tap in the last 30 minutes, the store's evidence
  first), `rst` for an entitlement with nothing reported behind it (once per
  entitlement, and only `RESTORE_SETTLE_MS` after the store answered, because an
  unfinished StoreKit transaction is replayed a moment after launch and would
  otherwise read as a restore), and `lap` when the store answers "not
  subscribed" on TWO different Eastern days to an install that had reported one
  (Play has answered an empty list on a dropped binding; `ready` alone is never
  an answer, which is why `IapState.answeredAt` exists). A lapse resets the
  memory, so a resubscribe on the same install is a sale again. A purchase is
  held on disk as pending until it is acknowledged: `purchaseUpdatedListener`
  no longer swallows a failed `finishTransaction` (`iap.ack`), every
  entitlement check re-acknowledges an unacknowledged Play purchase
  (`iap.ackRetry`) because Play refunds one after three days, and a pending
  purchase the store stops reporting is dropped unreported. **Every `sub` also
  says how it was known**, as a `-E` tail token (`purchaseEvidence`): `V`
  VERIFIED, a buy tap the store then confirmed for the same SKU inside
  `TAP_WINDOW_MS` (an hour), and `S` STORE-ONLY, an unacknowledged Play
  purchase or a first StoreKit transaction with no tap (a payment that cleared
  after its sheet closed). The lambda counts it in a separate `evidence` map on
  the SUB row (`<cohort key>~V`), never in the cohort key, and the dashboard
  shows verified beside store-only as an ALWAYS-drawn second split row on
  both the newest-day "Subscriptions reported on <day>" tile and the range tile
  (Within 1h of tap / No tap / Older build) plus the purchase list's Known by column. It was first a clause in the
  tile's fine print that hid itself until a tagged sale arrived, and nobody
  could find it. **Every `sub` also says which DOOR it
  came through**, as a `-W` tail token (`doorCode` in `lib/ping.ts`): the wall
  that raised the paywall it was bought from (the `pay` letters, remembered on
  every raise and not only the day's first) or the offer card (`A` / `F`). It
  needs the buy tap, so a store-only sale carries none and reads as unknown,
  never as a door. The lambda counts it in a `doors` map on the SUB row beside
  `evidence`, and an older lambda drops the token and still counts the sale.
  **A purchase is reported once per
  transaction**: the store's id (Play token, StoreKit transaction id) is kept
  on the phone in `pingSubReported` and never sent, which is what stops a
  replayed transaction counting on every launch. **The purchase must be on
  record BEFORE `isPro` flips**: `set()` notifies synchronously, and a
  subscriber check that saw Pro with nothing pending sent `rst` for every
  purchase made past the restore settle window, then `sub` a foreground later.
  `rst` also waits while a buy tap is fresh. All three routes
  carry the PLAN letter (`planCode`: `Y` yearly, `M` monthly, `P` promo year,
  `F` founder year), which is also the generation marker — new builds always
  send one and older builds never did, so a letterless `sub` row is the old
  ambiguous count and the dashboard reads it exactly as before. **One transaction is one `sub`** matters most on iOS: StoreKit replays a first-year
  transaction to the listener (on launch when it was never finished, on a
  reconnect), that transaction is its own original for its whole first period,
  and one founder purchase once landed as eight `sub`s in a day. An install
  whose `sub` predates `pingSubReported` adopts the first transaction delivered
  while its entitlement stands, rather than counting it again. **The
  transaction id was not enough**: the same founder subscriber went on
  reporting several sales a day on 1.31.1, so the listener was being handed
  transactions with ids it had not seen. Two more rules sit behind it, neither
  trusting a transaction id: a StoreKit ORIGINAL id already reported
  (`pingSubOriginals`, cleared by a confirmed lapse, since a resubscription keeps
  the group's original) is the same subscription, and a second `sub` on the
  same Eastern day (`pingSubDay`) is dropped outright, since a subscription
  group holds one plan at a time. Whatever either catches is reported as the
  fault `ping.subDuplicate` (`original` / `day` + the evidence letter), once per
  rule per session, which is how the Failures tab says which hole it was. None of it is
  revenue; the imported sales ledger is. Renewals are not pinged: Play never
  tells the app, and iOS only while it is open. Failures are silent and NOT sent to `logError` —
  being offline is a phone's normal state, and it would flush the 40-entry
  support log. Storage is **one DynamoDB row per day** holding a map of
  cohort+platform(+method) → count (`PK PING#OPEN` / `PING#SUB` / `PING#RST` / `PING#LAP` / `PING#ACT` /
  `PING#HRV`,
  `SK 2026-08-21`, `cohorts: { '082126I': 12 }`, readings `'082126IB'`) — a map, not a list, because the nested bump is
  atomic and appending to a list would lose concurrent pings.
  **The OPEN row also keeps an `hours` map** (`hourKey` in the ping lambda:
  Eastern hour + store letter + `N` for a first run, `14I` / `09AN`), one key
  per open, so it sums to the day. It exists for the phone dashboard's PACE
  block (`mobile-dashboard/src/lib/pace.ts`): a day still filling is held up
  to yesterday and to the range average cut off at the SAME clock time, never
  to their finished totals. A day from before the map existed has no hours and
  is placed by the pooled shape of the days that do, and says so.
  Read it back with `GET /ping/report?key=`
  (shared key, `PING_REPORT_KEY`, injected by CodeBuild from SSM) or the `PINGS`
  action on the authenticated `/master` API; both return
  `{ day, total, cohorts: [{ key, cohortDate, cohort, platform, slot, method,
  surface, plan, tier, count }], builds: [{ key, platform, tier, version, count }] }`
  rows under `open` / `sub` / `rst` / `lap` / `act` / `hrv` / `pay`. The 8th character is reported
  under both the generic name (`slot`) and the name its route gives it, so a
  consumer can tell "this kind of ping has no sensor" from "a sensor we could not
  read" without knowing which kind it holds. The
  `/master` dashboard renders them in its **App usage** view (`landing/master/`,
  tested by `landing/tests/master-ping.test.mjs`): activation gets its own tiles
  (*Activated on day 0* / *Activated by D7*), an **Activation** card and a
  **How the first reading is taken** card, with `A.activation` obeying the same
  "immature is not zero" rule as every other rate there. The reading counter gets
  three tiles (*Measured on <day>* / *Measured of active* / *Measured per active
  day*), an **Opened vs measured** card and **The habit curve** — retention and
  measuring on one axis by install age, where the GAP between the two lines is
  the finding — plus a Readings bar on the weekday chart and its own route in the
  raw Pings tab.
  **The retention curve counts opens on EXACTLY day N, which is attendance and
  not survival** — a skipped day reads as churn and the return reads as
  resurrection, which is where the curve's right-hand upturn and the flickering
  `0, 2, 0, 0, 2` cohort rows come from, and why a release that makes the same
  people open more often raises it without retaining anybody. **Still here, or
  here today?** answers the other question: `presenceAt` takes each cohort's
  busiest single day over days N…N+6 as a FLOOR on how many were alive that week
  (`peakOver`'s no-summing rule, applied per cohort and per AGE), and
  `intensity` = `dayCount / (alive × win)` decomposes the two — the chart moves
  when a release RETAINS more people, the row moves when it makes the same
  people open MORE OFTEN. Three invariants, all pinned in
  `landing/tests/analytics.test.mjs`: maturity is measured at the END of the
  window (a cohort that has not lived all of it is excluded, not truncated); the
  day-exact line comes from `dayOnePct` inside the same sweep and NEVER from
  `retentionAt`, whose eligible-cohort set is different and can therefore plot
  attendance above survival; and the curve ends `win - 1` days short rather than
  padding. **"Is retention improving?"** is the only card that answers over TIME:
  `presenceByWeek` plots ONE age across every weekly cohort in birth order, with
  the release log drawn as rules. Every other view pools cohorts, so history
  dilutes a real gain and dilutes it further as installs accumulate; and a
  recent-vs-earlier split stops contrasting once the change ages past the cut.
  That cut is now a RELEASE and never the median (`splitFor`, shared by the
  retention curve and the survival card so they cannot disagree about who is
  recent, named in the legend, falling back to the pooled series when a set is
  too small to split). The paywall counter gets **Opened vs paywalled** and **Which
  wall they meet first**, and the two new fields get **Who is in the app** (the
  tier split, with a Pro share read off three different counters side by side)
  and **What they are running** (version adoption); all four are pinned by
  `landing/tests/master-paywall.test.mjs`, and the lambda's decode and key
  shapes by `sls/tests/ping.test.mjs`. Activation is also announced as
  a live alert card (`landing/master/alerts.js`) — **confetti is for ARRIVALS,
  never for usage**, so downloads and sales keep the canvas and an activation
  gets the card, toast and notification without it. A stored alert baseline
  written before the counter existed announces no activations at all, or the
  first refresh after the deploy would report the whole back catalogue as news.
  Details in `sls/README.md` and `MASTER_DASHBOARD.md`.
- **Bowel movements are graded by FORM, and a zero is INFERRED, never assumed.**
  `src/lib/digestion.ts` (pure + tested) is the one place that reads a movement
  (`stoolForm`: Hard / Formed / Loose / Diarrhea by Bristol range, older "Type N"
  kinds included; `strainLevel`) and a day (`gutDay`: loose > hard-or-severely-
  strained > normal, or `none` with its `gapDays`). A day with no movement is a
  zero only when `isTrackedDay` earns it: after the first movement ever logged,
  on a day the user logged something else (`isEngagedDay`, now in
  `src/lib/engaged.ts` so `scoring/strain` can reach it without a cycle), inside
  a silence of at most `MAX_SILENCE_DAYS` (7) between movements or after the
  last one. Somebody who never logs movements, or stopped, is UNKNOWN, never
  constipated; a trailing silence is withdrawn once it runs past the bar. The old
  `bm:none` factor used a `span` presence that opened on the first movement and
  never closed, which is exactly that bug. Consumers: the `bmCount` trend row and
  a new `stoolForm` row ("Stool softness", median Bristol, band [3, 4]) as
  Insights outcomes and Trend Watch rows; `bm:none` / `bm:loose` / `bm:hard`
  factors (all block `digestion`); the Progress **Digestion** section (form mix
  as `barBuckets.stacked`, days with one of known days, longest gap, strained);
  the strain detector's `digestion` CONTEXT signal (off-day share up 0.3 on the
  user's own baseline, never fires alone); the downturn's `digestion` cause
  (loose stools on 2+ days, ranked after sleep, before protocol); the "normal
  bowel movement" streak milestones; and a SUMMARY line atop every report's
  bowel section plus a Bowel Habits table in the doctor summary. **It does not
  feed the daily score**: nothing logged by hand does, and a gut term would
  penalise the users who log honestly. The log form defaults to Formed, not
  Loose, since the field is now graded.
- **Barometric pressure is recorded silently and SHOWN only once it is found to
  matter.** `src/lib/pressure.ts` (pure + tested) defines a LOW day against the
  user's OWN last 30 days (median day ≥ 0.20 inHg under it; a jump past
  `ALTITUDE_JUMP_HPA` is a trip, so unknown), and `src/store/pressure.ts` samples
  the phone's barometer (`expo-sensors`) on launch and foreground, one sample per
  hour at most, into TOP-LEVEL `state.pressure` (never a day record, or an automatic
  reading would count as a logged day). Android needs no permission and is on by
  default; iOS sits behind Motion & Fitness, so it is only ever asked from a tap
  (the wizard's "Watch barometric pressure" row, Settings → Barometric pressure) and
  the launch path only reads status. In the sweep it is one more generated factor
  (`pressure:low`, `insights/factors.ts`), held to the same correction as
  everything else; its rows are then pulled OUT of the correlation list, the weak
  tiers and the observations, and a strict link to a WORSE outcome becomes the
  Insights "Barometric pressure" card (`PressureInsight`). Once found it STAYS:
  `insights/pressureMemory.ts` (flags MMKV, reset by Clear all data and imports)
  remembers the pair and its last numbers, and every build re-tests it on its own
  (`testFinding`, raw p, since it is now one pre-specified question) so the card
  ages honestly. The Journal's `WarningCard` (⚠️) fires on TODAY only, when today
  reads low, a link is remembered, and neither the downturn nor strain card has
  anything to say; its tap switches to Insights and scrolls to the card
  (`requestInsightsCard`). Copy lives in `insights/pressureCopy.ts`, US units.
  Needs a native build (new module + NSMotionUsageDescription via the plugin).
- **Cycle-aware tracking is context the whole app reads, not a calendar
  bolted on** (1.38, `src/lib/cycle/` pure + tested, `src/store/cycle.ts`,
  `src/features/cycle/`). The thesis: HRV falls and resting / overnight HR rise
  in the luteal phase and POTS symptoms gather before a period, so without the
  cycle the app misreads its own users once a month — the downturn card, the
  strain detector and the personal HRV grade all flagged a pre-period dip as a
  slide. The journal holds only what was LOGGED (`days[dk].cycle = { flow,
  imported?, healthKey?, edited?, note? }`, `settings.cycle = { enabled, mode,
  healthSync?, headsUp?, setupOn? }`, top-level `state.bodyTemp` for overnight
  temperature — top level for the reason `pressure` is); periods, cycles and
  phases are DERIVED on every read (`buildCycleModel`), so a corrected day
  re-draws every phase after it. `cleanCycle` / `cleanCycleSettings` /
  `cleanBodyTemp` are in `migrate.ts` — the `load` lesson. Rules, each pinned:
  cycle day 1 is the first day of real flow and **spotting never starts or
  joins a period**; one unlogged day inside a period is tolerated; a cycle
  outside 15-60 days is implausible (a logging gap) and kept out of every
  statistic; **ovulation is counted BACK 14 days from the next period**
  (`retrospective`), or read off a three-over-six overnight temperature rise
  (`temperature`, thermometer and wrist never mixed; Health Connect skin
  temperature is NOT read since Play refused it under minimum scope, so
  Android detects from basal body temperature only), and only the cycle in progress uses the
  forecast (`calendar`, `predicted: true`); an unknown day is null. **The MODE is
  a promise about what may be claimed**: `regular` forecasts, `irregular` /
  `perimenopause` read finished cycles only, `contraception` knows bleeding days
  and nothing else, `pregnant` claims nothing. A forecast needs two finished
  cycles and a spread under 14 days; a PATTERN needs `PATTERN_MIN_CYCLES` (3).
  **The model is AMBIENT** (`lib/cycle/ambient.ts`, set in the store's `emit`,
  the `getUnits()` contract): phase-matched baselines must reach scoring,
  strain and the sweep through forty `profileCtx` call sites, and threading it
  would leave the missed surfaces disagreeing. Null (tracking off, a test) means
  every consumer behaves EXACTLY as before — which is why no existing test
  moved. What reads it: `usualBaseline` grades a baseline against the SAME
  phase of past cycles (120-day window, still only-lowers); `detectStrain`
  matches resting / overnight HR, standing rise and symptom load to the phases
  the recent week touched; `detectDownturn` carries `cycle` (`cycleDip`) and
  **changes words only** — a slide no deeper than the same window before past
  periods is "in line with your last N cycles" (and takes cause `cycle` when the
  journal is otherwise clean), a deeper one says so louder; severity and the
  crash notification are untouched. The Insights sweep treats a factor whose ON
  days cluster in the period / premenstrual window as **cycle-bound** (inside
  `regimeFactorIds`): ibuprofen for cramps is the cycle wearing a painkiller's
  name. Surfaces: the chip in the Journal date capsule (`chipLabel`), the Cycle
  section, the entry card (the bowel form's 2×2 flow grid, cycle symptoms as
  toggles over ordinary Symptoms entries — `TypeDef.cycle` types are offered
  only while tracking is on), the history sheet (the Journal's own
  `MonthGrid`; predicted days outlined never filled, ovulation filled only from
  temperature), the setup sheet (`WizardBar`), Settings → Cycle (any profile
  sex), the one-time opt-in card ("Not for me" is flags MMKV, never shown to a
  Male profile), "Period started?", the heavy-flow note (3 of the last 4
  cycles, suggests asking about iron), `CyclePhaseNote` beside readings and the
  sleep report (states the person's own pattern, never "normal" — the no
  reassurance under a red grade rule), the Insights "Your cycle" card, the
  Progress "By cycle day" chart, a MENSTRUAL CYCLE report section (one line per
  CYCLE, every ovulation names its basis; empty and absent with tracking off),
  and the heads-up notification, whose copy **never names a period or a cycle**
  (test-pinned) on a PRIVATE Android channel. The ring (`CycleRing`) is the one
  new visual: neutral white at four strengths, never a hue, because every
  colour in the app is already a grade. **Health is its own permission set**
  (`scope: 'cycle'`, `HK_CYCLE_SET_KEY` / `hc1cycle:`, asked only from the setup
  and Settings taps; Android needs its six `health.*` lines in app.json). Reads
  file through `planCycleImport` (never over a day logged or edited here, a
  deleted import tombstoned by key and by day); writes mirror only days logged
  here, and HealthKit REQUIRES `HKMenstrualCycleStart` on every flow sample.
  kingstinct cannot delete a category sample, so a replace goes through
  `deleteOwnCategory` in the local `ecg-health` module (own samples only); a
  binary without it writes only a first log, never a second competing one.
  Free: logging, prediction, sync and every detector correction (correctness,
  not a feature to sell). Pro: the Insights card and the Progress chart.
  **Privacy**: no ping carries any of it except `use` C (turned on), the support
  dump says on/off and a day COUNT and never the mode ("Pregnant" is a
  disclosure), and the export warns before sharing a file that holds it.
  Native build (permissions + the delete helper). Added on top, same rules:
  the Cycle card sits right above Sleep with a Beta tag (`CycleSection`; the
  "Period started?" question lives inside it and `periodPromptLine` treats a
  logged flow or cycle symptom as the answer); "Cycle impact" (the history
  sheet) opens on two charts from `lib/cycle/pattern` — `usualDip` drawn as
  Score by cycle day (this cycle in the score's grade colours) and
  `phaseColumns` as a metric by phase — with the calendar under them; the
  same Score by cycle day chart sits in the downturn sheet whenever the
  downturn carries `cycle`; Progress has an RMSSD-only "Cycle overlay"
  (`LineChart.phaseBands`, single-day buckets only) and a Cycle section above
  Sleep (By cycle day + a Triggers-style `cycleSymptomsCard`); stand tests and
  POTS episodes carry a by-phase table (`standRise` is its own measure); the
  pacing sheet adds a context row (`lib/cycle/capacity`, held-day spend in this
  phase against all held days, never an input to the envelope); typical cycle
  length (setup + Settings) forecasts ONLY until two cycles are logged and
  never feeds a pattern; the Health read rides the import pill's check, so a
  period another app logged arrives with a receipt; cycle symptoms mirror to
  Apple Health (`writeCycleSymptoms`, iOS only — Health Connect has no symptom
  records).
- **"How did you hear about us?" is asked ONCE per install, ever**
  (`features/HeardFrom.tsx` over `lib/heardFrom.ts`, pure + tested, and
  `lib/heardFromMemory.ts`, flags MMKV). A small `fitContent` card with eight
  plain buttons, two to a row (Facebook, App Store or Google Play by
  platform, Google Search, TikTok, Instagram, Reddit, Doctor or Clinic, From a Friend), and a
  full-width Other that opens a text field with a Submit button disabled
  until something is typed, raised from the
  Journal screen (`useHeardFromPrompt`) once the install holds a completed HRV
  reading AND the Journal is the only thing on screen: focused, no sheet, no
  live reading (a minimized one empties the stack), foreground, after a short
  settle. An existing install with a reading meets it on its next open; a new
  one right after its first results card closes. It is spent when RAISED
  (stamped before it renders), so the ✕, a tap outside and Android back are as
  final as an answer. Counted on the `hdy` route, per letter: `S` shown, `F` /
  `A` (the store; the platform letter says which) / `G` / `T` / `I` / `E` / `D` / `R` /
  `O` the answer, `X` closed without one (reported from the card's
  unmount, the one thing every way of closing it shares). The cohort key is
  what says which install day and platform each answer came from; the phone
  dashboard's "How they found us" card splits answers by platform and by
  install week, and the web dashboard's raw Pings tab lists every cohort key.
  **The typed Other answer is the one part that is not a counter**: it goes
  as `POST /ping/hdt/{code}` with `{ text }` (`postHeardFromText`, never in a
  dev build or from an excluded device), stored one row per submission under
  `PK HEARDFROM` (`sls/lambdas/ping/heardFrom.js`: trimmed, capped at 200,
  an address replaced with `<email>`) and read back ONLY through the
  authenticated `/master` API (`HEARD_FROM`), like the giveaway, never the
  shared-key report. The phone dashboard lists it under the card.
  **The lambda (alphabet + the `serverless.yml` path) must be deployed before a
  build carrying it ships.** That path rule is now a test
  (`sls/tests/ping.test.mjs`): `/ping/rvc` shipped in 1.39 with the lambda's
  alphabet and no API Gateway path, so no review-card ping was ever counted.
- **"Cancel subscription" asks why, and then sends people to the store**
  (`features/CancelSurvey.tsx` over `lib/cancelSurvey.ts`, pure + tested).
  The button sits in Settings → Subscription only while a subscription is
  active (never for code access). One `fitContent` card whose content steps
  from "Why are you cancelling?" to a follow-up for the reason, so one ✕ ends
  it: Too expensive offers the promo year (`PROMO_YEARLY_SKU`), Not using it
  offers the morning reminder (`enableReminder`), Technical issues and
  Readings not accurate offer an email AND send a report, Missing a feature
  offers an email, Using another app asks which, Feeling better is a heart,
  Other and the app name are text fields with Submit disabled until typed.
  **Every follow-up ends with the same note**: the app cannot cancel a store
  subscription, and a button opens the store's page (`manageSubscription`).
  Counted on `cxl`, per letter: `S` shown, the reason
  (`E N T A M O B R W`), `X` closed without one, then `P` promo tapped / `D`
  reminder on / `H` email tapped / `C` store opened. Typed words and the
  REPORT go as `POST /ping/cxt` (`postCancelFeedback`, never in a dev build or
  from an excluded device): the report is the phone's build and hardware plus
  the newest `MAX_REPORT_ERRORS` error-log entries, messages through
  `redactMessage` and timestamps reduced to ages, and the lambda
  (`sls/lambdas/ping/cancel.js`) whitelists the spec keys and re-redacts every
  message with `redactFault`. Stored under `PK CANCEL` with a 365-day TTL and
  read back ONLY through the authenticated `/master` API (`CANCELS`); the
  phone dashboard's "Why they cancel" card lists them (tap a report for its
  errors). **A plan change on Play needs the old purchase**: `subscribe()`
  now passes the active purchase token and a `deferred` product replacement
  when a different plan is already active on Android, or Play would bill a
  second subscription beside the first. Untested against a real Play
  purchase. **The lambda must be deployed before a build carrying it ships.**
- **Repeated failed readings with a weak sensor raise the strap card.**
  `features/hrv/StrapSuggestion.tsx` (camera and Garmin copy, a drawn Coospo
  H808S, an Amazon affiliate link `STRAP_AMAZON_URL` opened in the browser,
  disclosed under the buttons) over `lib/strapSuggest.ts` (pure + tested) +
  `store/strapSuggest.ts` (flags MMKV). Never a FIRST failure, at most twice
  ever (the second after a quiet week and a fresh run of failures), never to an
  install with a strap saved (`settings.lastBleDeviceId`). A failure is a
  camera refusal (`Results`), a camera or Garmin session stopped by the app or
  given up on (`SessionHost`, not `early`), or a Garmin `diag` from the wrist
  (`subscribeGarminFailures`; counted in the background, shown only in the
  foreground). It stacks `fitContent` OVER the card the failure raised, so its
  ✕ returns there. Counted on the `stp` ping route (`C` shown after camera
  failures, `G` after Garmin, `T` Amazon tapped from the button or the product
  block), per-letter capped; **the lambda must be deployed before a build
  carrying it ships.**
- **Home-screen widgets render one shared JSON payload** built by
  `buildWidgetPayload()` (`src/lib/widgets.ts`, pure — unit-tested) and pushed by
  `initWidgetSync()` on launch, debounced journal changes, and foreground. iOS:
  `modules/widget-bridge` writes it to the `group.com.autonomic.journal` app group
  and reloads WidgetKit; the SwiftUI widgets live in `targets/widget/` (6 widgets,
  fixed pure-black, the Outlook 270° dial). **The two pacing widgets** (small
  `Pacing`, medium `PacingDetail`, both platforms; `PacingWidgets.swift`) read
  `payload.pacing.frames`: `buildBudgetAt` builds the budget ONCE and re-derives
  only the clock-dependent tail every `PACING_FRAME_MIN`, so iOS gets a timeline
  in which the pace marker walks the day without the app running (Android's
  periodic headless tick just draws `currentPacingFrame`). A free install gets a
  `locked` frame carrying no number, an empty journal `awaiting`, a suppressed
  day `paused` beside its two morning readings. **The medium widget's two tiles
  are always Spent then Budget** (`liveTiles`), and the wrist shows the same
  block: the second slot used to swap to the minutes the heart spent above the
  user's own line whenever there were any, so an ahead-of-pace afternoon read
  "1h 41m Spent · 38m HR above 94" and the ceiling was nowhere on the home
  screen or the watch. A tile whose SUBJECT changes with the state is two
  widgets wearing one layout; the exertion minutes are a row in the spend
  drill-in, where a number that needs a sentence belongs. The ember is baked static
  (WidgetKit cannot animate) and there is no hatching anywhere. Figures use
  Manrope ExtraBold, bundled via the widget `Info.plist` on iOS and the
  android-widget plugin's `fonts` on Android. Android: `react-native-android-widget`
  (0.26); JSX renderers in `src/widgets/android.tsx`,
  headless handler registered in the custom entry `index.js`, widget list configured
  in app.json. **Android sizing gotcha:** a launcher can hand a widget a taller cell
  than its content needs; a `height: 'match_parent'` root with centered content then
  floats mid-cell with padding. Each Android widget therefore wraps its card in a
  transparent box-filling `Frame` and lets the card be `height: 'wrap_content'`,
  top-anchored (see `src/widgets/android.tsx`). Widgets show REAL data only — an
  empty journal renders "Awaiting data", never the demo month. A stale payload
  (date ≠ today) also renders as awaiting. Metric trend arrows are direction-only
  (▲/▼, no percentage). The **Protocol** widget (large, both platforms) stacks
  score & metrics over today's clean-day checklist (`buildWidgetPayload` maps
  `protocolCriteria` into `payload.protocol`). Deep links point at the Journal tab
  (query param, not a path, so expo-router never hits an unmatched route), handled by
  `useCaptureDeepLink()` in `src/features/forms.tsx`: `autonomic://?capture=hrv`
  opens HRV capture (no tier check: capture is unlimited on every tier);
  `autonomic://?open=protocol` scrolls to
  the Progress streak card (`scrollJournalToSection('protocol')` in
  `src/store/nav.ts`) and leaves it as the reader left it. It does NOT open the
  card: an accordion that expands itself overwrites the one piece of Journal
  state the user had actually set, so the deep link does the useful half only.
- **"What's new" is announced once per `x.x` release, and never wins the pill
  slot.** The customer-facing release log lives in `src/lib/whatsNew.ts` (product
  copy, deliberately not `CHANGELOG.md`, which stays the engineering record);
  bump it whenever `version` in `app.json` crosses to a new minor, or the card
  ships with nothing to say (a unit test enforces this).
  **What goes in is opt-in**: Austin names the changes worth announcing when a
  version is cut, and nothing else is added, however much of the release it was.
  Plumbing a user can't see (support dumps, error logs, build config, refactors)
  stays out by default. Never generate it from `CHANGELOG.md`.
  `<WhatsNewPill/>` offers it when the running build's minor differs from the last one shown
  (`src/lib/whatsNewSeen.ts`, plaintext `autonomic.flags` MMKV — so it can't ride
  an import, and erasing the journal isn't a request to be told again); a fresh
  install is stamped silently rather than shown. A patch release (1.22.0 → 1.22.1)
  is never announced. Three overlays now share the floating slot above the tab bar
  (watch sync, health import, what's new); `src/store/pillSlot.ts` arbitrates. The
  first two claim it while visible because they're transient; the What's new pill
  yields, receding to the sheet stack's stacked-card treatment at pill scale
  (0.9 scale, 13px lift, same spring) and springing back when the slot frees. It
  is therefore mounted FIRST of the three in the root layout, since siblings paint
  in order.
- **Capture failures are diagnosable from the user's own phone.** Bluetooth and
  the camera both fail in several ways that look identical from the outside, so
  each hides a support dump behind an 8-second hold on the button that would
  normally retry: "Scan for straps" (`src/lib/ble/devices.ts` `formatDiagnostics`)
  and the camera setup card's "Start over" (`src/lib/ppg/diagnostics.ts`). Both
  render into the shared `<PromptSheet/>` (copy + share), carry no health data,
  and share the APP/PLATFORM blocks from `src/lib/diagnostics/`. Collection only
  ever *reads* — never request a permission while reporting on it. The camera
  report is built around ordered milestones (`PPG_MILESTONES`, card opened →
  modules → permission → device → format → view mounted → session initialized →
  torch → frames → finger → lock): the first unreached one is the diagnosis, so
  the verdict distinguishes a refused permission from a session CameraX would not
  bind. Feeding it, `ppgTrace` is written from the camera view's *render* path,
  which is why its notifications are deferred and a no-op patch emits nothing.
  The camera also degrades rather than dying: `PPG_ATTEMPTS` walks 320×240@60 →
  320×240@device fps → device default, dropping a rung on an error OR on a
  watchdog (no `onInitialized` in 5s, no frames in 4s), since the failures that
  strand a user are the silent ones. A rung that binds at 30 fps coarsens RR
  timing but still produces a reading.
- **On Android the camera's exposure is CONTROLLED during a reading, and only
  while no pulse is being read** (`lib/ppg/exposure.ts`, pure + tested; wired
  in `ppg/camera.ts`, driven through the controller in `ppg/CameraView.tsx`).
  It used to run free. The fault log for Nov 15 - Dec 1 had 24% of Android
  camera attempts filed against 43% on iOS, with a shape of its own: a "lock"
  followed by a reading holding no beats (`seg0 raw<25`), and about a hundred
  full-length readings refused for `jitter`. Two things an unattended camera
  does to a fingertip scene fit that: auto-exposure meters a pure-red frame as
  dark and drives red to 255, where a pixel cannot pulse; and exposure and
  white balance keep re-adjusting, which moves the whole frame at once and
  survives any amount of pixel averaging. So the worklet also counts CLIPPED
  red pixels, and `decideExposure` steps the compensation index down out of
  clipping (a bounded search, `EXPOSURE_MAX_MOVES`, never above 0) and then
  locks exposure + white balance (`focusTo` with `adaptiveness: 'locked'`,
  modes AE and AWB, never AF). **Every action needs `searching`** (finger on,
  pulse out of 'good' past its grace), so a phone that already reads is never
  touched, and a refused call switches that half off for the reading. An action
  drops the detector's buffers and skips `EXPOSURE_SETTLE_MS` of frames: a step
  in brightness is not a heartbeat. Calls go through the controller with their
  own catch, never the `exposure` prop, whose errors land in `onError` and
  would be read as a rung failing to bind. iOS is untouched until measured.
  **Each camera stream also files one `ppg.signal` row by phone MODEL**
  (`streamSignature`: `SM-S937U good<25 clip ev-10 locked 30fps`), an EVENT in
  both dashboards' event-tag lists, because `hrv.*` cannot say which phone or
  why and a pulse that never locks in the setup card starts no reading and so
  reached no counter at all. The support dump's SESSION block carries the same
  levels. **Written from the library source and the fault log, not yet run on a
  phone**: the test is the same finger on a Samsung before and after, reading
  `red clipped` and `exposure` in the dump. JS only.
- **A frame the camera will not hand over is caught, counted, and then stopped
  asking for.** The camera is **VisionCamera 5** (the Nitro rewrite): a frame
  processor is a callback on a `CameraFrameOutput` (`useFrameOutput`), run on
  that output's own thread in a **react-native-worklets** runtime — the SAME
  worklets library Reanimated 4 runs on, so the app carries one worklet
  runtime (react-native-worklets-core is gone, and babel-preset-expo adds the
  worklets babel plugin itself, so `babel.config.js` lists none). The three
  packages are loaded guardedly in ONE place, `lib/ppg/modules.ts`, which also
  translates v5's `'authorized'` into the `'granted'` every caller was written
  against. The worklet in `ppg/CameraView.tsx` wraps its WHOLE body in a
  try/catch/finally, because every `frame.*` access is a native call that
  throws once the buffer is gone, and **`frame.dispose()` is in the `finally`**:
  an undisposed frame holds its buffer and stalls the pipeline. Three things
  hang off the catch. (1) **It must stop asking.** The tally is a
  `createSynchronizable` (react-native-worklets' cross-runtime box; a
  Reanimated shared value belongs to the UI runtime, not the frame thread)
  incremented INSIDE the worklet, the only place that can gate the next frame
  without a round trip to JS; `FRAME_FAULT_LIMIT` is the per-rung allowance.
  (2) **Spending a rung's allowance is a failed attempt**, calling the same
  `fallback` the frame watchdog calls. Each rung is its own keyed component
  (`PpgRung`), so the frame output, its worklet runtime, the session and the
  counter are all rebuilt per rung rather than reconfigured in place. (3) **It
  is reported, not swallowed** — VisionCamera 5 would merely `console.error` a
  throwing frame processor, which is the opposite failure from v4's process
  kill: a phone that can NEVER read looking like one that never tried. So
  `frameFaultJS` → `ppgBridge.noteFrameFault` → `ppgTrace.countFrameFault` +
  `logError('ppg.frame')`, once per distinct cause per session. An unreadable
  frame is never counted as a frame, so "no frames at all" and "no READABLE
  frames" stall on the SAME milestone while wanting opposite answers, and
  `trace.frameFaults` is the only thing that tells them apart, in
  `cameraVerdict`, in the collected notes, and in the setup card's own `frames`
  fault card.
  **Android reads the IMAGE PLANES, never `frame.getPixelBuffer()`.** On a
  Galaxy S25 (Android 16) every HardwareBuffer lock was refused by a strict
  gralloc, which is why 1.3x shipped its own native frame reader
  (`modules/ppg-frame`, now deleted). v5's whole-frame read still PREFERS the
  HardwareBuffer when it claims to be CPU-readable; `frame.getPlanes()` wraps
  `ImageProxy.getPlanes()` — the platform's own CPU mapping, the same bytes the
  deleted plugin read — without a copy and without going near an
  AHardwareBuffer. So the worklet computes the strided centre-crop mean from
  plane 0 (RGBA; a YUV fallback mirrors the old plugin's) on Android and from
  the one locked CVPixelBuffer (BGRA) on iOS, with the same `TARGET_SAMPLES`
  stride rule on both. The report's SESSION block names the path
  (`frame reader`). The ladder is expressed in v5's terms: `targetResolution`
  on the frame output, an `{ fps }` constraint only when
  `device.supportsFPS` says the rate exists, `onStarted` for "initialized".
  **None of the camera path has been validated on a device since the
  rewrite** — same finger, same light, against a 1.40 reading, on both
  platforms, is the test.
- **The app's whole state is diagnosable too.** An 8-second hold on the brand
  card at the top of Settings collects the general support dump
  (`src/lib/diagnostics/collectApp.ts` → `formatAppDiagnostics`), rendered into
  the same `<PromptSheet/>`: build/OS, permissions, native-module presence,
  entitlement + tier, Health/watch/Bluetooth state, storage sizes, journal
  **counts**, settings, and the recent error log — led by a NOTES block naming
  the likely problem. Two rules bind it. It **reads, never requests**: every
  permission is a status read, and `bleIfStarted()` exists so collecting a
  Bluetooth report can't itself raise the iOS Bluetooth prompt (constructing a
  `BleManager` builds a `CBCentralManager`). And it carries **no health data and
  nothing identifying** — journal contents become counts, timestamps become ages
  in days, the profile reports which fields are filled rather than their values,
  an import reports that it happened and not its file name (asserted in
  `src/lib/diagnostics/__tests__/collectApp.test.ts`).
- **Errors are recorded, because everything else swallows them.** The app
  degrades quietly by design, so by the time a user writes in there is no
  evidence left. `src/lib/diagnostics/errorLog.ts` keeps the last 40 failures
  (plaintext `autonomic.flags` MMKV, outside the journal: never rides
  export/import, survives "Clear all data"), consecutive repeats collapsed into
  a count so a retry loop can't flush the window (`errorBuffer.ts`, pure +
  tested). `installErrorLogging()` in the root layout also routes uncaught
  errors there on their way to the default handler — it observes, it never
  swallows. **It installs TWO hooks, and for a long time only one existed.**
  `ErrorUtils` is JavaScript's global handler and sees JavaScript throws; a Java
  exception on the Android main thread never passes through it, so a native
  crash killed the process and left this log EMPTY — a support dump that said
  "nothing has failed" about a phone that had been crashing for days, which is
  the worst answer available. So `modules/app-env` now also carries a Java
  `UncaughtExceptionHandler`. It runs in a process that is already dying, which
  fixes its shape: one synchronous file write (never MMKV — that is JSI and the
  runtime may be gone), no network, and the previous handler is ALWAYS called so
  the crash stays a crash. `drainNativeCrashes()` picks the file up on the next
  launch, AFTER `initFaultReporting()` so the report rides a sender that is
  already draining, and lands under the single tag `native.crash`
  (`diagnostics/nativeCrash.ts`, pure + tested). It is the one place the MESSAGE
  outranks the tag: there is only one call site, so the tag can say nothing
  about where, and the exception type plus its ROOT cause carry the whole
  finding — `BadParcelableException: ClassNotFoundException when unmarshalling:
  com.garmin.android.connectiq.IQDevice` IS the bug report. A test pins that it
  survives `redactMessage` intact. **iOS writes the same file from MetricKit**
  (`modules/app-env/ios/CrashLog.swift`), deliberately not from
  `NSSetUncaughtExceptionHandler`: that catches ObjC exceptions, and almost
  nothing that kills an iOS build is one (a Swift trap, a bad access, a
  watchdog kill are all signals), while MetricKit is the OS's own record of
  exactly those, handed to the app on the launch after. The subscriber is
  added from an `ExpoAppDelegateSubscriber` at real launch, since a delivery
  lands within seconds of it; the module's `onCrashLog` event re-runs
  `drainNativeCrashes` when it does. A MetricKit row carries the signal or
  Mach exception as its type (`SIGSEGV`), the termination reason (a watchdog
  kill's `0x8badf00d` lives there), the ObjC exception's own words FIRST when
  there is one (the 140-char cap eats the end of a line, so the finding
  leads), the crashing frame as `binary +0xoffset` (unsymbolicated — Xcode
  Organizer has the readable stack; this row exists to COUNT by build and
  phone), and the version that CRASHED (`[v1.33.0]`), because the report
  stamps the version that SENDS and after an update the two differ. Hangs
  ride the same file as `kind: hang` under their own tag `native.hang`, not
  fatal: the app came back, and a main thread stuck for seconds is what a
  JavaScript infinite loop looks like from outside. The `MX*` API is
  deprecated from iOS 27.2 in favour of a `MetricManager` Swift API; it still
  works and the floor is 16.4. **A crash also says WHERE** — see the
  breadcrumbs bullet below. Call `logError('area.thing', e)` from a catch that would otherwise
  be silent (already wired: store persist/load, the waveform sidecar, IAP,
  health reads + the one-shot history backfill, the strap connect loop,
  reminders, backups, widgets, Garmin, Insights), and prefer an existing tag
  over a new phrasing of one. **The tag IS the location**: a release build's
  stack is minified bytecode offsets and worth nothing, so `area.thing` plus the
  error's own type (`describeError` leads with `TypeError` / a native
  `errorCode` when there is one) is the whole of the diagnosis. Most `catch`
  blocks in the app are deliberately silent and should stay that way — a
  cleanup, an optional native module, a permission read. The ones that must log
  are where the app DEGRADES INVISIBLY: a lost waveform (the reading looks
  complete and only its trace is gone), a strap that never connects (a loop that
  retried forever leaving no trace), a one-shot backfill that will never run
  again.
- **A failure is also REPORTED, and that is a different route from the failure
  COUNTER.** `logError` fires two things. `pingErrorSeen` (`/ping/err`) is
  unchanged: once per install EVER, no tag, no message — a population, "how many
  phones have had something go wrong". `reportFault` (`/fault`,
  `src/lib/errorReport.ts` pure + `src/store/errorReport.ts` shell) is the log:
  the same install code every ping sends, plus a **tag** naming the call site, a
  **short redacted message**, and how many occurrences it accounts for. It exists
  because the counter is spent on an install's first hiccup and can never say
  what broke — a release that broke Health imports for every Android phone would
  not move it by one. **EVERY OCCURRENCE IS COUNTED**, and the only reason that
  is safe is that COUNTING and SENDING are decoupled: occurrences accumulate in a
  persisted buffer (flags MMKV) and a report carries the count it accumulated
  (`n`), so a signature's first sighting goes out immediately and the rest of a
  storm rides a 20s debounce, a background, or the next launch. A per-second
  retry loop is three requests a minute carrying all sixty occurrences, not sixty
  requests from a phone already having a bad time. **Suppressing a REQUEST
  therefore never loses a COUNT** — the debounce, the per-launch request budget
  and a dead network all defer; `takePending`/`restorePending` is what holds that
  across a failed send, and `initFaultReporting()` (root layout) drains what was
  left buffered when the app last stopped. **TWO NUMBERS come out and neither is
  reported alone**: `n` sums to occurrences, and `d` — set on a signature's first
  report each Eastern day — sums to install-days, which is as close to "how many
  phones" as a system with no identifier gets. Occurrences alone cannot tell one
  looping phone from a bug everybody has; install-days alone cannot tell a glitch
  from a storm. **The platform/version/tier splits move with INSTALL-DAYS**, so
  one looping phone cannot report whichever build it runs as the whole of a
  failure (`occPlatforms` is the exception, since platform is the dashboard's
  filter). **The message is redacted before it leaves AND again in the lambda** —
  emails, URLs to their host, paths to a basename, anything id-shaped, digit runs
  of 4+ — the second pass being the one that makes it true of the TABLE rather
  than of the builds we shipped; the digit rule is also what groups a retry loop
  into one signature. **A long token is an id only if it carries a digit**: the
  24+ character rule used to eat pure words too, and
  `RetryableMountingLayerException` (31 letters) reached the dashboard as
  `<id>: Unable to find viewState…`, blanking the one field a native crash row
  has to say what threw. Both copies of the rule say so; move them together.
  **A report from a DYING process is buffered, never sent** (`defer`, set by the
  uncaught-error hook for the crash row and its context row): an immediate
  send TAKES the count out of the buffer and restores it only on a failed
  response, and a process killed with the request in flight does neither, so
  the one report that mattered most was the one most likely to be lost. It
  goes out on the next launch. And **it must never route back into `logError`**, or a
  failing network turns one error into a loop. Rows expire after 120 days
  (`expiresAt`, TTL on the table): diagnostic, not a series. Read back under
  `faults` on the same report call; drawn by the dashboard's **Failures** tab,
  which ranks by breadth and keeps the two counters visibly apart.
- **A crash says WHERE the user was, as its own row.** A production crash is a
  tag and a message and nothing else — a release stack is bytecode offsets,
  React attaches no component stack to an infinite-update throw, and a signal
  on iOS is an offset into the binary — so "Maximum update depth exceeded" on
  three phones could not say on which screen. `src/lib/diagnostics/crumbs.ts`
  (pure + tested) is a trail of the last twelve NAMES the app chose, consecutive
  repeats collapsed: `launch`, `tab:journal`, `sheet:EntryForm` / `close:…`
  (the sheet's component name, read in `SheetView`), `bg` / `fg`,
  `hrv:running`, `health:found`. Never a value from the journal — a crumb says
  which form was open and nothing about what was typed into it, and
  `cleanCrumb` strips anything that is not a name. `breadcrumbs.ts` is the shell
  (flags MMKV, written on every crumb because the process this is for never
  gets to flush), and it keeps TWO trails: the live one, which a JS fatal takes,
  and the one the PREVIOUS session left, which a native crash drained on the
  next launch asks for by TIME (`trailCovers`; a Java crash is stamped at the
  instant) or by SESSION (a MetricKit crash is stamped with its collection
  window, so the row wears a leading `~`). A wrong context is worse than none,
  so a crash from two launches ago gets `unknown`. Every fatal files one extra
  fault row, `crash.where`, whose message is `<crash tag> @ crumb > crumb > …`
  (`formatWhere`, newest eight), NOT folded into the crash's own message: that
  would split one crash into a signature per path and lose the "3 phones" the
  crash row exists to say. The row is not fatal (no CRASH pill, no push), so
  the Failures tab ranks the CONTEXTS a crash happens in beside the crash.
  **A JavaScript fatal also says WHICH CODE**, as a third row, `crash.stack`
  (`diagnostics/stack.ts`, pure + tested): `uncaught.fatal via store @ emit <
  bump < armBreath`, the app's own function names nearest the throw first,
  React's frames and builtins dropped, and the React frames' MECHANISM kept as
  one word (`store` / `effect` / `layout` / `event`). Names only, never
  offsets. It reads the PROD renderer's frames (`getRootForUpdatedFiber` is the
  update-depth throw site there), pinned by a test against the shipped
  renderer file, so re-check the list on a React upgrade. An effect is an
  anonymous arrow and Hermes cannot name it, so an effect-driven loop reads
  `via effect @ unknown`; native crashes never get this row (their Error is
  built at drain time).
  **`metro.config.js` keeps function names through release minification**
  (`keep_fnames`) because the sheet crumb reads `type.name`, and a release
  bundle otherwise says `sheet:u`. The support dump prints the live trail as
  THIS SESSION.
- **The Dysautonomia Awareness giveaway is the ONE request carrying anything
  personal, and only because the user typed it in.** `<GiveawayCard/>`
  (`features/Giveaway.tsx`) sits under the Outlook on today's Journal until
  `GIVEAWAY_END`; an entry is a day in the window holding a trusted baseline OR
  training reading, capped at 10 (`lib/giveaway.ts`, pure + tested). Signing up
  POSTs `/ping/gvw/{install code}` with the address and the entry days plus
  each day's sensor letter, never a result. Unlike every ping it ANSWERS (200 /
  400 / 500), and the card says "You're signed up" only after a 200.
  `store/giveaway.ts` then re-sends only when the entry COUNT rises (one send
  per earning day, none past the cap), from a root-layout watcher. It ignores
  `__DEV__` and the exclusion switch (rows carry `dev` instead). Server side is
  `sls/lambdas/ping/giveaway.js`: one upserted row per lowercased address
  (`PK GIVEAWAY`), read ONLY through the authenticated `/master` API
  (`GIVEAWAY`, the dashboard's Giveaway tab), never the shared-key report. The
  lambda must be deployed before a build carrying the card ships.
- **An access code extends the trial, and it is the developer's to hand out.**
  Settings → Subscription carries a "Redeem a code" button above Restore purchase (hidden from a
  subscriber, for whom a code would be spent and change nothing) that stacks
  `<AccessCodeSheet/>` (`features/AccessCode.tsx`) over the sheet. It used to be
  an unlabelled long-press on the Subscription row; that gesture is gone. `redeemAccessCode` (`store/accessCode.ts`) POSTs
  `/ping/cde/{install code}` with the code and nothing else; like the giveaway
  it ANSWERS (200 `{ days }` / 409 already used / 404 no such code) and ignores
  `__DEV__` (a dev build is told what a code is worth without spending it). On a yes, `grantAccessDays`
  (`store/tier.ts`) pushes `accessGrantUntil` (flags MMKV, so it survives Clear
  all data and never rides an export) out by that many days ON TOP of whatever
  access is still running (`extendAccess` in `lib/tier.ts`, pure + tested), and
  the tier reads `'trial'` until it passes: nothing else in the app had to learn
  a new tier. While a grant is what holds access open (`hasAccessGrant` /
  `useAccessGrant`) the app does not sell: the founder offer defers
  (`codeAccess`), the plan tab under the nav bar is hidden, and ANY active
  code is SHOWN as Pro, whatever it is worth: green "Pro" on the Settings row
  and in the Subscription sheet, no Upgrade button, no countdown, no trial
  wording, "Code accepted. You have Pro." on redemption, and one quiet "Pro
  until <date>" line (`grantUntilText` in `lib/accessCode.ts`; none for a 999-day
  "forever" code). It used to take 180 days LEFT, which showed a paid one-month
  code as a "Free trial". Display only: the tier underneath is still
  `'trial'`, so the pings and anything asking "did this install pay" are
  unchanged. **A `days` code works ONCE (a `paid` code is the exception,
  below), and that is the SERVER's rule**: the first redemption stamps the row in one
  conditional write and every later attempt, from any phone, is answered "used",
  so a reinstall or a new phone needs a new code. `accessCodesUsed` on the phone
  only saves the request when a spent code is re-typed. With no install
  identifier the server cannot recognise the same phone asking again, so a
  redemption whose answer is lost in transit has spent the code and granted
  nothing; the remedy is another code. Codes are rows under `PK CODE`
  (`sls/lambdas/ping/codes.js`), created only through the authenticated
  `/master` API (`CODES` / `CODE_CREATE`; the web dashboard's Codes tab and the
  phone dashboard's Access codes view), and there is **no edit and no delete**:
  the grant lives on the phone once redeemed, so a revoke could only ever look
  like it did more than it does. `normalizeCode` and the lambda's `normCode`
  are the same rule; move both. **A code has a `kind`**: `days` (above; a row
  with no kind) or `promo`, which grants nothing and instead offers the $24.99
  year (`PROMO_YEARLY_SKU`, no longer sold anywhere else) straight from the code
  sheet. Entering a promo code only CHECKS it; the phone holds it
  (`promoCodeHeld`) and spends it with a second `purchased: true` call once
  `onNewPurchase` reports that SKU (`initAccessCodes`, retried on foreground),
  so a cancelled store sheet leaves it good. A days code can never be spent that
  way and a check can never spend a promo row (both are conditions on the
  write). JS only, so it ships OTA, but the lambda must be deployed first.
  **The third kind is `paid`: a code BOUGHT on the website** (autonomic.care/pro/,
  `landing/src/routes/(site)/pro/`, plans in `landing/src/lib/proCodes.ts`:
  1 month $10 / 30 days, 3 months $25 / 90, 1 year $60 / 365, one Stripe
  Checkout payment, nothing renews). It exists for people whose store cannot
  sell (see the billing-unavailable bullet), whose paywall opens that page.
  The `pay` function (`sls/lambdas/pay/`) creates the Checkout session, and
  either the Stripe webhook or the success page's poll (`GET /pay/code`)
  FULFILS it, once per session (a conditional `PAYSESSION` row is the single
  winner), creating the `CODE` row and emailing it through SES. A paid code is
  redeemable up to `maxUses` (5) times, for a reinstall or a new phone; its
  clock starts at the FIRST redemption (`expiresAt`, an ISO string because
  `expiresAt` is the table's TTL attribute and a number would delete the row),
  and every redemption grants only the whole days LEFT, through the same
  `{ days }` answer, so an older build redeems one unchanged. Out of uses or
  past its end it answers "used". Stripe keys live in the SSM SecureString
  `/autonomic/stripe` (unset = checkout answers 503), the sender in
  `CODE_FROM_EMAIL` (`donotreply@autonomic.care`, a domain verified in SES
  us-west-2; empty = no email, and the success page still shows the
  code). Both dashboards list paid codes with buyer email, plan, amount, uses
  and expiry. See `sls/README.md`.
- **Units are a DISPLAY preference; the journal never changes unit.**
  `settings.units` (Profile sheet, Imperial by default, never guessed from the
  region) is read through `src/lib/units.ts`. Stored values stay what they
  always were: water in litres, weight in pounds, height in inches, distance in
  miles, pressure in hPa. Conversion happens only at the edge, a stored value on
  its way to the screen or a typed one on its way in, so exports, scoring and
  the Insights sweep see one scale and flipping the setting rewrites nothing.
  The active system is AMBIENT (`getUnits()`, synced by the store inside
  `emit`), the way a locale is, so the type registry (`fieldLabel`, a field
  declared `unit: 'mi'`), the trends registry (`waterIntake`'s `unit` is a
  getter) and the report builders format without a parameter; components
  subscribe with `useUnits()`. A cache keyed only on `days` will not notice a
  change, which is why Progress's `buildArgs` lists `units`. **A glass in the
  water drawer is `CUP_L` (0.25 L) in both systems**: taps and steps move
  litres and the ounces are derived ("about 8 oz"), so a glass logged under one
  setting is the same glass under the other. New copy that names an amount goes
  through `fmtWater` / `fmtDist` / `fmtWeight` / `fmtHeight` / `fmtPressureGap`,
  never a literal unit.
- **A symptom's severity is OPTIONAL and has no default.** Every symptom
  type is stamped `rated` in `typesFor` (like `ends`, so custom symptoms get
  it with no migration; Twitching keeps its own select), which makes
  `entryFields` add a `severity` field (Mild / Moderate / Severe) before the
  note. `lib/symptomSeverity.ts` (pure + tested) is the ONE reader,
  `severityOf`: the field, Twitching's Minor/Severe, or an older import's
  note. Unanswered is UNKNOWN: never stored blank, never read as Mild. The
  card after a multi-select log puts a `SeverityPill` on each row (a chevron
  pill that stacks a small card with the three grades and Clear). The CSV
  export gives a graded symptom a "worst severity" column beside its count.
- **Types come in two layers.** Built-ins live in the `*_TYPES` maps in
  `src/lib/registry.ts` (add an icon in `src/components/Icon.tsx` when adding one).
  Users can also create their own activities, meds/supplements, symptoms and
  triggers at runtime: `src/lib/typeCatalog.ts` layers `state.customTypes` over the
  registry (`addCustomType` / `deleteType`; deleting a built-in hides it via
  `state.hiddenTypes`, only while unused — `typeInUse` guards). Custom defs are
  pure JSON (no summary/detail functions) so they survive export/import. UI code
  must resolve types through `typesFor(state, kind)`, never the raw registry maps.
  Deleting a type also drops it from the clean-day protocol
  (`lib/protocolTypes.ts`, run by `deleteType` and by `migrate`), because the
  protocol editor lists only types that exist.
- **The welcome wizard is three steps: Before you begin → Connect your data →
  Take your first HRV reading.** The first folds the disclaimer and the privacy
  promise into one scrolling view and carries NO acknowledge checkbox — the
  primary is labelled "I understand", so pressing it IS the acknowledgement and
  the same question is never asked twice. There is no logo splash and no About
  you step: a profile nobody has a reason to fill in yet is a form standing
  between a new user and their first reading, and every field of it is still in
  Settings.
- **The welcome wizard ends in an action, and the Journal holds the ask until
  it happens.** The last step of `src/features/Onboarding.tsx` is "Take your
  first HRV reading": the logo squiggle, one choice (which sensor, seeded by the
  HRV sheet's own `defaultSource`), and a primary that
  finishes the wizard and opens the capture over the LIVE Journal — the fade
  runs first, the sheet stack lives in the root layout, so the reading is never
  taken on top of an overlay that is about to disappear. It commits to a
  **baseline**, never training: paced breathing is a thing to graduate to.
  The sensor list IS the HRV picker's: `SourceRow`, `TierLabel` and `PickerRow`
  are the same components, so the strap row (and a linked Garmin) splits into a
  select target and a "Set up" link into its own card, with a red hairline and a
  check once chosen, and picking the strap with nothing paired detours into
  `DevicesScreen` and selects only once a strap is saved there — the same rule
  `HrvSetup.start` follows. Selecting a sensor and swapping the device behind it
  are different questions, and a row that only selects strands anyone who owns a
  second strap; `openCapture` / `sourceBlocker` /
  `defaultSource` are exported from `features/hrv/Setup.tsx` so the wizard and
  the setup sheet cannot open different cards for the same choice. Skipping is
  allowed and lands on `<BaselineWaitingCard/>` (`features/DaySummary.tsx`),
  which takes the Autonomic Outlook's whole slot — **no score is shown until
  there is a first reading** (`hasHrvReading` in `lib/hrvQuality.ts`, so an
  untrusted short import can't retire it). It wears the Outlook's own
  `GradientBorderCard` lit from the top RIGHT (`corner`), so it reads as the
  same object in the same slot and legibly not the score, and its three
  placeholder tiles are skeletons rather than checkboxes: the claim is "these
  are empty", not "here are your chores". No dismiss — it is the only route
  back, and it retires itself the moment a reading lands.
- **A back-dated write says so, in gold.** The Journal can be scrolled days
  back from the Calendar, but by the time a sheet is open the date header is
  long gone, so a save into last Tuesday looked exactly like logging right now.
  `isPastDay(dk)` (`lib/dates.ts` — day keys are ISO, so a string compare is a
  date compare) drives `<DaySaveButton/>` in `components/ui.tsx`: on today the
  ordinary red primary, on any earlier day the new `caution` Button variant
  (`CAUTION_GOLD` fill, `CAUTION_INK` label — white on gold is unreadable) with
  an alert mark and "Save for previous day". Every control that COMMITS into one
  day goes through it — entry + bike forms, the water drawer, bowel movements,
  the multi-select log picker ("Log 3 items for previous day"), day notes, the
  sleep-import confirm. Three deliberate exceptions: the live HRV/POTS captures
  save to the moment they happened and can never be back-dated; Delete stays
  red, since deleting is already the loud action; and settings-shaped saves (the
  profile, the water GOAL, the type catalog) are not day data. The sleep editor
  has no Save to re-dress — its fields write through on change — so it gets
  `<PastDayNotice/>`, the same warning as a line above the fields, and the log
  picker's copy drops "today" on a back-dated day ("Any triggers that day?",
  "you already logged this day").
- **All logged sections share one pattern**: a section lists the day's entries;
  "+ Add" opens a `TypePicker` (or the bespoke `ReadingPicker`, which also offers
  Live HRV) of registry types; choosing one stacks its `EntryForm` to capture
  fields. See `src/features/forms.tsx` and `src/features/JournalSections.tsx`.
- **An animation that runs FOREVER is native-driven, never Reanimated**
  (`useNativeLoop`, `src/components/nativeLoop.ts`). Reanimated (3 and 4 alike:
  4's synchronous-props fast path ships off) applies every frame as a full shadow-tree commit, even for
  opacity, and on Android each one is mounted on the UI thread a ScrollView is
  flinging on. The Journal stays mounted under every tab and sheet, so one
  ambient loop on it (the giveaway ribbon's bloom, the budget ember) made every
  scroll in the app stutter. Core `Animated` with `useNativeDriver` sets the
  view prop directly; opacity/transform only. Reanimated stays the tool for
  anything that finishes. **Reanimated is no longer patched.** 3.19 was
  (its commit hook re-applied the last props of every view it had EVER animated
  on every commit, and a ScrollView commits its offset as state on every scroll
  frame, so each fling frame re-mounted all of them; the patch took main-thread
  frames over budget during a fling from 354 to 41 of ~1,400 on a Galaxy S25
  Edge). Reanimated 4 does it upstream: `USE_COMMIT_HOOK_ONLY_FOR_REACT_COMMITS`
  (a static feature flag, on by default) returns early from the commit hook for
  any commit React did not make, which is the fling case exactly. **That number
  has not been re-measured on the S25 Edge since the patch came out**; if it
  regresses, the lever is Reanimated's static feature flags in package.json,
  not a new patch. Two v4 changes to remember: the default spring is now
  stiffness 900 / damping 120 / **mass 4**, so every spring here states all
  three (`LogPicker`'s layout spring gained `.mass(1)` for that reason), and
  `runOnJS(fn)(a)` is `scheduleOnRN(fn, a)` from react-native-worklets.
- **Sheets are bottom sheets that stack iOS-style** via `useSheets` /
  `src/components/Sheet.tsx` (`openSheet`, `closeSheet`, `closeAll`). A sheet
  whose content FITS does not scroll — content and viewport heights are measured
  and `scrollEnabled` follows, so the bounce on a card with nowhere to go is gone
  (on a live HRV reading it let the breathing rings be dragged off centre). The stack is
  one RN **Modal**, which paints above every sibling of `SheetProvider` — including
  `ToastProvider`, which wraps it. So **`toast()` is invisible from inside a
  sheet**: a failure path that only calls it looks to the user like the tap did
  nothing at all. Report failure inside the sheet's own content, or better, make
  the impossible option unavailable rather than tappable-then-refused.
- **Baseline and training HRV are two inputs to the day score, not one blend.**
  `SCORE_WEIGHTS` (`lib/scoring/day.ts`) carries `Baseline HRV` (25) and
  `Training HRV` (15); the old `HRV (RMSSD)` 70/30 blend let the unpaced reading
  move the day by about 8%. Total power, pNN50, VLF and LF peak stay
  TRAINING-ONLY: paced breathing is what makes them measurable, and a baseline's
  run far lower on the same bands. The baseline component is built from the day's
  FIRST trusted `hrv` reading by clock (later ones get a 30% say, for somebody
  who cannot do the paced breathing), and each reading is graded on `rmssdU`,
  then pulled halfway toward a PERSONAL grade once `PERSONAL_MIN_READINGS` (5)
  earlier days hold one (`scoring/baseline.ts`, first-of-day readings only,
  percent bands). **The personal half can only LOWER a grade**: a morning under
  your own usual is news, but blended both ways it graded a sustained crash
  against a median that had crashed with it (weeks at 18 ms read 'good') and
  halved a recovery's "better than day one". A bad stretch that has become the
  usual is still bad.
  **Training may lift the day at most ONE BAND above its baseline**
  (`TRAINING_LIFT_MAX`, 15): when a day has a baseline, `scoreSet` also scores
  it without the training-only components (`TRAINING_ONLY`) and holds the
  headline at that anchor + 15, reporting `trainingHeld` for the explain sheet.
  Paced breathing is designed to raise RMSSD and total power, the training bands
  sit almost on the baseline ones, and training brings 60 of the 110 weight, so a
  20 ms baseline followed by a paced session read as a Good day and users asked
  which number was their real baseline. Training may still pull the day DOWN
  freely. Confidence is unchanged. Shipped in 1.35 as a store build, not OTA,
  because it re-scores history.
  The first baseline's `avgHr` outranks the paced HR as the resting-HR fallback.
  **The budget's HRV input is the baseline reading too** (`buildEnvelope`):
  today's FIRST baseline RMSSD against each earlier day's first, on a PERCENT
  scale (10% under usual costs a 10% step, since RMSSD scales with the person),
  and it alone may reach 0.6 where every other input floors at 0.7. A later
  training reading can never move it. With no baseline to compare it falls back
  to the `Training HRV` component in ms, as before.
- **A pacemaker switches off heart-rate FLOOR grading, nothing else.**
  `profile.pacemaker` (Settings → Profile) rides every `ScoreContext` as
  `pacemaker`, and every context is built through `profileCtx(profile)` in
  `lib/scoring` so no call site can forget it. Its lower rate is a floor the
  heart cannot drop under, so a 70 bpm overnight low or resting rate is the
  device, not a system that never settled: `sleepGradeParts` stops demoting on
  the overnight low (the 110 bpm PEAK still costs a step, and the report's chart
  draws only that line, `PACED_OVERNIGHT_HR_BANDS`), `computeScores` gives a
  `restingHr` entry no grade, and `scoreSet` drops the Resting HR input from
  EVERY source (the HRV readings' average HR too), redistributing its weight.
  Resting HR is still shown everywhere, just uncoloured. It does not touch HRV,
  the nocturnal dip, strain or the budget.
- **A hand-set exertion line replaces the derived one, nothing else.**
  `profile.exertionBpm` (Settings → Profile, "I have my own exertion heart
  rate") rides every `ScoreContext` as `exertionBpm`, range-checked by
  `validExertionBpm` (`lib/exertion.ts`, 60-220 whole bpm; anything else is
  dropped by `migrate` and ignored by `profileCtx`). `exertionLine` returns it
  outright, ahead of resting + `LINE_ABOVE_RESTING`, and needs no history, so
  it is the line from the first day. Every caller now passes
  `profileCtx(profile)`; the two that passed `{}` (the load read in
  `store/budget.ts`, the alert row in `Reminders.tsx`) would otherwise have
  charged and described a different line from the strip. Stored days keep the
  line they were priced with (`DayLoad.lineBpm`), so a change reaches today
  and later, never history. The recovery line is untouched.
- **A CPAP raises the "interrupted" bar, nothing else.** `profile.cpap`
  (Settings → Profile, "I sleep with a CPAP") rides every `ScoreContext` as
  `cpap`. Mask adjustments are many short Awake blocks, and the import marks a
  night interrupted past 10 minutes awake (`INTERRUPTED_AWAKE_MIN`), which
  costs an 8h+ night TWO steps (great → ok: the ladder reaches great only
  uninterrupted, and 7h+ interrupted is ok). With the switch on, a staged night
  counts as interrupted only past `CPAP_INTERRUPTED_AWAKE_MIN` (45) awake.
  **`sleepInterruption(sleep, ctx)` (`lib/scoring/day.ts`) is the ONLY grading
  reader of the flag**: the sleep grade, the score-explain sheet, the downturn's
  sleep cause, the milestones' good-sleep day, the `sleep:interrupted` Insights
  factor, the sleep report's shared trait and the Journal card's note all go
  through it, and nothing may branch on `quality === 'interrupted'` for grading.
  A night with no trustworthy awake minutes (hand-logged, or a window edited
  away from its stages) keeps the flag as recorded. The record itself never
  changes: the Journal card's window line, the sleep report's night line, the
  import log and the CSV say what the watch recorded, and the grade line says
  why it did not count. Duration, overnight low and peak, weights and the
  budget are untouched. Default off, so nobody else's history moves, which is
  why it shipped by OTA where a global re-grade ships as a store build. Turning
  it on sends `use` letter `A`.
- **A DAY BAND'S IDENTITY IS ITS `key`, NEVER ITS LABEL, AND THE WORST ONE IS
  `severe`.** `SCORE_CATS` (`lib/scoring/day.ts`) is Excellent / Good /
  Moderate / Compromised / Bad / **Severe** at 85/70/55/40/25/0. It used to end
  in "Crash Day", and `short` was a LOGIC KEY as well as a display string: the
  pacing budget suppressed its number on `scoreCat(score).short === 'Crash'`,
  `budget/outcome` marked a day dipped the same way, the `badDays` trend row
  tested two words, and `OUTLOOK_GUIDE` / `TOMORROW` / `PRIOR_BY_GRADE` were all
  Records keyed on the words — so renaming a band on screen silently changed
  what the app DID. Every band now carries `key` (`DayKey`), the worst one is
  named once as `WORST_DAY_KEY`, and **nothing anywhere may branch on `label` or
  `short`.** The rename itself is about KIND of word: the day score reads
  absolute LEVEL only (nothing in `scoreCat` consults the user's own trend), so
  a stable low baseline was getting the same word as an acute collapse.
  **"Crash" is now the exclusive property of the DEVIATION path** —
  `detectDownturn`, the crash notification, `settings.crashAlert` and the
  landing site's "Crash warnings" — and none of it may be renamed. The worst
  band's Outlook copy lost "System in a crash state" (an event the number
  cannot see) and "seek care if symptoms warrant" (a computed score may not say
  that to anybody). `GRADE_LABEL`'s `concerning` is 'Severe' too, so the
  per-metric ladder and the day ladder share one vocabulary; that label shows on
  metric pills and in the CSV export's grade columns.
- **The BASELINE RMSSD band is recentered on the user's own decade, and the
  reference decade is the identity.** `sRMSSDu`'s shipped edges
  (34/27/22/17 ms) sit almost exactly on the healthy medians for 35-44
  (`lib/hrvNorms.ts`, Voss 2015), and RMSSD falls about half from 25-34 to
  55-64 — so the ladder quietly encoded one age group. A real 55F took 39 clean
  Apple Watch readings (0% artifacts on 34 of them, high confidence) with a
  median RMSSD of 14 ms, which is the 27th percentile of SCREENED-HEALTHY women
  her age, and scored the FLOOR grade of 10/100 on 14 of 23 days. Every edge is
  now multiplied by `normMedian('rmssd', age, sex)` over the SAME SEX's median
  at 35-44 (`rmssdBaselineScale` / `rmssdBaselineEdges` in `lib/scoring`).
  **At 35-44 the factor is exactly 1 and the ladder is byte-identical to what
  shipped** — for men, for women AND for the sex-averaged case — which is the
  whole justification for the shape and is pinned by
  `scoring/__tests__/baselineAge.test.ts`. Measured: 55-64F → 21.1/16.7/13.6/10.5,
  25-34F → 42.8/34.0/27.7/21.4, so **younger users are graded more strictly**,
  which is correct (30 ms is below a thirty-year-old's peer median).
  **The ratio must come from `normMedian`, never `hrvNorm`**, which ROUNDS for
  display — two rounded medians drift enough to break the identity above.
  **The gate:** no birthday ⇒ NO adjustment, byte-identical to today (the
  default, and where most installs are); a birthday under `NORM_MIN_AGE` ⇒ none
  (`normMedian` returns null and that is honoured); a birthday with Male/Female
  ⇒ sex-matched; **a birthday with a BLANK sex ⇒ still adjusts**, on the
  sex-averaged median at both ends of the ratio, because age is a -51% effect
  across the table where sex is about ±5% and the profile UI offers only Male or
  Female so blank is common. That decision is one named constant,
  `ADJUST_REQUIRES_SEX = false`. **Scope is BASELINE ONLY**: `sRMSSDs` (paced)
  is untouched, since the norms are spontaneous-breathing supine readings and
  paced breathing inflates RMSSD by design, and the day score's pNN50 / Total
  power / VLF / LF peak come from training readings only. `bandsFor('hrv',
  'rmssd', ctx)` and `rmssdUBands(ctx)` carry the same recentering into the
  reading card's band strip, the score-explain sheet and the widget tile, so a
  chart can never contradict the grade beside it; `BANDS.rmssdU` stays the
  unrecentered table for the metrics that MIX baseline and training readings
  (the trends registry's `rmssd` row, and so Progress) and therefore have no one
  scale. Age rides `ScoreContext.age`, built by `profileCtx` — the single funnel
  all ~40 call sites go through, so no call site can forget it. Lifting this
  also removed `NORM_MAX_AGE`'s reason to exist: the HRV reference card stopped
  at 54 ONLY because the healthy median itself graded red on absolute bands, and
  it now runs to 74, the top of the study's own decades. `personalBaselineCat` /
  `usualBaseline` are untouched, including the only-ever-lowers rule: that is a
  percent comparison against the user's own history and is a different question.
  **It RE-SCORES HISTORY, so it ships as a store build, not an OTA** — the call
  made for 1.35.
- **Reading scoring**: on render, `computeScores(r, ctx)` categorizes each scorable
  metric (great/good/ok/bad/crash|concerning, plus a `warning` blue zone) per the
  framework thresholds; rows tint their value via the score category and sparklines
  use grade-zone bands from `bandsFor`. Edit the `s*` helpers + `computeScores` in
  `src/lib/scoring/` to adjust. Thresholds are the product — the scoring framework
  is ported **verbatim** from the original web app.

- **The app runs under the UIScene life cycle, and a background launch only
  runs JavaScript because `modules/background-launch` starts it.** The iOS 27
  SDK (required for App Store uploads from April 2027) traps at launch on any
  app without a scene manifest, so Expo SDK 58's template starts React Native
  from `ExpoAppSceneDelegate.scene(_:willConnectTo:)` and NOWHERE else. When
  iOS launches a terminated app in the background — HealthKit background
  delivery, BGTaskScheduler, which is how every iOS pacing alert and
  background widget refresh happens — no scene connects, the React host is
  never created, and nothing fails or logs (expo/expo#52878, open, confirmed
  on a real device). The module's `ExpoAppDelegateSubscriber` waits 2 seconds
  and, if no scene has started React Native, starts the React HOST with no
  view (`RCTRootViewFactory.initializeReactHost`). That runs the bundle's
  top-level code, which is all the background path needs: `index.js` defines
  the pacing task and its HealthKit observers at bundle load, for the same
  reason on Android. No root component mounts; a scene that connects later
  reuses the host. Three things in it are load-bearing. **The bundle**: with
  expo-updates the launch bundle is chosen by `AppController`, so the host
  waits for it, or background JS would run the embedded bundle while the
  foreground runs the latest OTA. **The hand-back**: `AppController` has one
  delegate, and expo-updates' own handler only installs itself when IT calls
  `start()`; if a scene connects while a start we began is in flight, the
  answer is forwarded to that handler, or it holds a splash screen for ever.
  **The first link**: a host started this way has no launch URL, so
  `Linking.getInitialURL()` is null for the scene that connects later and its
  `url` event fires before anything is mounted to hear it — a widget tap would
  open the app and do nothing. The native side keeps that URL and
  `sceneLaunchURL()` hands it to the two consumers (`useCaptureDeepLink`, the
  Garmin device-select callback), which must only call it from mounted code.
  "No scene after a grace period" is the test on purpose:
  `applicationState` is `.background` inside `didFinishLaunching` even on an
  ordinary tap under scenes. The support dump's `launch` row says which way
  this launch went. **Written against the Expo and expo-updates source and
  compiled, never yet exercised by a real background launch**: kill the app,
  raise the heart rate, and a pacing alert has to arrive. Delete the module
  when Expo fixes it upstream. Related: nothing may cache the window size at
  module scope any more (a folding iPhone resizes the app between displays
  mid-session) — the tab and day slides read the live width.
- **The folding iPhone (iPhone Duo) gets its own navigation, decided from
  ENVIRONMENT facts, never a model check** — Apple ships no "is this a Duo" API
  on purpose. `modules/app-env/ios/FoldState.swift` reports the
  `UIHingeInteraction` status (only a device with a hinge ever reports one, so
  nil = not a foldable), the window's size classes (inner display = regular in
  both), the iOS 27.1 occlusion reserved regions and the safe area;
  `src/lib/fold.ts` (pure + tested) turns them into ONE `NavLayout`:
  `bar` (every other phone, Android, an older binary, and the OPEN phone in
  portrait), `rail` (CLOSED: the bar turned vertical and stood in the bottom of
  the trailing strip the outer display keeps clear beside the camera) or
  `sidebar` (OPEN in landscape: a column down the RIGHT edge with the three views, today's
  score and the pacing figure, content beside it). `src/store/fold.ts` is the
  shell and the hooks; `features/FoldNav.tsx` draws `RailBar` / `SideNav` from
  the tab layout's own tab list and press handler. Four consequences, each a
  hook so no call site works it out alone: tab scenes sit beside the sidebar
  by a MARGIN wrapper in `screenLayout` (so a scene's absolute children need
  not know); `Screen` and `Header` pad by `useContentInsets` (the strip); the
  floating pills read `usePillAnchor` (no bottom bar → they drop to the bottom
  of the content area); sheets read `useSheetFrame` (centred at
  `SHEET_MAX_W` on a wide window, kept out of the strip) and anything sized to
  the card reads its width there, not the window's. **The sidebar's score and
  pacing are the WIDGET PAYLOAD** (`getLastWidgetPayload` in `lib/widgets.ts`),
  never a build of their own, so the column, the home-screen widget and the
  wrist cannot disagree; a payload for another day reads as awaiting. The
  bottom bar's plan folder tab has no room on the rail and is not drawn there;
  the sidebar carries the same line (`usePlanStatus`). The inner display
  ignores the app's portrait lock, which is the only reason a landscape layout
  exists at all. Native build (the module), not OTA.
- **The runtime fingerprint is `strict`, deliberately** (`mobile/fingerprint.config.js`).
  SDK 58's default `balanced` preset hashes an autolinked native module by
  package name and version instead of by its files. The six modules under
  `mobile/modules/` are autolinked from the repo and have no version that
  moves, so an edit to their Swift or Kotlin would leave the fingerprint
  alone and the next OTA would reach binaries that do not contain it — the
  one mistake that crashes users at launch. `strict` is what every release
  to 1.40 shipped under, including its known cost: `version` in app.json is
  part of the fingerprint. **A native release strands the previous version's
  phones on `main`'s OTAs**; `release/<version>` branches publish from
  `eas-update.yml` too, so a JS-only fix cherry-picked to `release/1.40`
  still reaches 1.40.x binaries (JS and assets only there, and its app.json
  `version` must not move).

- **A local Android module MUST apply `expo-module-gradle-plugin`** (`plugins {
  id 'com.android.library'; id 'expo-module-gradle-plugin' }`, as
  `modules/app-env` and `modules/garmin-link` do). From Expo SDK 58 the module
  DSL's reified type lookups are rewritten by a Kotlin compiler plugin
  (`io.github.expo.pika`) that only that Gradle plugin applies. A module built
  the old way (`apply from: ExpoModulesCorePlugin.gradle` +
  `applyKotlinExpoModulesCorePlugin()`) COMPILES, and then throws "This
  function has a reified type parameter and thus can only be inlined at
  compilation time" out of `definition()` — at app launch, on every start,
  debug or release, because every module's definition is read as React Native
  comes up. It was caught only by launching the built APK; the Gradle build was
  green. `javap -c` on the module class is the quick check: no
  `reifiedOperationMarker` call may survive in it.
- **VisionCamera is loaded lazily, never at module scope**
  (`loadPpgModules()` in `lib/ppg/modules.ts`, called from inside functions).
  Importing VisionCamera 5 builds its camera device factory, which starts
  CameraX; `CameraView.tsx` is in the launch bundle, and the bundle also loads
  in headless background wake-ups, so an eager load opened the camera system
  on every process start. It now loads when a sensor choice is on screen.

## Running / testing

Toolchain (Expo SDK 58 / React Native 0.88 / React 19.3): **Node 22.13+ or 24**
(Node 20 no longer works), Xcode 27, minimum iOS **16.4**, Android compileSdk
37 / targetSdk 36 / minSdk 26, Kotlin 2.2, TypeScript 6. `ios/` and `android/`
are generated (`npx expo prebuild --clean`) and never edited by hand. There
are **no patch-package patches**: every local workaround is a config plugin
in `mobile/plugins/` or a module in `mobile/modules/`.

Native modules (Bluetooth + HealthKit) mean **Expo Go will not work** — you need a
development build.

```bash
cd mobile
npm run ios      # expo run:ios (dev build on a simulator/device)
npm start        # expo start --dev-client
npm test         # jest (scoring + HRV unit tests)
npm run lint     # eslint
```

Device builds ship via EAS — see `mobile/EAS_UPDATE.md` and the workflows in
`.github/workflows/` (`eas-build.yml`, `eas-update.yml`).

**Android release builds are minified.** `enableMinifyInReleaseBuilds` +
`enableShrinkResourcesInReleaseBuilds` are on in `expo-build-properties`, so R8
shrinks and obfuscates every release (dex 42 MB → 13 MB, 5 dex files → 2).
Consequences worth remembering: keep rules for anything reached by reflection,
from C++, **or by NAME from another process** live in the same
`extraProguardRules` block in `app.json` (libraries
that ship their own `consumerProguardFiles` need no entry — expo,
expo-modules-core, expo-updates, reanimated, svg, health-connect,
openiap-google). That third category is the one that does not look like a
minification problem: a Parcelable arriving in an Intent EXTRA is resolved by
its class-name string through our ClassLoader, so a renamed class throws
`BadParcelableException` inside the library's own `BroadcastReceiver`, on the
main thread, where no `catch` of ours can reach it. It is why
`com.garmin.android.connectiq.**` is kept — Garmin Connect answers the Connect
IQ SDK by broadcast, while the outbound AIDL call is name-independent (typed
`CREATOR`), so the device list worked and only the REPLY killed the app.
**A keep rule is a line in a build config no test exercises, so that one is
also checked at runtime**: `garminLinkIntact()` (`lib/garmin/receiver.ts`) asks
`modules/app-env`'s `missingClasses` whether the three Connect IQ parcelables
still resolve, and a `false` switches every Garmin surface off —
`garminDevices()` answers empty, `initGarminReceiver` declines to register for
the very broadcasts that would kill the process, and `usableBrands()` in
`WatchBrands.tsx` drops the brand so no setup card can be opened. It fails SAFE
in the other direction (an unreadable answer means "nothing missing"), because a
module that cannot answer must not be able to disable working hardware on a
hunch. It logs `garmin.obfuscated` once and the support dump carries a
`garmin link` row, since "the Garmin rows are just not there" is otherwise
indistinguishable from the feature never having shipped.
`plugins/withR8Memory.js` raises the Gradle heap because R8
OOMs at the template's 2 GB; release stack traces are obfuscated, but AGP embeds
the mapping in the AAB itself
(`BUNDLE-METADATA/com.android.tools.build.obfuscation/proguard.map`), so Play
deobfuscates crashes with no upload step. **A green build proves nothing here** —
a missing keep rule fails at
runtime, so launch the minified APK and exercise BLE / camera / Health Connect /
IAP / widgets / the Garmin setup card before shipping.
