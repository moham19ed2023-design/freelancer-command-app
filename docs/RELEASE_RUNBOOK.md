# Release Runbook

## Versioning (single source)

Edit only `android/version.properties`:

```
VERSION_CODE=2
VERSION_NAME=1.0.1
```

Rules: `VERSION_CODE` is a monotonically increasing integer (never reuse —
Play rejects duplicates and rollbacks need a *higher* code). `VERSION_NAME`
is the user-visible semver. Bump both in the same commit as a release.

## Upload keystore (user-owned, one-time)

Google Play uses Play App Signing: Google holds the app signing key; you
hold an *upload* key. Losing the upload key is recoverable via Play Console
support; losing it casually is still painful — back it up offline.

1. Generate once (on a trusted machine, never in this repo):
   `keytool -genkeypair -v -keystore release-upload.keystore -alias upload -keyalg RSA -keysize 2048 -validity 10000`
2. Base64-encode it and add GitHub repo secrets (Settings → Secrets →
   Actions): `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
   `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. All four are required
   together — CI (`tools/signing-preflight.sh`) fails the job naming any
   missing secret (values are never printed) instead of silently building
   an unsigned AAB. When all four are present, CI additionally verifies
   the AAB signature with `jarsigner -verify` before upload.
3. Back up the `.keystore` file offline (encrypted USB/paper passwords).
   Never commit it — `.gitignore` blocks `*.keystore`/`*.jks`.
4. In Play Console, enrol in Play App Signing with the upload certificate.

Without these secrets CI builds an **unsigned** AAB (workflow prints a
warning). Unsigned AABs cannot be uploaded to Google Play; they only prove
the release build compiles.

## Cutting a release

1. Bump `android/version.properties`; commit on `main` after review.
2. Tag `v<VERSION_NAME>` (e.g. `v1.0.1`) and push the tag. The release
   workflow rejects tag pushes that do not exactly match
   `v$VERSION_NAME` from `android/version.properties`, and inspects the
   built AAB (package id, versionCode, targetSdk ≥ 36, no INTERNET
   permission) with bundletool before uploading the artifact. Manual
   dispatch is only for unsigned dry-runs.
3. Download the `android-release-aab` artifact; signing is verified in CI
   (`jarsigner -verify`) whenever secrets are configured — a green
   signature step plus no unsigned warning is the proof. Still validate
   again at Play upload time.
4. Upload to Play Console → Internal testing first. Complete Data safety /
   content rating / target audience from `docs/PLAY_STORE.md` (Task 5).
5. Rollback = halt rollout + upload new build with higher `VERSION_CODE`.
   Never re-upload the same versionCode.

## Billing setup (one-time lifetime unlock)

Model decided 2026-12-09: **one-time lifetime purchase, no subscriptions.**
Product id: `com.freelancerledger.lifetime` (type: in-app product).

One-time Play Console steps (require the developer account — cannot be
automated from this repo):

1. Monetize → In-app products → create product `com.freelancerledger.lifetime`,
   set the price, activate it. (The Play purchase sheet shows the
   localized price; the app never hard-codes a price.)
2. Copy the app licensing public key (Monetize → setup) into
   `PLAY_PUBLIC_KEY_B64` in
   `android/app/src/main/java/com/freelancerledger/app/NativeBillingPlugin.java`
   and commit. This key is public — safe in git. Until it is pasted,
   signature verification accepts the BillingClient result (see plugin
   comment) — do not ship the paid release with it empty.
3. Add your test accounts as license testers, install a CI/internal build,
   and complete one real test purchase + restore on a second install.

In-app behavior: free plan = 3 active clients; the paywall offers the
lifetime purchase and Restore. A successful purchase (acknowledged within
the flow) unlocks locally as `{plan:"lifetime"}`; Restore re-checks
Google Play on launch and from Settings. No payment details ever reach
this app or any server (there is no server).

## Local checks that must be green before tagging

```bash
npm test
npm run build   # includes SDK >= 36 and release-workflow checks
```
