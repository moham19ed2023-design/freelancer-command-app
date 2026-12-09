/* Print-ready document HTML (Arabic RTL or English LTR). Uses WebView/Chromium shaping via system print.
   Programmatic PDF-file generation on device is unverified until the CI-APK spike (backlog item 2). */
(function () {
  "use strict";
  function esc(x) {
    return String(x == null ? "" : x)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function tr(state, key) {
    var lang = state && state.settings && state.settings.lang === "en" ? "en" : "ar";
    return (globalThis.T[lang] && globalThis.T[lang][key]) || key;
  }

  function documentPrintHtml(state, doc, payments) {
    var D = globalThis.FCDomain;
    var lang = state.settings.lang === "en" ? "en" : "ar";
    var dir = lang === "ar" ? "rtl" : "ltr";
    var client = (state.clients || []).find(function (c) { return c.id === doc.clientId; });
    var t = D.computeTotals(doc);
    var totalMinor = Number.isSafeInteger(doc.totalMinor) ? doc.totalMinor : t.totalMinor;
    var today = globalThis.FCState.todayISO();
    var status = D.derivedStatus(doc, payments || state.payments || [], today);
    var kindLabel = doc.kind === "quote" ? tr(state, "quote") : tr(state, "invoice");
    var rows = (doc.items || []).map(function (it) {
      var lt = D.lineTotalMinor(it.qty, it.unitPriceMinor);
      return "<tr><td>" + esc(it.desc) + "</td><td>" + esc(it.qty) + "</td><td>" +
        esc(D.formatMoney(it.unitPriceMinor, doc.currency, lang)) + "</td><td>" +
        esc(D.formatMoney(lt === null ? 0 : lt, doc.currency, lang)) + "</td></tr>";
    }).join("");

    var fromBits = [state.profile.businessName || state.profile.name, state.profile.email, state.profile.phone, state.profile.address, state.profile.taxId]
      .filter(Boolean).map(esc).join("<br>");

    return "<!doctype html><html lang=\"" + lang + "\" dir=\"" + dir + "\"><head><meta charset=\"utf-8\">" +
      "<title>" + esc(doc.number || kindLabel) + "</title><style>" +
      "body{font-family:sans-serif;margin:32px;color:#111}table{width:100%;border-collapse:collapse;margin:16px 0}" +
      "th,td{border:1px solid #999;padding:8px;text-align:start}th{background:#eee}.totals{text-align:end;line-height:1.9}" +
      ".head{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}.muted{color:#555}" +
      "@media print{body{margin:12mm}}</style></head><body>" +
      "<div class=\"head\"><div><h1>" + esc(kindLabel) + "</h1><div>" + esc(tr(state, "number")) + ": " + esc(doc.number) + "</div>" +
      "<div>" + esc(tr(state, "issueDate")) + ": " + esc(doc.issueDate || "") + "</div>" +
      (doc.dueDate ? "<div>" + esc(tr(state, "dueDate")) + ": " + esc(doc.dueDate) + "</div>" : "") +
      "<div>" + esc(tr(state, "status")) + ": " + esc(tr(state, status)) + "</div></div>" +
      "<div><strong>" + esc(tr(state, "from")) + "</strong><br>" + fromBits + "</div></div>" +
      "<p><strong>" + esc(tr(state, "billTo")) + "</strong><br>" + esc(client ? client.name : tr(state, "unknownClient")) +
      (client && client.email ? "<br>" + esc(client.email) : "") + (client && client.phone ? "<br>" + esc(client.phone) : "") + "</p>" +
      "<table><thead><tr><th>" + esc(tr(state, "description")) + "</th><th>" + esc(tr(state, "qty")) + "</th><th>" +
      esc(tr(state, "unitPrice")) + "</th><th>" + esc(tr(state, "total")) + "</th></tr></thead><tbody>" + rows + "</tbody></table>" +
      "<div class=\"totals\">" +
      "<div>" + esc(tr(state, "subtotal")) + ": " + esc(D.formatMoney(t.subtotalMinor, doc.currency, lang)) + "</div>" +
      (t.discountMinor > 0 ? "<div>" + esc(tr(state, "discount")) + ": -" + esc(D.formatMoney(t.discountMinor, doc.currency, lang)) + "</div>" : "") +
      (t.taxMinor > 0 ? "<div>" + esc(tr(state, "tax")) + ": " + esc(D.formatMoney(t.taxMinor, doc.currency, lang)) + "</div>" : "") +
      "<div><strong>" + esc(tr(state, "total")) + ": " + esc(D.formatMoney(totalMinor, doc.currency, lang)) + "</strong></div></div>" +
      (doc.notes ? "<p><strong>" + esc(tr(state, "terms")) + "</strong><br>" + esc(doc.notes).replace(/\n/g, "<br>") + "</p>" : "") +
      "<p class=\"muted\">" + esc(tr(state, "appName")) + "</p>" +
      "</body></html>";
  }

  globalThis.FCPdf = { documentPrintHtml: documentPrintHtml, esc: esc };
})();
