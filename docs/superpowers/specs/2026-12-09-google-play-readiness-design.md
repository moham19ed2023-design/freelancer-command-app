# Freelancer Command — Google Play Readiness Design

Date: 2026-12-09
Repo: https://github.com/moham19ed2023-design/freelancer-command-app
Local clone: `/data/data/com.termux/files/home/Workspace/freelancer-command-app`
Status: DRAFT — awaiting user approval before any product-code change (brainstorming hard gate).

> **Supersession note (2026-12-09):** the user later decided on a 24/7
> Cloud AI Agent (Option B). The "cloud sync out of scope" non-goal below
> is superseded for that scope by
> `2026-12-09-cloud-ai-agent-design.md` + plan
> `../plans/2026-12-09-cloud-ai-agent.md` (v2: user-owned cloud, no
> developer-operated backend — the centralized v1 model was rejected for
> one-time-purchase economics). The local-first core and Play readiness
> decisions in this document remain in force.

## Intent and why

Turn the existing offline Arabic/RTL freelancer MVP (clients, projects,
quotes/invoices, multi-currency income) into a large, production-quality
project that can be published on Google Play. The user handed over the
"how" to the agent team; product decisions that change what gets built are
listed as open decisions below, with recommendations.

Success = a signed App Bundle (AAB) built in CI, targeting an API level
Google Play accepts today, with a truthful privacy/data-safety story, store
listing assets, and a tested upgrade path that never loses user data.

## Verified current state

Evidence labels: [VERIFIED-SOURCE] read in the local clone / `gh` API,
[VERIFIED-WEB] official page fetched, [VERIFIED-LOCAL] command output in
this environment, [INFERENCE], [ASSUMPTION].

- Stack: Capacitor 6.2 + vanilla HTML/CSS/JS in `www/`, no bundler, no
  framework. `package.json` (`@capacitor/android ^6.2.0`). [VERIFIED-SOURCE]
- Android shell: `android/variables.gradle` minSdk 22, compileSdk 34,
  targetSdk 34; AGP 8.2.1 in `android/build.gradle`. [VERIFIED-SOURCE]
- Play blocker: since 2026-08-31 new apps must target API 36+
  (developer.android.com/google/play/requirements/target-sdk, fetched
  2026-12-09). [VERIFIED-WEB] Target 34 will be rejected for a new app.
- CI exists but only builds a *debug* APK:
  `.github/workflows/android.yml` runs `npm test`, static check,
  `npx cap sync android`, `assembleDebug`, uploads artifact. Last two runs
  succeeded (48295000146, 48297591912). [VERIFIED-SOURCE][VERIFIED-LOCAL via gh]
- No release signing config, no `bundleRelease`, no AAB artifact.
  `android/app/build.gradle` release block has `minifyEnabled false`.
  [VERIFIED-SOURCE]
- App id/name are explicitly temporary: README line 5,
  `com.freelancercommand.app`, "مدير أعمال المستقل". [VERIFIED-SOURCE]
- No LICENSE file, no repository topics. [VERIFIED-SOURCE via gh]
- Manifest requests `INTERNET` although `tools/build-check.js` forbids
  network URLs in `www/js` and the app is local-only. [VERIFIED-SOURCE]
- `android:allowBackup="true"` with no data-extraction rules; all data is
  `localStorage` key `fc1`. [VERIFIED-SOURCE]
- Data/domain core is strong and tested: exact BigInt money/FX snapshots,
  `norm()` repair + `fc1.bak` preservation, sequential numbering, derived
  overdue status, backup envelope + CSV. 25 Node tests pass locally
  (2026-12-09, `npm test`), build-check passes (138 i18n keys).
  [VERIFIED-SOURCE][VERIFIED-LOCAL]
- Free-plan hook is a dead end: 3-active-client limit, paywall screen, but
  "لا يوجد أي كود دفع بعد" (no payment code). [VERIFIED-SOURCE]
- Native bridge exists (`NativeFilesPlugin.java`: MediaStore Downloads +
  system print) but README itself says print/export inside WebView on a
  real device is *not yet verified*. [VERIFIED-SOURCE]
- Reference for comparison (read-only, not copied): PayTrack
  (`/data/local/tmp/opencode/oss-analysis/PayTrack`) — native Kotlin/
  Compose, targetSdk 36, minSdk 26, Room, native PDF, signed release CI.
  [VERIFIED-SOURCE] Its feature overlap proves the market pattern, not a
  reason to rewrite.

## Goals

1. Play-acceptable build: targetSdk/compileSdk ≥ 36, supported
   Capacitor/AGP/JDK combination proven by a green CI `bundleRelease`.
2. Release pipeline: signed AAB from GitHub Actions secrets only,
   versionCode/versionName from a single source, lint gate.
3. Truthful privacy story: offline claim must match manifest
   (remove INTERNET if unused) and backup behaviour.
4. No data loss on upgrade/import: schema fixtures, migration tests,
   corrupt-raw preservation kept and extended.
5. Production UX polish within the existing vanilla stack: accessibility,
   edge-to-edge safety on API 35+, dark-mode contrast, RTL checks.
6. Store pack: listing text ar/en, icon/screenshots/feature graphic,
   privacy policy, Data safety + content-rating answers, release runbook.

## Non-goals (v1.0 unless user decides otherwise)

- Cloud sync / accounts / multi-device (explicitly out of scope in README).
- Live FX rates, AI features, teams.
- Native Kotlin/Compose rewrite (see Approaches).
- Play Billing implementation in the same release as the SDK upgrade.

## Constraints

- Development device is a phone (Termux/Android 11); Android builds run in
  GitHub Actions only. No local `gradlew` build is promised. Local JDK is
  21 and Node 24 here, CI pins Node 20 / JDK 17 — CI is the source of truth.
- No secrets in the repo. Signing material lives only in GitHub Actions
  secrets and the Play Console upload key enrolment.
- Arabic/RTL first, English second; identical i18n keys enforced by tests.
- Money correctness is sacred: stored FX snapshots never recomputed.
- No commit/push/deploy without explicit user approval after review.

## Approaches considered

### A. Harden the proven Capacitor app (RECOMMENDED)

Keep `www/` vanilla + Capacitor, upgrade the Android toolchain to a
version that supports API 36 (exact Capacitor/AGP/JDK combo to be proven
by a CI spike — Context7 served Capacitor "main" docs targeting API 37,
which must NOT be copied blindly), fix known correctness bugs, add signed
AAB release workflow, privacy/store pack, UX hardening.

Trade-off: fastest path to Play with the tested domain core intact;
WebView print/export still needs a real-device spike; Capacitor ceiling
remains if native features grow later.

### B. Rewrite native Kotlin + Jetpack Compose (PayTrack-style)

Trade-off: best long-term Android fit (Room, WorkManager reminders,
native PDF, targetSdk 36 proven in PayTrack) but months of work, full
data-model rewrite and migration risk, discards 25 passing domain tests.
Rejected for v1.0; revisit after Play traction.

### C. Minimal bump only (targetSdk 36, keep debug pipeline)

Trade-off: might upload but still lacks signed AAB, privacy pack, store
assets and release gating — rejected as not actually Play-ready.

## Open decisions (user-owned, recommendations given)

1. Monetisation for v1.0 — RECOMMEND: ship fully free, remove/disable the
   paywall dead end in UI copy (keep `entitlement` field dormant).
   Billing (Play Billing) becomes its own later plan.
2. Final brand: app name (ar/en), package id, developer display name.
   RECOMMEND: decide before first Play upload; package id is permanent.
3. Signing: who holds the upload keystore, backed up where?
   RECOMMEND: generated once, stored in GitHub secrets + offline backup
   held by the user; enrol in Play App Signing.
4. Reminders/notifications for overdue invoices — in v1.0 or later?
   RECOMMEND: later; v1.0 ships dashboard overdue list only.

## Known correctness bugs found during study (fix first, TDD)

- Deleting the last payment of an invoice leaves stored status `paid`;
  `derivedStatus` trusts stored `paid` (`www/js/domain.js:137`), and
  delete-payment in `www/js/main.js` never recomputes it.
- `OMR` missing from 3-decimal exponents (`domain.js:5` has KWD/JOD/BHD/IQD
  but currencies list includes OMR) — [INFERENCE, verify against ISO 4217
  in the task test].
- `save()` swallows quota errors silently (`state.js:275`); user can lose
  work believing it saved. Needs a surfaced error path.
- CORRECTION (verified during Task 3): settings language select already
  marks the current language `selected` (`ui.js:135`); the initial study
  misread it. A regression test now pins the behaviour.
- Payment form cannot edit an existing payment (create-only path).

## Review focus (failure modes tests must pin)

1. Importing a backup or upgrading schema loses/corrupts existing data.
2. Changing base currency rewrites a past payment's converted snapshot.
3. Print/export silently no-ops on API 29+ scoped storage or API 36 WebView.
4. Edge-to-edge (API 35+) draws the bottom nav/inputs under system bars.
5. A user with >3 clients (data created before limits/imports) gets locked
   out or loses clients when the free limit is enforced.

## What is left to the builder

Exact Capacitor/AGP/JDK versions (CI spike decides), icon/splash artwork
generation, screenshot capture method, and Play Console questionnaire
wording — each is a task in the plan with its own verification step.
