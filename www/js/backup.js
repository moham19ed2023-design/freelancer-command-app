/* Backup envelope (JSON) and CSV exports. Import parsing validates shape; state.norm() does deep repair. */
(function () {
  "use strict";
  var APP = "freelancer-command";
  var D = function () { return globalThis.FCDomain; };

  function makeBackup(state, exportedAt) {
    return JSON.stringify({
      app: APP,
      sv: (globalThis.FCState && globalThis.FCState.SCHEMA) || 1,
      exportedAt: exportedAt || new Date().toISOString(),
      state: state,
    }, null, 2);
  }

  function parseBackup(jsonText) {
    var obj;
    try { obj = JSON.parse(String(jsonText)); } catch (e) { throw new Error("invalid JSON"); }
    if (!obj || typeof obj !== "object" || obj.app !== APP || !obj.state || typeof obj.state !== "object") {
      throw new Error("unknown backup format");
    }
    return obj.state;
  }

  function buildCsv(rows) {
    var d = D();
    return rows.map(function (r) {
      return r.map(function (c) { return d ? d.csvEscape(c) : String(c == null ? "" : c); }).join(",");
    }).join("\n") + "\n";
  }

  function clientsCsv(clients) {
    var rows = [["id", "name", "contactName", "email", "phone", "status", "notes", "createdAt"]];
    (clients || []).forEach(function (c) { rows.push([c.id, c.name, c.contactName, c.email, c.phone, c.status, c.notes, c.createdAt]); });
    return buildCsv(rows);
  }

  function projectsCsv(projects) {
    var rows = [["id", "clientId", "name", "priceMinor", "currency", "deadline", "status", "notes"]];
    (projects || []).forEach(function (p) { rows.push([p.id, p.clientId, p.name, p.priceMinor == null ? "" : p.priceMinor, p.currency || "", p.deadline || "", p.status, p.notes]); });
    return buildCsv(rows);
  }

  function documentsCsv(documents, payments, todayISO) {
    var d = D();
    var rows = [["id", "kind", "number", "clientId", "projectId", "status", "issueDate", "dueDate", "currency", "subtotalMinor", "discountMinor", "taxRateBps", "taxMinor", "totalMinor", "items", "notes"]];
    (documents || []).forEach(function (doc) {
      var t = d.computeTotals(doc);
      var status = payments ? d.derivedStatus(doc, payments, todayISO || "") : doc.status;
      var itemsText = (doc.items || []).map(function (it) { return String(it.desc) + " x" + String(it.qty) + " @" + String(it.unitPriceMinor); }).join("; ");
      rows.push([doc.id, doc.kind, doc.number, doc.clientId, doc.projectId || "", status, doc.issueDate, doc.dueDate || "", doc.currency,
        t.subtotalMinor, t.discountMinor, doc.taxRateBps, t.taxMinor, t.totalMinor, itemsText, doc.notes]);
    });
    return buildCsv(rows);
  }

  function paymentsCsv(payments) {
    var rows = [["id", "date", "clientId", "projectId", "documentId", "amountMinor", "currency", "fxRateToBase", "baseCurrency", "convertedCurrency", "convertedMinor", "source", "note"]];
    (payments || []).forEach(function (p) {
      rows.push([p.id, p.date, p.clientId || "", p.projectId || "", p.documentId || "", p.amountMinor, p.currency, p.fxRateToBase, p.baseCurrency, p.convertedCurrency, p.convertedMinor, p.source, p.note]);
    });
    return buildCsv(rows);
  }

  globalThis.FCBackup = {
    APP: APP, makeBackup: makeBackup, parseBackup: parseBackup, buildCsv: buildCsv,
    clientsCsv: clientsCsv, projectsCsv: projectsCsv, documentsCsv: documentsCsv, paymentsCsv: paymentsCsv,
  };
})();
