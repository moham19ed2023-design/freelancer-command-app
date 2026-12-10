# Store assets

Final identity (decided 2026-12-09): **دفتر المستقل / Freelancer Ledger**,
package `com.freelancerledger.app`, brand green `#14663f`.

## Icon and feature graphic

- `icon-source.png` (1024×1024) and `icon-512.png` (512×512, Play upload size)
- `feature-graphic-1024x500.png` (1024×500)
- Android densities generated from the same artwork:
  `android/app/src/main/res/mipmap-*/ic_launcher*.png`,
  adaptive foregrounds (glyph in the 66dp safe zone over
  `#14663f` background), and brand splash screens (`drawable*/splash.png`).

Provenance: drawn deterministically in code (the hosted image model had
no available balance, and a code-native glyph is crisper at icon sizes).
Regenerate with:

```bash
npm i --no-save jimp
node tools/generate-store-assets.cjs
```

## Screenshots (412×915, real app UI)

Captured from the actual web app in Chromium (Playwright) served from
`www/`, seeded with demo data (Arabic client/studio names, one overdue
invoice `INV-2026-0001`, one USD payment) — no fabricated UI imagery:

- `screenshots/ar-01-dashboard.png` — الرئيسية: دخل الشهر، غير المحصّل، متأخر
- `screenshots/ar-02-clients.png` — العملاء
- `screenshots/ar-03-invoice.png` — تفاصيل فاتورة متأخرة (INV-2026-0001)
- `screenshots/ar-04-income.png` — الدخل
- `screenshots/ar-05-settings.png` — حالة الفتح + شراء مدى الحياة
- `screenshots/en-01-dashboard.png` — English dashboard (LTR)
- `screenshots/en-02-settings.png` — English settings

Before uploading, re-capture on the release build if the UI changes;
Play requires screenshots of the actual app, minimum dimension 320px.
