/* Node tests: load browser scripts in order, no DOM needed for core modules. */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const root = path.join(__dirname, "..");
function load(rel) {
  const code = fs.readFileSync(path.join(root, rel), "utf8");
  vm.runInThisContext(code, { filename: rel });
}
load("www/js/i18n.js");
load("www/js/domain.js");
load("www/js/state.js");
load("www/js/backup.js");
load("www/js/pdf.js");
load("www/js/ui.js");
load("www/js/main.js");

const D = globalThis.FCDomain;
const S = globalThis.FCState;
const B = globalThis.FCBackup;
const P = globalThis.FCPdf;
const UI = globalThis.FCUI;
assert.ok(D && S && B && P && UI, "core modules must register globals");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log("ok - " + name);
}

/* ---- i18n parity ---- */
test("i18n ar/en identical keys, arabic default keys present", () => {
  const ar = Object.keys(globalThis.T.ar).sort();
  const en = Object.keys(globalThis.T.en).sort();
  assert.deepStrictEqual(ar, en);
  for (const k of ["dashboard", "clients", "documents", "income", "settings", "save", "earnedThisMonth", "overdue"]) {
    assert.ok(globalThis.T.ar[k], "missing ar key " + k);
    assert.ok(globalThis.T.en[k], "missing en key " + k);
  }
});

/* ---- money ---- */
test("money exponent JPY=0 KWD=3 USD=2", () => {
  assert.strictEqual(D.exponent("JPY"), 0);
  assert.strictEqual(D.exponent("KWD"), 3);
  assert.strictEqual(D.exponent("USD"), 2);
  assert.strictEqual(D.exponent("EGP"), 2);
});

test("toMinor parses exact decimals and rejects excess precision", () => {
  assert.strictEqual(D.toMinor("150.50", "USD"), 15050);
  assert.strictEqual(D.toMinor("500", "JPY"), 500);
  assert.strictEqual(D.toMinor("1.234", "KWD"), 1234);
  assert.strictEqual(D.toMinor(".5", "USD"), 50);
  assert.strictEqual(D.toMinor("1.234", "USD"), null);
  assert.strictEqual(D.toMinor("-1", "USD"), null);
  assert.strictEqual(D.toMinor("1,00", "USD"), null);
  assert.strictEqual(D.toMinor("", "USD"), null);
});

test("fromMinor renders currency decimals", () => {
  assert.strictEqual(D.fromMinor(15050, "USD"), "150.50");
  assert.strictEqual(D.fromMinor(500, "JPY"), "500");
  assert.strictEqual(D.fromMinor(1234, "KWD"), "1.234");
  assert.strictEqual(D.fromMinor(5, "USD"), "0.05");
});

test("convertMinor uses manual rate with exact rational rounding", () => {
  // $100.00 at 50 EGP/USD -> EGP 5000.00
  assert.strictEqual(D.convertMinor(10000, "USD", "50", "EGP"), 500000);
  // JPY 10000 (no minor) at 0.34 EGP/JPY -> EGP 3400.00
  assert.strictEqual(D.convertMinor(10000, "JPY", "0.34", "EGP"), 340000);
  // rounding half up: 1 cent USD at 1.005 -> 1.005 cents -> 1? use 3 minor * 0.5 = 1.5 -> 2
  assert.strictEqual(D.convertMinor(3, "USD", "0.5", "USD"), 2);
  assert.strictEqual(D.convertMinor(100, "USD", "0", "EGP"), null);
  assert.strictEqual(D.convertMinor(100, "USD", "", "EGP"), null);
  assert.strictEqual(D.convertMinor(100, "USD", "abc", "EGP"), null);
});

test("same-currency conversion needs no rate lookup trickery", () => {
  assert.strictEqual(D.convertMinor(1234, "USD", "1", "USD"), 1234);
});

/* ---- document totals, status, balance ---- */
function sampleDoc() {
  return {
    id: "a".repeat(24), kind: "invoice", number: "INV-2026-0001", clientId: "b".repeat(24),
    projectId: null, status: "sent", issueDate: "2026-01-01", dueDate: "2026-01-10",
    currency: "USD", discountMinor: 100, taxRateBps: 1400,
    items: [{ desc: "Work", qty: "2", unitPriceMinor: 15050, lineTotalMinor: 999 }],
    notes: "", sourceQuoteId: null, totalMinor: 999999,
    createdAt: "", updatedAt: "",
  };
}

test("document totals recompute line/subtotal/tax/total ignoring tampered stored totals", () => {
  const t = D.computeTotals(sampleDoc());
  assert.strictEqual(t.subtotalMinor, 30100);
  assert.strictEqual(t.taxMinor, 4200); // (30100-100)*14%
  assert.strictEqual(t.totalMinor, 34200);
});

test("derived status: sent past due unpaid is overdue, partial stays overdue, full payment is paid", () => {
  const doc = sampleDoc(); // total 34200 after compute
  doc.totalMinor = 34200;
  const today = "2026-01-15";
  assert.strictEqual(D.derivedStatus(doc, [], today), "overdue");
  const part = [{ documentId: doc.id, amountMinor: 10000, currency: "USD" }];
  assert.strictEqual(D.derivedStatus(doc, part, today), "overdue");
  assert.strictEqual(D.balanceMinor(doc, part), 24200);
  const full = [{ documentId: doc.id, amountMinor: 34200, currency: "USD" }];
  assert.strictEqual(D.derivedStatus(doc, full, today), "paid");
  assert.strictEqual(D.derivedStatus(doc, [], "2026-01-05"), "sent");
});

test("monthly earned sums converted snapshots only for current base currency", () => {
  const pays = [
    { date: "2026-12-01", amountMinor: 10000, currency: "USD", convertedMinor: 500000, convertedCurrency: "EGP" },
    { date: "2026-12-20", amountMinor: 5000, currency: "EUR", convertedMinor: 999999, convertedCurrency: "USD" },
    { date: "2026-11-01", amountMinor: 10000, currency: "USD", convertedMinor: 111111, convertedCurrency: "EGP" },
  ];
  assert.strictEqual(D.monthlyEarned(pays, "2026-12", "EGP"), 500000);
  assert.strictEqual(D.monthlyEarned(pays, "2026-12", "USD"), 999999);
});

test("unpaid grouped by document currency using balances", () => {
  const d1 = sampleDoc(); d1.totalMinor = 34200;
  const d2 = sampleDoc(); d2.id = "c".repeat(24); d2.currency = "EUR"; d2.totalMinor = 10000; d2.dueDate = "2027-01-01";
  const d3 = sampleDoc(); d3.id = "d".repeat(24); d3.status = "draft"; d3.totalMinor = 777;
  const out = D.unpaidByCurrency([d1, d2, d3], [{ documentId: d1.id, amountMinor: 4200, currency: "USD" }], "2026-01-15");
  assert.deepStrictEqual(out, { USD: 30000, EUR: 10000 });
});

/* ---- entitlement + numbering ---- */
test("free limit counts non-archived clients only, unlocked bypasses", () => {
  const mk = (id, status) => ({ id: "x".repeat(23) + id, status });
  const st = { clients: [mk("1", "active"), mk("2", "active"), mk("3", "active"), mk("4", "archived")], entitlement: { unlocked: false, plan: null, expiresAt: null } };
  assert.strictEqual(D.canAddClient(st), false);
  st.clients[2].status = "archived"; // archiving one active client frees a slot
  assert.strictEqual(D.canAddClient(st), true);
  st.clients[2].status = "active";
  st.entitlement = { unlocked: true, plan: "lifetime", expiresAt: null };
  assert.strictEqual(D.canAddClient(st), true);
});

test("document numbering is sequential per kind per year", () => {
  const st = S.def();
  assert.strictEqual(D.allocateNumber(st, "invoice", "2026-03-01"), "INV-2026-0001");
  assert.strictEqual(D.allocateNumber(st, "invoice", "2026-09-01"), "INV-2026-0002");
  assert.strictEqual(D.allocateNumber(st, "quote", "2026-03-01"), "QTE-2026-0001");
  assert.strictEqual(D.allocateNumber(st, "invoice", "2027-01-01"), "INV-2027-0001");
});

/* ---- state norm / storage ---- */
test("norm repairs corrupt rows, coerces enums, preserves valid ids and snapshots", () => {
  const cid = "b".repeat(24);
  const st = S.norm({
    sv: 99,
    settings: { lang: "xx", baseCurrency: "egp", fxRatesManual: { USD: { rateToBase: "50", date: "2026-01-01" }, BADXXX: { rateToBase: "x", date: "" } } },
    clients: [
      { id: cid, name: "  Sara  ", status: "weird", email: "a@b.c" },
      { id: "short", name: "" },
      { id: cid, name: "Duplicate Id" },
    ],
    payments: [
      { id: "e".repeat(24), date: "2026-12-01", amountMinor: 10000, currency: "USD", fxRateToBase: "50", baseCurrency: "EGP", convertedMinor: 12345, note: "keep snapshot" },
      { id: "f".repeat(24), date: "not-a-date", amountMinor: 100, currency: "USD" },
      { id: "1".repeat(24), date: "2026-12-01", amountMinor: -5, currency: "USD" },
    ],
    documents: [Object.assign(sampleDoc(), { clientId: cid })],
  });
  assert.strictEqual(st.sv, 1);
  assert.strictEqual(st.settings.lang, "ar");
  assert.strictEqual(st.settings.baseCurrency, "EGP");
  assert.strictEqual(st.clients.length, 1);
  assert.strictEqual(st.clients[0].name, "Sara");
  assert.strictEqual(st.clients[0].status, "active");
  assert.strictEqual(st.payments.length, 1);
  assert.strictEqual(st.payments[0].convertedMinor, 12345); // snapshot preserved
  assert.strictEqual(st.documents[0].totalMinor, 34200); // recomputed
  assert.strictEqual(st.documents[0].items[0].lineTotalMinor, 30100);
});

test("corrupt storage falls back to defaults and preserves raw backup", () => {
  const mem = new Map();
  const storage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  storage.setItem(S.KEY, "{not json");
  const st = S.load(storage);
  assert.deepStrictEqual(st, S.def());
  assert.strictEqual(mem.get(S.KEY + ".bak"), "{not json");
});

test("todayISO uses local calendar date", () => {
  assert.strictEqual(S.todayISO(new Date(2026, 11, 9, 23, 30)), "2026-12-09");
  assert.strictEqual(S.isValidDateISO("2026-02-30"), false);
  assert.strictEqual(S.isValidDateISO("2026-02-28"), true);
});

/* ---- backup / csv ---- */
test("backup envelope round-trips through parse + norm preserving snapshot", () => {
  const st = S.def();
  st.settings.baseCurrency = "EGP";
  st.clients = [{ id: "b".repeat(24), name: "Sara", contactName: "", email: "", phone: "", notes: "", status: "active", createdAt: "", updatedAt: "" }];
  st.payments = [{ id: "e".repeat(24), date: "2026-12-01", clientId: "b".repeat(24), projectId: null, documentId: null, amountMinor: 10000, currency: "USD", fxRateToBase: "50", baseCurrency: "EGP", convertedCurrency: "EGP", convertedMinor: 500000, source: "Fiverr", note: "a,b", createdAt: "" }];
  const parsed = B.parseBackup(B.makeBackup(st, "2026-12-09T00:00:00.000Z"));
  const restored = S.norm(parsed);
  assert.strictEqual(restored.clients.length, 1);
  assert.strictEqual(restored.payments[0].convertedMinor, 500000);
  assert.throws(() => B.parseBackup(JSON.stringify({ app: "other", state: {} })));
  assert.throws(() => B.parseBackup("{broken"));
});

test("csv escaping handles commas quotes and newlines", () => {
  const csv = B.buildCsv([["Name", "Note"], ["Sara, A", 'say "hi"\nbye']]);
  assert.ok(csv.includes('"Sara, A"'));
  assert.ok(csv.includes('"say ""hi""\nbye"'));
  const paysCsv = B.paymentsCsv([{ id: "e".repeat(24), date: "2026-12-01", amountMinor: 10000, currency: "USD", fxRateToBase: "50", baseCurrency: "EGP", convertedMinor: 500000, convertedCurrency: "EGP", source: "Fiverr", note: "x" }]);
  assert.ok(paysCsv.includes("fxRateToBase"));
  assert.ok(paysCsv.includes("500000"));
});

/* ---- pdf / ui render (pure string builders) ---- */
test("pdf html is RTL arabic by default and escapes client names", () => {
  const st = S.def();
  st.settings.baseCurrency = "EGP";
  st.profile = { name: "Me", businessName: "Studio", email: "", phone: "", address: "", taxId: "" };
  st.clients = [{ id: "b".repeat(24), name: "<script>x</script>", contactName: "", email: "", phone: "", notes: "", status: "active", createdAt: "", updatedAt: "" }];
  const doc = Object.assign(sampleDoc(), { clientId: "b".repeat(24), totalMinor: 34200 });
  const html = P.documentPrintHtml(st, doc, []);
  assert.ok(html.includes('dir="rtl"'));
  assert.ok(html.includes("INV-2026-0001"));
  assert.ok(!html.includes("<script>x</script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("342.00") || html.includes("342"));
});

test("dashboard html shows earned month, overdue client and arabic labels", () => {
  const st = S.def();
  st.settings.baseCurrency = "EGP";
  st.clients = [{ id: "b".repeat(24), name: "OVERDUE_CLIENT", contactName: "", email: "", phone: "", notes: "", status: "active", createdAt: "", updatedAt: "" }];
  const doc = Object.assign(sampleDoc(), { clientId: "b".repeat(24), totalMinor: 34200 });
  st.documents = [doc];
  st.payments = [{ id: "e".repeat(24), date: S.todayISO(), clientId: null, projectId: null, documentId: null, amountMinor: 10000, currency: "USD", fxRateToBase: "50", baseCurrency: "EGP", convertedCurrency: "EGP", convertedMinor: 500000, source: "", note: "", createdAt: "" }];
  const html = UI.dashboardHtml(st);
  assert.ok(html.includes("OVERDUE_CLIENT"));
  assert.ok(html.includes(globalThis.T.ar.earnedThisMonth) || html.includes("هذا الشهر"));
  assert.ok(html.includes("5,000") || html.includes("5000"));
});

/* ---- main builders / routing (pure, DOM-free) ---- */
const APP = globalThis.FCApp;
test("parseRoute understands app hash routes and query", () => {
  assert.deepStrictEqual(APP.parseRoute("#/dashboard"), { name: "dashboard", id: null, query: {} });
  assert.deepStrictEqual(APP.parseRoute("#/clients/abc123/edit"), { name: "client-edit", id: "abc123", query: {} });
  assert.deepStrictEqual(APP.parseRoute("#/documents/new?kind=quote"), { name: "document-new", id: null, query: { kind: "quote" } });
  assert.deepStrictEqual(APP.parseRoute("#/documents?kind=invoice&status=overdue").query, { kind: "invoice", status: "overdue" });
  assert.deepStrictEqual(APP.parseRoute(""), { name: "dashboard", id: null, query: {} });
});

test("buildPayment snapshots manual FX and rejects missing rate / doc currency mismatch", () => {
  const st = S.def();
  st.settings.baseCurrency = "EGP";
  const docId = "d".repeat(24);
  st.documents = [Object.assign(sampleDoc(), { id: docId, currency: "USD", totalMinor: 34200 })];
  const noRate = APP.buildPayment(st, { date: "2026-12-01", amount: "100.00", currency: "USD", fxRateToBase: "", clientId: "", projectId: "", documentId: "", source: "Fiverr", note: "" });
  assert.strictEqual(noRate.ok, false);
  assert.strictEqual(noRate.error, "rateRequired");
  const ok = APP.buildPayment(st, { date: "2026-12-01", amount: "100.00", currency: "USD", fxRateToBase: "50", clientId: "", projectId: "", documentId: docId, source: "Fiverr", note: "" });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.payment.amountMinor, 10000);
  assert.strictEqual(ok.payment.convertedMinor, 500000);
  assert.strictEqual(ok.payment.convertedCurrency, "EGP");
  assert.strictEqual(ok.payment.clientId, sampleDoc().clientId);
  const mismatch = APP.buildPayment(st, { date: "2026-12-01", amount: "10", currency: "EUR", fxRateToBase: "54", clientId: "", projectId: "", documentId: docId, source: "", note: "" });
  assert.strictEqual(mismatch.ok, false);
  assert.strictEqual(mismatch.error, "amountInDocCurrency");
  const sameBase = APP.buildPayment(st, { date: "2026-12-01", amount: "250.5", currency: "EGP", fxRateToBase: "", clientId: "", projectId: "", documentId: "", source: "", note: "" });
  assert.strictEqual(sameBase.ok, true);
  assert.strictEqual(sameBase.payment.convertedMinor, 25050);
});

test("buildDocument allocates number on create, preserves on edit, computes totals", () => {
  const st = S.def();
  st.settings.baseCurrency = "EGP";
  const cid = "b".repeat(24);
  st.clients = [{ id: cid, name: "Sara", contactName: "", email: "", phone: "", notes: "", status: "active", createdAt: "", updatedAt: "" }];
  const bad = APP.buildDocument(st, { kind: "invoice", status: "draft", clientId: "", projectId: "", issueDate: "2026-12-01", dueDate: "", currency: "USD", discount: "", taxPercent: "", notes: "", items: [{ desc: "Work", qty: "1", price: "10" }] }, null);
  assert.strictEqual(bad.ok, false);
  const ok = APP.buildDocument(st, {
    kind: "invoice", status: "sent", clientId: cid, projectId: "", issueDate: "2026-12-01", dueDate: "2026-12-10",
    currency: "USD", discount: "1.00", taxPercent: "14", notes: "",
    items: [{ desc: "Work", qty: "2", price: "150.50" }, { desc: "", qty: "", price: "" }],
  }, null);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.document.number, "INV-2026-0001");
  assert.strictEqual(ok.document.totalMinor, 34200);
  assert.strictEqual(ok.document.items.length, 1);
  const edit = APP.buildDocument(st, {
    kind: "invoice", status: "sent", clientId: cid, projectId: "", issueDate: "2026-12-01", dueDate: "2026-12-10",
    currency: "USD", discount: "0", taxPercent: "0", notes: "", items: [{ desc: "Work", qty: "1", price: "10.00" }],
  }, ok.document);
  assert.strictEqual(edit.document.number, "INV-2026-0001");
  assert.strictEqual(edit.document.totalMinor, 1000);
});

test("buildClient trims and requires name", () => {
  const st = S.def();
  assert.strictEqual(APP.buildClient(st, { name: "  " }, null).ok, false);
  const ok = APP.buildClient(st, { name: "  Sara ", contactName: "", email: "", phone: "", notes: "", status: "active" }, null);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.client.name, "Sara");
  assert.ok(/^[a-f0-9]{24}$/.test(ok.client.id));
});

test("export bridge prefers native plugin and falls back to browser download", () => {
  let nativeArgs = null;
  let fallbackCalls = 0;
  const fakeNative = { saveText: (o) => { nativeArgs = o; return Promise.resolve({ uri: "content://dl/1" }); } };
  const r1 = APP.saveTextViaBridge(fakeNative, { filename: "x.csv", content: "a,b", mime: "text/csv" }, () => { fallbackCalls++; });
  assert.strictEqual(r1.method, "native");
  assert.deepStrictEqual(nativeArgs, { filename: "x.csv", content: "a,b", mime: "text/csv" });
  assert.strictEqual(fallbackCalls, 0);
  const r2 = APP.saveTextViaBridge(null, { filename: "x.csv", content: "a,b", mime: "text/csv" }, () => { fallbackCalls++; return "ok"; });
  assert.strictEqual(r2.method, "fallback");
  assert.strictEqual(fallbackCalls, 1);
  const r3 = APP.saveTextViaBridge({}, { filename: "x.csv", content: "", mime: "text/csv" }, () => { fallbackCalls++; });
  assert.strictEqual(r3.method, "fallback");
});

test("print bridge prefers native printHtml and falls back to iframe print", () => {
  let printArgs = null;
  let fallbackCalls = 0;
  const fakeNative = { printHtml: (o) => { printArgs = o; return Promise.resolve({}); } };
  const r1 = APP.printViaBridge(fakeNative, { html: "<p>x</p>", jobName: "INV-1" }, () => { fallbackCalls++; });
  assert.strictEqual(r1.method, "native");
  assert.deepStrictEqual(printArgs, { html: "<p>x</p>", jobName: "INV-1" });
  assert.strictEqual(fallbackCalls, 0);
  const r2 = APP.printViaBridge(null, { html: "<p>x</p>", jobName: "INV-1" }, () => { fallbackCalls++; });
  assert.strictEqual(r2.method, "fallback");
  assert.strictEqual(fallbackCalls, 1);
});

/* ---- Task 3 correctness regressions (Play-readiness plan) ---- */
test("derivedStatus: deleting sole payment un-pays invoice (stored paid flag ignored)", () => {
  const doc = sampleDoc(); doc.status = "paid"; doc.totalMinor = 34200;
  assert.strictEqual(D.derivedStatus(doc, [], "2026-01-05"), "sent");
  assert.strictEqual(D.derivedStatus(doc, [], "2026-01-15"), "overdue");
  const full = [{ documentId: doc.id, amountMinor: 34200, currency: "USD" }];
  assert.strictEqual(D.derivedStatus(doc, full, "2026-01-15"), "paid");
});

test("money exponent OMR/LYD/TND are 3-decimal currencies", () => {
  assert.strictEqual(D.exponent("OMR"), 3);
  assert.strictEqual(D.exponent("LYD"), 3);
  assert.strictEqual(D.exponent("TND"), 3);
  assert.strictEqual(D.toMinor("1.234", "OMR"), 1234);
  assert.strictEqual(D.toMinor("1.234", "TND"), 1234);
});

test("save surfaces storage failure instead of silently losing work", () => {
  const throwing = { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => {} };
  assert.throws(() => S.save(S.def(), throwing), /quota|storage/i);
});

test("settings language select marks current language selected", () => {
  const st = S.def(); st.settings.lang = "en"; st.settings.baseCurrency = "EGP";
  const html = UI.settingsHtml(st);
  assert.ok(html.includes('<option value="en" selected>'), "en option selected");
  assert.ok(!html.includes('<option value="ar" selected>'), "ar option not selected");
  const stAr = S.def(); stAr.settings.baseCurrency = "EGP";
  assert.ok(UI.settingsHtml(stAr).includes('<option value="ar" selected>'), "ar option selected by default");
});

test("v1 saved-state fixture loads through storage preserving snapshots", () => {
  const st = S.def(); st.settings.baseCurrency = "EGP";
  st.clients = [{ id: "b".repeat(24), name: "Sara", contactName: "", email: "", phone: "", notes: "", status: "active", createdAt: "", updatedAt: "" }];
  st.payments = [{ id: "e".repeat(24), date: "2026-12-01", clientId: null, projectId: null, documentId: null, amountMinor: 10000, currency: "USD", fxRateToBase: "50", baseCurrency: "EGP", convertedCurrency: "EGP", convertedMinor: 500000, source: "", note: "", createdAt: "" }];
  const mem = new Map([[S.KEY, JSON.stringify(st)]]);
  const storage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const loaded = S.load(storage);
  assert.strictEqual(loaded.sv, 1);
  assert.strictEqual(loaded.clients.length, 1);
  assert.strictEqual(loaded.payments[0].convertedMinor, 500000);
});

console.log("\n" + passed + " tests passed");
