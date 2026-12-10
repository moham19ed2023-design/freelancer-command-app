# Google Play Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Freelancer Command v1.0 as a signed, API-36-targeting AAB on Google Play without losing existing user data.

**Architecture:** Keep the proven offline vanilla `www/` app + Capacitor shell; upgrade the Android toolchain until CI proves `bundleRelease`; harden signing/privacy/release pipeline; polish UX/accessibility in place. One task per independently reviewable deliverable, sequential, each ending green.

**Tech Stack:** Capacitor (version decided by Task 1 spike), vanilla JS/CSS, Node tests (`tests/run.js`), GitHub Actions, Android Gradle Plugin, Play App Signing.

**Spec:** `docs/superpowers/specs/2026-12-09-google-play-readiness-design.md`

## Global Constraints

- Arabic/RTL first; `ar`/`en` i18n keys identical (enforced by `tools/build-check.js`).
- Money/FX: stored payment snapshots (`convertedMinor`, `fxRateToBase`) are never recomputed; base-currency change never alters past payments.
- No network calls, analytics, accounts, or secrets in `www/`; no keys in the repo tree.
- No local Android build is promised (phone dev); GitHub Actions is the build source of truth.
- Every task: `npm test` + `npm run build` green before commit; Android tasks additionally green in CI.
- Never commit/push to `main` without reviewer acceptance + explicit user approval. Work on `feat/play-readiness` branch, PR per phase.
- User-owned decisions pending (spec §Open decisions): v1.0 monetisation, final brand/package id, upload-key holder. Tasks 4 and 7 are blocked until decided; all other tasks proceed.

## Review Focus

- Backup import / schema upgrade corrupts or loses data → Task 3 fixtures pin `fc1.bak` preservation and round-trip.
- Base-currency change rewrites past FX snapshots → Task 3 test pins snapshot immutability (existing test at `tests/run.js` "monthly earned…" extended).
- Print/export no-ops on real WebView (API 29+ scoped storage; API 36) → Task 5 device spike checklist must pass before release.
- Edge-to-edge on API 35+ obscures bottom nav/inputs → Task 6 safe-area handling + screenshot check.
- Free-limit lockout for users with >3 existing clients → Task 4 resolves before any enforcement ships.

---

### Task 1: Toolchain spike — prove an API-36-capable build in CI

**Files:**
- Modify (after spike): `package.json`, `package-lock.json`, `android/variables.gradle`, `android/build.gradle`, `android/gradle/wrapper/gradle-wrapper.properties`, `.github/workflows/android.yml`
- Create: `docs/TOOLCHAIN.md` (chosen versions + evidence links)

**Interfaces:**
- Consumes: Context7 Capacitor/Android docs fetched at implementation time (re-resolve then; do not copy "main"/API-37 template values blindly).
- Produces: `compileSdkVersion >= 36`, `targetSdkVersion >= 36` in `android/variables.gradle`; CI job that builds `assembleDebug` on a throwaway spike branch.

- [ ] **Step 1:** On branch `spike/api36`, try the smallest Capacitor upgrade that supports compileSdk 36 (check release notes via Context7 first). Record candidate in `docs/TOOLCHAIN.md`.
- [ ] **Step 2:** Push spike branch; run Actions. Expected: FAILURE on current Capacitor 6 / AGP 8.2.1 with SDK 36 (documents the blocker), then iterate versions until `assembleDebug` succeeds.
- [ ] **Step 3:** Verify edge-to-edge behaviour changes for API 35+ are noted (system bars) for Task 6; verify 16 KB page-size requirement status for the chosen AGP via official docs and note conclusion in `docs/TOOLCHAIN.md`.
- [ ] **Step 4:** Decide `minSdkVersion`: keep 22 only if the chosen Capacitor/AGP supports it; otherwise raise (document device-loss trade-off; PayTrack reference uses 26).
- [ ] **Step 5:** Merge spike results into `main` plan only after user approves the version set. Run: `npm test` locally. Expected: 25 passed (unchanged `www/`).

### Task 2: Release pipeline — signed AAB from CI secrets

**Files:**
- Modify: `android/app/build.gradle` (signingConfigs from env vars, `minifyEnabled true`, `shrinkResources true`, version from `version.properties`), `android/version.properties` (Create), `android/app/proguard-rules.pro`, `.github/workflows/android.yml` (new `release-aab` job, tag-triggered), `.gitignore` (keystore/properties exclusions)
- Create: `docs/RELEASE_RUNBOOK.md`

**Interfaces:**
- Consumes: GitHub secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEY_ALIAS`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_PASSWORD` (user creates; never print values).
- Produces: artifact `app-release.aab`; `versionCode`/`versionName` read from `android/version.properties`; mapping file retained as CI artifact.

- [ ] **Step 1:** Write failing check: extend `tools/build-check.js` to require `version.properties`, AAB job name, and no `assembleDebug`-only release path. Run `npm run build`. Expected: FAIL listing missing release config.
- [ ] **Step 2:** Implement signing config reading env vars with a debug fallback that fails loudly in release; bump `proguard-rules.pro` to keep `com.freelancercommand.app.NativeFilesPlugin` and Capacitor bridge classes.
- [ ] **Step 3:** Add tag-triggered workflow job: setup JDK per Task 1, `npm ci`, `npm test`, `npm run build`, `npx cap sync android`, `./gradlew bundleRelease`, upload AAB + mapping.
- [ ] **Step 4:** Dry-run on a pre-release tag. Expected: AAB artifact present; `aapt`/bundletool inspection in CI logs shows package id, versionCode, targetSdk ≥ 36.
- [ ] **Step 5:** Write `docs/RELEASE_RUNBOOK.md`: secret creation, Play App Signing enrolment, version bump procedure, rollback (new versionCode, never reuse).

### Task 3: Correctness fixes (TDD, existing Node harness)

**Files:**
- Modify: `www/js/domain.js`, `www/js/state.js`, `www/js/main.js`, `www/js/ui.js`, `tests/run.js`
- Interfaces (unchanged signatures): `FCDomain.derivedStatus(doc, payments, todayISO)`, `FCDomain.exponent(cur)`, `FCState.save(state, storage)`, `FCUI.settingsHtml(state)`

- [ ] **Step 1: Failing tests first** in `tests/run.js`:
  - payment-deletion: invoice `paid` with its sole payment removed → `derivedStatus` returns `sent`/`overdue`, not `paid`.
  - `exponent("OMR") === 3` (verify ISO 4217 minor unit in the task before asserting).
  - `save()` to a throwing storage surfaces failure (returns/throws a detectable result) instead of silent success.
  - settings language select renders current `en` as selected.
  Run `npm test`. Expected: new tests FAIL, old 25 pass.
- [ ] **Step 2:** Minimal fixes: `derivedStatus` derives `paid` from payments-vs-total (stored `paid` only honoured when still covered); add OMR exponent; `save()` reports quota failure and `main.js persist()` shows the existing toast/error path; fix `selected` in settings language select.
- [ ] **Step 3:** Run `npm test` + `npm run build`. Expected: all pass, i18n parity intact.
- [ ] **Step 4:** Add schema-upgrade fixture: a v1 saved-state JSON string loads through `load()`/`norm()` unchanged in money snapshots (regression pin for all later schema work).

### Task 4: Monetisation decision gate (BLOCKED on user decision 1)

**Files:**
- Modify: `www/js/ui.js` (paywall/settings copy), `www/js/i18n.js` (both locales), `README.md`

- [ ] **Step 1:** If decision = free v1.0: remove paywall dead end (no locked screen reachable), keep `entitlement` dormant, state "free" truthfully in README/store copy. Failing test first: no route renders paywall text.
- [ ] **Step 2:** If decision = billing: stop; Play Billing is a separate plan (products, purchase/restore, entitlement verification) — do not improvise in this plan.
- [ ] **Step 3:** Run tests; verify a user with >3 clients imported from backup is never locked out of existing data (Review Focus #5 test).

### Task 5: Privacy & Play policy pack

**Files:**
- Modify: `android/app/src/main/AndroidManifest.xml` (remove `INTERNET` if Task 1 spike proves unused; `android:allowBackup` + `dataExtractionRules` for the `fc1` store), `android/app/src/main/res/xml/data_extraction_rules.xml` (Create)
- Create: `PRIVACY.md`, `docs/PLAY_STORE.md` (Data safety draft, content rating, target audience, ads declaration = none, account-deletion = no accounts)

**Interfaces:**
- Produces: manifest permissions list = empty (or justified), backup rules consistent with "user-controlled JSON export only".

- [ ] **Step 1:** Extend `tools/build-check.js`: fail on `INTERNET` permission, fail if backup rules file missing. Run it. Expected: FAIL on current manifest.
- [ ] **Step 2:** Remove `INTERNET`; set backup/extraction rules (exclude WebView storage from Auto Backup unless user decision says include); re-run CI debug build. Expected: green — proves offline claim.
- [ ] **Step 3:** Write `PRIVACY.md` (local-only, no collection/sharing, exports user-initiated) and `docs/PLAY_STORE.md` questionnaire drafts matching it exactly.
- [ ] **Step 4:** Device spike checklist executed by user on real phone: install CI APK → create client/invoice → print-to-PDF via system dialog → export JSON/CSV to Downloads → import back. Record results in `docs/PLAY_STORE.md`. Release blocked until checked.

### Task 6: UX/accessibility hardening (ui-ux-pro-max priorities 1–2, 5–9)

**Files:**
- Modify: `www/css/app.css`, `www/js/ui.js`, `www/index.html` (focus styles, safe-area padding, labels)

- [ ] **Step 1:** Failing checks in `tools/build-check.js`: CSS contains `:focus-visible`, chips/buttons ≥44px target (audit `.chip`/`.btn.small` 40px), icon-only `×` buttons carry `aria-label`, search input labelled, bottom nav uses `env(safe-area-inset-*)` top+bottom for API 35+ edge-to-edge.
- [ ] **Step 2:** Implement: visible focus ring, raise small targets to 44px, `aria-label`s (new i18n keys both locales), error text near fields stays + becomes `role="alert"` summary, dark-mode contrast tokens verified ≥4.5:1 for body text.
- [ ] **Step 3:** RTL pass: `dir=rtl/ltr` switching already in `main.js render()`; verify back-links/icons mirror correctly in screenshots (Task 7 capture).
- [ ] **Step 4:** Run tests/build-check; capture ar/en screenshots at 360px width for PR description.

### Task 7: Brand & store assets (BLOCKED on user decision 2)

**Files:**
- Modify (only after decision): `capacitor.config.json` (`appId`, `appName`), `android/app/src/main/res/values/strings.xml`, `www/js/i18n.js` appName strings, icons under `android/app/src/main/res/mipmap-*` / `drawable*`
- Create: `docs/store-assets/` (512px icon, 1024×500 feature graphic, phone screenshots ar/en per Play specs verified at capture time)

- [ ] **Step 1:** Generate original icon artwork (imagegen skill) at required densities; verify adaptive icon foreground/background XML still valid.
- [ ] **Step 2:** Capture screenshots from CI-built APK on emulator/device; check text legibility, no placeholder data, correct locale.
- [ ] **Step 3:** Write listing copy (short/full description ar+en) into `docs/PLAY_STORE.md`; confirm it makes no claims the app cannot do (no billing/sync/notifications unless shipped).
- [ ] **Step 4:** Final brand sweep: `grep -rn "freelancercommand"` shows only intentional matches; README temporary-name caveat removed.

### Task 8: Launch gate & rollout

**Files:**
- Modify: `README.md` (verification status), `docs/RELEASE_RUNBOOK.md` (rollout steps)

- [ ] **Step 1:** Full gate on release candidate: `npm test`, `npm run build`, CI `lintRelease` + `bundleRelease` green, AAB inspected (targetSdk ≥36, version, no INTERNET).
- [ ] **Step 2:** Independent read-only review of diff + gate output (separate reviewer; no self-approval).
- [ ] **Step 3:** User uploads AAB to Play Console internal → closed testing; fill Data safety/content rating from `docs/PLAY_STORE.md`; request review only after device spike (Task 5 Step 4) is signed off.
- [ ] **Step 4:** Record release in README (version, date, run link); announce next-version backlog (billing, reminders, encrypted backup, native rewrite evaluation).

## Self-review notes

- Spec coverage: Goals 1–6 map to Tasks 1–8 respectively; open decisions gate Tasks 4 and 7 explicitly.
- No task requires a local Android build; every Android claim is CI- or device-verified.
- Known bugs from the study are Task 3, tested before fixed (TDD).
- Deliberately NOT adopted: PayTrack code/assets (pattern reference only), ui-ux-pro-max generic indigo/Archivo palette (conflicts with existing brand + Arabic system-font needs; keep green tokens, fix contrast/focus instead), Capacitor "main" API-37 template values (unverified for this app).
