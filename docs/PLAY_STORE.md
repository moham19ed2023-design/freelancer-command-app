# Google Play Console — draft answers (complete in console at submission)

These drafts must match the shipped AAB exactly. Re-verify every line
against the release artifact before submitting; do not submit from memory.

## Data safety section (Play Console)

- Does the app collect or share any user data? **No.** Purchases are
  processed entirely by Google Play; the app learns only owned/not-owned and
  the product id — never payment details. No purchase token is stored by
  the developer or sent to any server.
- All data is handled locally on-device; nothing is transmitted, sold, or
  shared with third parties. No analytics, ads, or third-party SDKs.
- Data processed on-devices only if the user exports it themselves
  (JSON/CSV to Downloads, or system print dialog) — that is user-initiated
  and leaves the app only to destinations the user chooses.
- Account creation: none. Account/data deletion: not applicable server-side;
  on-device deletion = uninstall app or clear app data (Android Settings).
- Auto Backup and device transfer are excluded (`data_extraction_rules.xml`):
  changing phones requires the in-app JSON export/import (see PRIVACY.md).

## Declarations

- Ads: **No ads.**
- In-app purchases: **Yes** — one-time lifetime unlock only
  (`com.freelancerledger.lifetime`). No subscriptions. Declare this in the
  Play Console pricing/products section at submission.
- Target audience: adults / business users (freelancers). Not designed for children.
- Content rating: complete the questionnaire in Console (expected:
  productivity/business app with no violent/sexual/gambling content;
  the Console-generated rating is authoritative).
- Government apps / financial features declarations: this app manages the
  user's own records (invoices/income tracking). It does not provide
  banking, payments processing, loans, or financial advice. Verify the
  exact financial-features declaration wording in Console at submission
  time — do NOT assert a category here that the Console does not offer.
- News / health / COVID sections: not applicable.

## Final listing copy (Task 7 identity, decided 2026-12-09)

- Title (ar): دفتر المستقل
- Title (en): Freelancer Ledger
- Short description (ar, ≤80 chars): عملاؤك ومشاريعك وفواتيرك ودخلك في مكان واحد — يعمل دون اتصال ودون حسابات.
- Short description (en, ≤80 chars): Clients, projects, invoices and income in one place. Fully offline.
- Full description draft (paste into Console, verify claims against the shipped build):

> دفتر المستقل هو تطبيق يعمل دون اتصال كلياً للمستقلّين: إدارة العملاء والمشاريع، إصدار عروض الأسعار والفواتير، وتتبّع الدخل بعملات متعددة مع حفظ سعر الصرف المستخدم لكل دفعة. تصدير PDF ونسخ احتياطي JSON وتقارير CSV بمبادرتك، وكل بياناتك تبقى على جهازك — بلا حسابات وبلا إعلانات. الخطة المجانية تتيح ٣ عملاء نشطين، ويمكن فتح كل المزايا بشراء مرة واحدة مدى الحياة عبر Google Play (دون أي اشتراك).

> Freelancer Ledger is a fully offline app for freelancers: manage clients and projects, issue quotes and invoices, and track multi-currency income with the exact exchange rate used for each payment. Export PDFs, JSON backups and CSV reports whenever you choose — your data stays on your device, with no accounts and no ads. The free plan allows 3 active clients; everything can be unlocked with a one-time lifetime purchase via Google Play (no subscription).

- In-app purchases declaration: **Yes — one-time lifetime unlock**
  (product `com.freelancerledger.lifetime`). No subscriptions, no ads.
  Purchases are processed by Google Play; the app never sees payment details.

## Privacy policy URL

Use the public GitHub URL of `PRIVACY.md` on the release branch
(`https://github.com/moham19ed2023-design/freelancer-command-app/blob/main/PRIVACY.md`)
after merging. Fill the developer contact email in PRIVACY.md first.

## Device spike checklist (BLOCKS release — must pass on a real phone)

- [ ] Install the CI-built APK/AAB-derived build from the release workflow
- [ ] First-run setup (Arabic RTL) completes; switching to English re-renders LTR
- [ ] Create client → project → quote → convert to invoice → record payment → invoice shows paid
- [ ] Print/PDF: system print dialog opens; "Save as PDF" produces a readable Arabic PDF
- [ ] Export JSON backup lands in Downloads; export each CSV (clients/projects/documents/payments)
- [ ] Import the JSON backup back (confirm dialog; prior data preserved in `fc1.bak`)
- [ ] Rotate device / kill & relaunch: data persists; back button behaves inside the app
- [ ] Airplane mode: whole flow works (offline claim)
- [ ] Edge-to-edge: bottom nav and inputs are not hidden under system bars (API 36 device/emulator)

Record device model, Android version, date, and result per row here before
requesting Play review.
