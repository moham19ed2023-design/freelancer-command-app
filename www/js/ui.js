/* Freelancer Command UI: pure HTML string builders (no DOM access) so Node tests can render them. */
(function () {
  "use strict";
  function esc(x) {
    return String(x == null ? "" : x)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function lang(state) { return state && state.settings && state.settings.lang === "en" ? "en" : "ar"; }
  function t(state, key) { return (globalThis.T[lang(state)] && globalThis.T[lang(state)][key]) || key; }
  function D() { return globalThis.FCDomain; }
  function S() { return globalThis.FCState; }
  function today(state) { return S().todayISO(); }
  function clientById(state, id) { return (state.clients || []).find(function (c) { return c.id === id; }); }
  function projectById(state, id) { return (state.projects || []).find(function (p) { return p.id === id; }); }
  function clientName(state, id) { var c = clientById(state, id); return c ? c.name : t(state, "unknownClient"); }
  function money(state, minor, cur) { return D().formatMoney(minor, cur, lang(state)); }
  function byNewest(a, b) { return String(b.date || b.issueDate || b.createdAt || "").localeCompare(String(a.date || a.issueDate || a.createdAt || "")); }

  function currencyOptions(selected) {
    var cur = D().CURRENCIES;
    var list = cur.slice();
    if (selected && list.indexOf(selected) < 0) list.unshift(selected);
    return list.map(function (c) {
      return "<option value=\"" + esc(c) + "\"" + (c === selected ? " selected" : "") + ">" + esc(c) + "</option>";
    }).join("");
  }
  function clientOptions(state, selected, allowEmpty) {
    var opts = allowEmpty ? "<option value=\"\">—</option>" : "";
    (state.clients || []).forEach(function (c) {
      opts += "<option value=\"" + esc(c.id) + "\"" + (c.id === selected ? " selected" : "") + ">" + esc(c.name) + "</option>";
    });
    return opts;
  }
  function projectOptions(state, selected) {
    var opts = "<option value=\"\">—</option>";
    (state.projects || []).forEach(function (p) {
      opts += "<option value=\"" + esc(p.id) + "\"" + (p.id === selected ? " selected" : "") + ">" +
        esc(p.name) + " · " + esc(clientName(state, p.clientId)) + "</option>";
    });
    return opts;
  }
  function documentOptions(state, selected) {
    var opts = "<option value=\"\">—</option>";
    (state.documents || []).filter(function (d) {
      var st = D().derivedStatus(d, state.payments || [], today(state));
      return d.kind === "invoice" && st !== "paid" && st !== "cancelled";
    })
      .forEach(function (d) {
        opts += "<option value=\"" + esc(d.id) + "\"" + (d.id === selected ? " selected" : "") + ">" +
          esc(d.number || t(state, "invoice")) + " · " + esc(clientName(state, d.clientId)) + "</option>";
      });
    return opts;
  }
  function field(label, inner) {
    return "<label class=\"field\"><span>" + esc(label) + "</span>" + inner + "</label>";
  }
  function textInput(name, value, attrs) {
    return "<input name=\"" + esc(name) + "\" value=\"" + esc(value || "") + "\" " + (attrs || "") + ">";
  }
  function errorBox(error) {
    return error ? "<div class=\"alert error\" role=\"alert\">" + esc(error) + "</div>" : "";
  }
  function statusPill(state, status) {
    return "<span class=\"pill pill-" + esc(status) + "\">" + esc(t(state, status)) + "</span>";
  }

  /* ---------- Dashboard ---------- */
  function dashboardHtml(state) {
    var now = today(state);
    var month = now.slice(0, 7);
    var base = state.settings.baseCurrency || "USD";
    var earned = D().monthlyEarned(state.payments, month, base);
    var unpaid = D().unpaidByCurrency(state.documents, state.payments, now);
    var unpaidHtml = Object.keys(unpaid).sort().map(function (cur) {
      return "<div class=\"row-between\"><span>" + esc(cur) + "</span><strong>" + esc(money(state, unpaid[cur], cur)) + "</strong></div>";
    }).join("") || "<p class=\"muted\">—</p>";
    var overdueDocs = (state.documents || []).filter(function (d) {
      return D().derivedStatus(d, state.payments, now) === "overdue";
    }).sort(byNewest);
    var overdueHtml = overdueDocs.length ? overdueDocs.map(function (d) {
      return "<a class=\"card link-card\" href=\"#/documents/" + esc(d.id) + "\"><div class=\"row-between\">" +
        "<strong>" + esc(clientName(state, d.clientId)) + "</strong>" + statusPill(state, "overdue") + "</div>" +
        "<div class=\"muted\">" + esc(d.number) + " · " + esc(t(state, "dueDate")) + ": " + esc(d.dueDate || "") +
        " · " + esc(money(state, D().balanceMinor(d, state.payments), d.currency)) + "</div></a>";
    }).join("") : "<p class=\"muted\">" + esc(t(state, "nothingOverdue")) + "</p>";
    var recent = (state.payments || []).slice().sort(byNewest).slice(0, 5);
    var recentHtml = recent.length ? recent.map(function (p) {
      return "<div class=\"row-between\"><span>" + esc(p.date) + " · " + esc(p.source || "") + "</span><strong>" +
        esc(money(state, p.convertedMinor, p.convertedCurrency)) + "</strong></div>";
    }).join("") : "<p class=\"muted\">" + esc(t(state, "noPayments")) + "</p>";

    return "<h1>" + esc(t(state, "dashboard")) + "</h1>" +
      "<div class=\"grid2\">" +
      "<section class=\"card hero\"><div class=\"muted\">" + esc(t(state, "earnedThisMonth")) + "</div>" +
      "<div class=\"big-money\">" + esc(money(state, earned, base)) + "</div></section>" +
      "<section class=\"card\"><h2>" + esc(t(state, "unpaid")) + "</h2>" + unpaidHtml + "</section></div>" +
      "<section class=\"card\"><h2>" + esc(t(state, "overdueClients")) + "</h2>" + overdueHtml + "</section>" +
      "<nav class=\"quick-actions\">" +
      "<a class=\"btn\" href=\"#/clients/new\">" + esc(t(state, "quickClient")) + "</a>" +
      "<a class=\"btn\" href=\"#/documents/new?kind=invoice\">" + esc(t(state, "quickInvoice")) + "</a>" +
      "<a class=\"btn\" href=\"#/income/new\">" + esc(t(state, "quickPayment")) + "</a>" +
      "<a class=\"btn\" href=\"#/projects\">" + esc(t(state, "projects")) + "</a>" +
      "<a class=\"btn\" href=\"#/workflows\">" + esc(t(state, "workflows")) + "</a>" +
      "<a class=\"btn\" href=\"#/agents\">" + esc(t(state, "agents")) + "</a></nav>" +
      "<section class=\"card\"><h2>" + esc(t(state, "recentPayments")) + "</h2>" + recentHtml + "</section>";
  }

  /* ---------- Setup / settings ---------- */
  function setupHtml(state, error) {
    return "<h1>" + esc(t(state, "setup")) + "</h1><p>" + esc(t(state, "setupText")) + "</p>" + errorBox(error) +
      "<form id=\"form-setup\" class=\"card form\">" +
      field(t(state, "name"), textInput("name", state.profile.name, "required")) +
      field(t(state, "businessName"), textInput("businessName", state.profile.businessName)) +
      field(t(state, "email"), textInput("email", state.profile.email, "type=\"email\" inputmode=\"email\"")) +
      field(t(state, "phone"), textInput("phone", state.profile.phone, "inputmode=\"tel\"")) +
      field(t(state, "baseCurrency"), "<select name=\"baseCurrency\" required>" + currencyOptions(state.settings.baseCurrency || "EGP") + "</select>") +
      field(t(state, "language"), "<select name=\"lang\"><option value=\"ar\"" + (lang(state) === "ar" ? " selected" : "") + ">" + esc(t(state, "arabic")) +
        "</option><option value=\"en\"" + (lang(state) === "en" ? " selected" : "") + ">English</option></select>") +
      "<button class=\"btn primary\" type=\"submit\">" + esc(t(state, "continueSetup")) + "</button></form>";
  }

  function settingsHtml(state, cloudCfg) {
    var rates = Object.keys(state.settings.fxRatesManual || {}).map(function (cur) {
      var e = state.settings.fxRatesManual[cur];
      return "<div class=\"row-between\"><span>" + esc(cur) + " → " + esc(state.settings.baseCurrency) + ": " + esc(e.rateToBase) +
        " <small class=\"muted\">(" + esc(e.date || "") + ")</small></span>" +
        "<button type=\"button\" class=\"btn small\" data-action=\"delete-rate\" data-cur=\"" + esc(cur) + "\">" + esc(t(state, "del")) + "</button></div>";
    }).join("") || "<p class=\"muted\">—</p>";
    var unlocked = state.entitlement.unlocked;
    return "<h1>" + esc(t(state, "settings")) + "</h1>" +
      "<section class=\"card\"><h2>" + esc(t(state, "profile")) + "</h2>" +
      "<form id=\"form-profile\" class=\"form\">" +
      field(t(state, "name"), textInput("name", state.profile.name)) +
      field(t(state, "businessName"), textInput("businessName", state.profile.businessName)) +
      field(t(state, "email"), textInput("email", state.profile.email, "type=\"email\" inputmode=\"email\"")) +
      field(t(state, "phone"), textInput("phone", state.profile.phone, "inputmode=\"tel\"")) +
      field(t(state, "address"), textInput("address", state.profile.address)) +
      field(t(state, "taxId"), textInput("taxId", state.profile.taxId)) +
      field(t(state, "language"), "<select name=\"lang\"><option value=\"ar\"" + (lang(state) === "ar" ? " selected" : "") + ">العربية</option><option value=\"en\"" + (lang(state) === "en" ? " selected" : "") + ">English</option></select>") +
      field(t(state, "baseCurrency"), "<select name=\"baseCurrency\">" + currencyOptions(state.settings.baseCurrency) + "</select>") +
      "<p class=\"muted\">" + esc(t(state, "baseChangeWarn")) + "</p>" +
      "<button class=\"btn primary\" type=\"submit\">" + esc(t(state, "save")) + "</button></form></section>" +
      "<section class=\"card\"><h2>" + esc(t(state, "planStatus")) + "</h2>" +
      "<p>" + esc(unlocked ? t(state, "unlocked") : t(state, "locked")) + "</p>" +
      "<p class=\"muted\">" + esc(t(state, "freeLimitText")) + "</p>" +
      (unlocked ? "" : "<div class=\"btn-col\">" +
        "<button type=\"button\" class=\"btn primary\" data-action=\"buy-lifetime\">" + esc(t(state, "buyLifetime")) + "</button>" +
        "<button type=\"button\" class=\"btn\" data-action=\"restore-purchases\">" + esc(t(state, "restorePurchases")) + "</button></div>") +
      "</section>" +
      "<section class=\"card\"><h2>" + esc(t(state, "cloudSection")) + "</h2>" +
      "<p class=\"muted\">" + esc(cloudCfg && cloudCfg.endpoint ? (t(state, "cloudLinked") + ": " + cloudCfg.endpoint) : t(state, "cloudNotLinked")) + "</p>" +
      "<div class=\"btn-row\"><a class=\"btn small\" href=\"#/cloud-setup\">" + esc(t(state, "setupCloud")) + "</a>" +
      "<button type=\"button\" class=\"btn small\" data-action=\"sync-cloud\"" + (cloudCfg && cloudCfg.endpoint ? "" : " disabled") + ">" + esc(t(state, "syncCloud")) + "</button></div></section>" +
      "<section class=\"card\"><h2>" + esc(t(state, "manualRates")) + "</h2>" + rates +
      "<form id=\"form-rate\" class=\"form inline-form\">" +
      "<select name=\"currency\" aria-label=\"" + esc(t(state, "currency")) + "\">" + currencyOptions("USD") + "</select>" +
      textInput("rateToBase", "", "inputmode=\"decimal\" placeholder=\"50.25\" aria-label=\"" + esc(t(state, "fxRate")) + "\"") +
      textInput("date", today(state), "type=\"date\" aria-label=\"" + esc(t(state, "rateDate")) + "\"") +
      "<button class=\"btn\" type=\"submit\">" + esc(t(state, "addRate")) + "</button></form></section>" +
      "<section class=\"card\"><h2>" + esc(t(state, "data")) + "</h2>" +
      "<div class=\"btn-col\">" +
      "<button type=\"button\" class=\"btn\" data-action=\"export-json\">" + esc(t(state, "backupJson")) + "</button>" +
      "<button type=\"button\" class=\"btn\" data-action=\"export-csv\" data-kind=\"clients\">" + esc(t(state, "csvClients")) + "</button>" +
      "<button type=\"button\" class=\"btn\" data-action=\"export-csv\" data-kind=\"projects\">" + esc(t(state, "csvProjects")) + "</button>" +
      "<button type=\"button\" class=\"btn\" data-action=\"export-csv\" data-kind=\"documents\">" + esc(t(state, "csvDocuments")) + "</button>" +
      "<button type=\"button\" class=\"btn\" data-action=\"export-csv\" data-kind=\"payments\">" + esc(t(state, "csvPayments")) + "</button>" +
      "<label class=\"btn file-btn\">" + esc(t(state, "importJson")) +
      "<input id=\"import-file\" type=\"file\" accept=\"application/json,.json\" hidden></label>" +
      "</div></section>";
  }

  function paywallHtml(state) {
    return "<div class=\"card hero\"><h2>" + esc(t(state, "freeLimitTitle")) + "</h2><p>" + esc(t(state, "freeLimitText")) + "</p>" +
      "<div class=\"btn-col\">" +
      "<button type=\"button\" class=\"btn primary\" data-action=\"buy-lifetime\">" + esc(t(state, "buyLifetime")) + "</button>" +
      "<button type=\"button\" class=\"btn\" data-action=\"restore-purchases\">" + esc(t(state, "restorePurchases")) + "</button>" +
      "<a class=\"btn\" href=\"#/settings\">" + esc(t(state, "planStatus")) + "</a></div></div>";
  }

  /* ---------- Clients ---------- */
  function clientsHtml(state, query) {
    var q = String(query || "").trim().toLowerCase();
    var list = (state.clients || []).filter(function (c) {
      return !q || c.name.toLowerCase().indexOf(q) >= 0;
    });
    var cards = list.length ? list.map(function (c) {
      return "<a class=\"card link-card\" href=\"#/clients/" + esc(c.id) + "\"><div class=\"row-between\"><strong>" + esc(c.name) + "</strong>" +
        statusPill(state, c.status) + "</div>" +
        (c.contactName || c.email || c.phone ? "<div class=\"muted\">" + esc([c.contactName, c.email, c.phone].filter(Boolean).join(" · ")) + "</div>" : "") + "</a>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noClients")) + "</p>";
    return "<div class=\"row-between\"><h1>" + esc(t(state, "clients")) + "</h1>" +
      "<a class=\"btn primary\" href=\"#/clients/new\">" + esc(t(state, "add")) + "</a></div>" +
      "<form id=\"form-search\" class=\"search\"><input name=\"q\" value=\"" + esc(query || "") + "\" placeholder=\"" + esc(t(state, "search")) + "\" aria-label=\"" + esc(t(state, "search")) + "\" type=\"search\"></form>" +
      cards;
  }

  function clientFormHtml(state, client, error) {
    var c = client || { name: "", contactName: "", email: "", phone: "", notes: "", status: "active" };
    var title = client ? t(state, "editClient") : t(state, "newClient");
    return "<h1>" + esc(title) + "</h1>" + errorBox(error) +
      "<form id=\"form-client\" class=\"card form\">" +
      (client ? "<input type=\"hidden\" name=\"id\" value=\"" + esc(client.id) + "\">" : "") +
      field(t(state, "name") + " *", textInput("name", c.name, "required maxlength=\"120\"")) +
      field(t(state, "contactName"), textInput("contactName", c.contactName)) +
      field(t(state, "email"), textInput("email", c.email, "type=\"email\" inputmode=\"email\"")) +
      field(t(state, "phone"), textInput("phone", c.phone, "inputmode=\"tel\"")) +
      field(t(state, "notes"), "<textarea name=\"notes\" rows=\"3\">" + esc(c.notes) + "</textarea>") +
      (client ? field(t(state, "status"), "<select name=\"status\"><option value=\"active\"" + (c.status === "active" ? " selected" : "") + ">" + esc(t(state, "active")) +
        "</option><option value=\"archived\"" + (c.status === "archived" ? " selected" : "") + ">" + esc(t(state, "archived")) + "</option></select>") : "") +
      "<div class=\"btn-row\"><button class=\"btn primary\" type=\"submit\">" + esc(t(state, "save")) + "</button>" +
      "<a class=\"btn\" href=\"#/clients\">" + esc(t(state, "cancel")) + "</a></div></form>";
  }

  function clientDetailHtml(state, id) {
    var c = clientById(state, id);
    if (!c) return "<p class=\"card\">" + esc(t(state, "unknownClient")) + "</p>";
    var projects = (state.projects || []).filter(function (p) { return p.clientId === id; });
    var docs = (state.documents || []).filter(function (d) { return d.clientId === id; }).sort(byNewest);
    var pays = (state.payments || []).filter(function (p) { return p.clientId === id; }).sort(byNewest);
    function listOrEmpty(arr, htmlFn, emptyKey) {
      return arr.length ? arr.map(htmlFn).join("") : "<p class=\"muted\">" + esc(t(state, emptyKey)) + "</p>";
    }
    return "<a class=\"back-link\" href=\"#/clients\">← " + esc(t(state, "clients")) + "</a>" +
      "<section class=\"card\"><div class=\"row-between\"><h1>" + esc(c.name) + "</h1>" + statusPill(state, c.status) + "</div>" +
      "<div class=\"muted\">" + esc([c.contactName, c.email, c.phone].filter(Boolean).join(" · ")) + "</div>" +
      (c.notes ? "<p>" + esc(c.notes) + "</p>" : "") +
      "<div class=\"btn-row\"><a class=\"btn\" href=\"#/clients/" + esc(c.id) + "/edit\">" + esc(t(state, "edit")) + "</a>" +
      (c.status !== "archived"
        ? "<button type=\"button\" class=\"btn\" data-action=\"archive-client\" data-id=\"" + esc(c.id) + "\">" + esc(t(state, "archive")) + "</button>"
        : "<button type=\"button\" class=\"btn\" data-action=\"activate-client\" data-id=\"" + esc(c.id) + "\">" + esc(t(state, "restore")) + "</button>") +
      "<button type=\"button\" class=\"btn danger\" data-action=\"delete-client\" data-id=\"" + esc(c.id) + "\">" + esc(t(state, "del")) + "</button></div></section>" +
      "<section class=\"card\"><div class=\"row-between\"><h2>" + esc(t(state, "projectsOfClient")) + "</h2>" +
      "<a class=\"btn small\" href=\"#/projects/new?clientId=" + esc(c.id) + "\">" + esc(t(state, "add")) + "</a></div>" +
      listOrEmpty(projects, function (p) {
        return "<div class=\"row-between\"><span>" + esc(p.name) + "</span><span class=\"muted\">" +
          esc(p.priceMinor !== null && p.priceMinor !== undefined && p.currency ? money(state, p.priceMinor, p.currency) : "") + "</span></div>";
      }, "noProjects") + "</section>" +
      "<section class=\"card\"><h2>" + esc(t(state, "documentsOfClient")) + "</h2>" +
      listOrEmpty(docs, function (d) {
        return "<a class=\"row-between link-line\" href=\"#/documents/" + esc(d.id) + "\"><span>" + esc(d.number || t(state, d.kind)) + "</span>" +
          statusPill(state, D().derivedStatus(d, state.payments, today(state))) + "</a>";
      }, "noDocuments") + "</section>" +
      "<section class=\"card\"><h2>" + esc(t(state, "paymentsOfClient")) + "</h2>" +
      listOrEmpty(pays, function (p) {
        return "<div class=\"row-between\"><span>" + esc(p.date) + "</span><strong>" + esc(money(state, p.convertedMinor, p.convertedCurrency)) + "</strong></div>";
      }, "noPayments") + "</section>";
  }

  /* ---------- Projects ---------- */
  function projectsHtml(state) {
    var list = (state.projects || []).slice().sort(byNewest);
    var cards = list.length ? list.map(function (p) {
      return "<a class=\"card link-card\" href=\"#/projects/" + esc(p.id) + "/edit\"><div class=\"row-between\"><strong>" + esc(p.name) + "</strong>" +
        statusPill(state, p.status === "cancelled" ? "cancelled" : p.status === "completed" ? "completed" : p.status) + "</div>" +
        "<div class=\"muted\">" + esc(clientName(state, p.clientId)) +
        (p.deadline ? " · " + esc(t(state, "deadline")) + ": " + esc(p.deadline) : "") +
        (p.priceMinor !== null && p.priceMinor !== undefined && p.currency ? " · " + esc(money(state, p.priceMinor, p.currency)) : "") + "</div></a>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noProjects")) + "</p>";
    return "<div class=\"row-between\"><h1>" + esc(t(state, "projects")) + "</h1>" +
      "<a class=\"btn primary\" href=\"#/projects/new\">" + esc(t(state, "add")) + "</a></div>" + cards;
  }

  function projectFormHtml(state, project, error, presetClientId) {
    var p = project || { name: "", clientId: presetClientId || "", deadline: "", priceMinor: null, currency: state.settings.baseCurrency || "USD", status: "planned", notes: "" };
    var title = project ? t(state, "editProject") : t(state, "newProject");
    var priceVal = p.priceMinor !== null && p.priceMinor !== undefined ? D().fromMinor(p.priceMinor, p.currency || "USD") : "";
    return "<h1>" + esc(title) + "</h1>" + errorBox(error) +
      "<form id=\"form-project\" class=\"card form\">" +
      (project ? "<input type=\"hidden\" name=\"id\" value=\"" + esc(project.id) + "\">" : "") +
      field(t(state, "client") + " *", "<select name=\"clientId\" required>" + clientOptions(state, p.clientId, false) + "</select>") +
      field(t(state, "name") + " *", textInput("name", p.name, "required maxlength=\"160\"")) +
      field(t(state, "deadline"), textInput("deadline", p.deadline || "", "type=\"date\"")) +
      "<div class=\"grid2\"><label class=\"field\"><span>" + esc(t(state, "price")) + "</span>" +
      "<input name=\"price\" value=\"" + esc(priceVal) + "\" inputmode=\"decimal\" placeholder=\"0.00\"></label>" +
      field(t(state, "currency"), "<select name=\"currency\">" + currencyOptions(p.currency || state.settings.baseCurrency || "USD") + "</select>") + "</div>" +
      field(t(state, "status"), "<select name=\"status\">" + ["planned", "active", "completed", "cancelled"].map(function (s) {
        return "<option value=\"" + s + "\"" + (p.status === s ? " selected" : "") + ">" + esc(t(state, s === "planned" ? "planned" : s === "completed" ? "completed" : s)) + "</option>";
      }).join("") + "</select>") +
      field(t(state, "notes"), "<textarea name=\"notes\" rows=\"3\">" + esc(p.notes || "") + "</textarea>") +
      "<div class=\"btn-row\"><button class=\"btn primary\" type=\"submit\">" + esc(t(state, "save")) + "</button>" +
      "<a class=\"btn\" href=\"#/projects\">" + esc(t(state, "cancel")) + "</a></div></form>";
  }

  /* ---------- Documents ---------- */
  function documentsHtml(state, filterKind, filterStatus) {
    var now = today(state);
    var list = (state.documents || []).filter(function (d) {
      if (filterKind && filterKind !== "all" && d.kind !== filterKind) return false;
      if (filterStatus && filterStatus !== "all" && D().derivedStatus(d, state.payments, now) !== filterStatus) return false;
      return true;
    }).sort(byNewest);
    var cards = list.length ? list.map(function (d) {
      var st = D().derivedStatus(d, state.payments, now);
      return "<a class=\"card link-card\" href=\"#/documents/" + esc(d.id) + "\"><div class=\"row-between\">" +
        "<strong>" + esc(d.number || t(state, d.kind)) + " · " + esc(clientName(state, d.clientId)) + "</strong>" + statusPill(state, st) + "</div>" +
        "<div class=\"muted\">" + esc(t(state, d.kind)) + " · " + esc(d.issueDate) +
        " · " + esc(money(state, d.totalMinor, d.currency)) + "</div></a>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noDocuments")) + "</p>";
    function chip(label, href, active) { return "<a class=\"chip" + (active ? " chip-active" : "") + "\" href=\"" + href + "\">" + esc(label) + "</a>"; }
    return "<div class=\"row-between\"><h1>" + esc(t(state, "documents")) + "</h1>" +
      "<a class=\"btn primary\" href=\"#/documents/new?kind=invoice\">" + esc(t(state, "add")) + "</a></div>" +
      "<div class=\"chips\">" +
      chip(t(state, "all"), "#/documents", !filterKind || filterKind === "all") +
      chip(t(state, "quote"), "#/documents?kind=quote", filterKind === "quote") +
      chip(t(state, "invoice"), "#/documents?kind=invoice", filterKind === "invoice") +
      chip(t(state, "draft"), "#/documents?status=draft", filterStatus === "draft") +
      chip(t(state, "sent"), "#/documents?status=sent", filterStatus === "sent") +
      chip(t(state, "paid"), "#/documents?status=paid", filterStatus === "paid") +
      chip(t(state, "overdue"), "#/documents?status=overdue", filterStatus === "overdue") +
      "</div>" + cards;
  }

  function itemRowHtml(state, item) {
    var it = item || { desc: "", qty: "1", unitPriceMinor: null };
    var unitVal = it.unitPriceMinor !== null && it.unitPriceMinor !== undefined ? D().fromMinor(it.unitPriceMinor, (it._currency || "USD")) : "";
    return "<div class=\"item-row\">" +
      "<input name=\"itemDesc\" value=\"" + esc(it.desc || "") + "\" placeholder=\"" + esc(t(state, "description")) + "\" maxlength=\"300\">" +
      "<input name=\"itemQty\" value=\"" + esc(it.qty || "1") + "\" inputmode=\"decimal\" placeholder=\"" + esc(t(state, "qty")) + "\">" +
      "<input name=\"itemPrice\" value=\"" + esc(unitVal) + "\" inputmode=\"decimal\" placeholder=\"" + esc(t(state, "unitPrice")) + "\">" +
      "<button type=\"button\" class=\"btn small danger\" data-action=\"remove-item\" aria-label=\"" + esc(t(state, "remove")) + "\">×</button></div>";
  }

  function documentFormHtml(state, doc, opts, error) {
    opts = opts || {};
    var presetKind = opts.kind === "quote" ? "quote" : "invoice";
    var d = doc || {
      kind: presetKind, clientId: opts.clientId || "", projectId: null, status: "draft",
      issueDate: today(state), dueDate: "", currency: state.settings.baseCurrency || "USD",
      items: [], discountMinor: 0, taxRateBps: 0, notes: "",
    };
    if (!doc) d.items = [{ desc: "", qty: "1", unitPriceMinor: null, _currency: d.currency }];
    if (doc) d.items.forEach(function (it) { it._currency = d.currency; });
    var rows = (d.items.length ? d.items : [{ desc: "", qty: "1", unitPriceMinor: null, _currency: d.currency }])
      .map(function (it) { return itemRowHtml(state, it); }).join("");
    var discountVal = doc ? D().fromMinor(doc.discountMinor || 0, doc.currency) : "";
    var taxVal = doc ? String((doc.taxRateBps || 0) / 100) : "";
    var title = doc ? t(state, "editDocument") : t(state, "newDocument");
    return "<h1>" + esc(title) + "</h1>" + errorBox(error) +
      "<form id=\"form-document\" class=\"card form\">" +
      (doc ? "<input type=\"hidden\" name=\"id\" value=\"" + esc(doc.id) + "\">" : "") +
      "<div class=\"grid2\">" +
      field(t(state, "kind"), "<select name=\"kind\"><option value=\"invoice\"" + (d.kind === "invoice" ? " selected" : "") + ">" + esc(t(state, "invoice")) +
        "</option><option value=\"quote\"" + (d.kind === "quote" ? " selected" : "") + ">" + esc(t(state, "quote")) + "</option></select>") +
      field(t(state, "status"), "<select name=\"status\">" + ["draft", "sent", "paid", "cancelled"].map(function (s) {
        return "<option value=\"" + s + "\"" + (d.status === s ? " selected" : "") + ">" + esc(t(state, s)) + "</option>";
      }).join("") + "</select>") + "</div>" +
      field(t(state, "client") + " *", "<select name=\"clientId\" required>" + clientOptions(state, d.clientId, false) + "</select>") +
      field(t(state, "project"), "<select name=\"projectId\">" + projectOptions(state, d.projectId) + "</select>") +
      "<div class=\"grid2\">" +
      field(t(state, "issueDate"), textInput("issueDate", d.issueDate || today(state), "type=\"date\" required")) +
      field(t(state, "dueDate"), textInput("dueDate", d.dueDate || "", "type=\"date\"")) + "</div>" +
      field(t(state, "currency"), "<select name=\"currency\">" + currencyOptions(d.currency) + "</select>") +
      "<h3>" + esc(t(state, "items")) + "</h3><div id=\"items\">" + rows + "</div>" +
      "<button type=\"button\" class=\"btn small\" data-action=\"add-item\">" + esc(t(state, "addItem")) + "</button>" +
      "<div class=\"grid2\">" +
      field(t(state, "discount"), "<input name=\"discount\" value=\"" + esc(discountVal) + "\" inputmode=\"decimal\" placeholder=\"0.00\">") +
      field(t(state, "tax") + " %", "<input name=\"taxPercent\" value=\"" + esc(taxVal) + "\" inputmode=\"decimal\" placeholder=\"0\">") + "</div>" +
      field(t(state, "notes") + " / " + t(state, "terms"), "<textarea name=\"notes\" rows=\"3\">" + esc(d.notes || "") + "</textarea>") +
      "<div class=\"btn-row\"><button class=\"btn primary\" type=\"submit\">" + esc(t(state, "save")) + "</button>" +
      "<a class=\"btn\" href=\"#/documents\">" + esc(t(state, "cancel")) + "</a></div></form>";
  }

  function documentDetailHtml(state, id) {
    var doc = (state.documents || []).find(function (d) { return d.id === id; });
    if (!doc) return "<p class=\"card muted\">" + esc(t(state, "noDocuments")) + "</p>";
    var now = today(state);
    var st = D().derivedStatus(doc, state.payments, now);
    var paid = D().paidMinorFor(doc.id, state.payments);
    var bal = D().balanceMinor(doc, state.payments);
    var totals = D().computeTotals(doc);
    var client = clientById(state, doc.clientId);
    var rows = (doc.items || []).map(function (it) {
      return "<div class=\"row-between\"><span>" + esc(it.desc) + " ×" + esc(it.qty) + "</span>" +
        "<span>" + esc(money(state, D().lineTotalMinor(it.qty, it.unitPriceMinor) || 0, doc.currency)) + "</span></div>";
    }).join("");
    var pays = (state.payments || []).filter(function (p) { return p.documentId === doc.id; }).sort(byNewest);
    var paysHtml = pays.length ? pays.map(function (p) {
      return "<div class=\"row-between\"><span>" + esc(p.date) + "</span><strong>" + esc(money(state, p.amountMinor, p.currency)) + "</strong></div>";
    }).join("") : "<p class=\"muted\">—</p>";
    var actions = "<div class=\"btn-col\">" +
      "<a class=\"btn\" href=\"#/documents/" + esc(doc.id) + "/edit\">" + esc(t(state, "edit")) + "</a>" +
      (doc.status === "draft" ? "<button type=\"button\" class=\"btn\" data-action=\"mark-sent\" data-id=\"" + esc(doc.id) + "\">" + esc(t(state, "markSent")) + "</button>" : "") +
      (bal > 0 && doc.status !== "cancelled" ? "<a class=\"btn primary\" href=\"#/income/new?documentId=" + esc(doc.id) + "\">" + esc(t(state, "recordPayment")) + "</a>" : "") +
      "<button type=\"button\" class=\"btn\" data-action=\"print-doc\" data-id=\"" + esc(doc.id) + "\">" + esc(t(state, "exportPdf")) + "</button>" +
      (doc.kind === "quote" ? "<button type=\"button\" class=\"btn\" data-action=\"convert-quote\" data-id=\"" + esc(doc.id) + "\">" + esc(t(state, "convertToInvoice")) + "</button>" : "") +
      "<button type=\"button\" class=\"btn danger\" data-action=\"delete-document\" data-id=\"" + esc(doc.id) + "\">" + esc(t(state, "del")) + "</button></div>";
    return "<a class=\"back-link\" href=\"#/documents\">← " + esc(t(state, "documents")) + "</a>" +
      "<section class=\"card\"><div class=\"row-between\"><h1>" + esc(doc.number || t(state, doc.kind)) + "</h1>" + statusPill(state, st) + "</div>" +
      "<div class=\"muted\">" + esc(t(state, doc.kind)) + " · " + esc(clientName(state, doc.clientId)) +
      (client && client.email ? " · " + esc(client.email) : "") + "</div>" +
      "<div class=\"muted\">" + esc(t(state, "issueDate")) + ": " + esc(doc.issueDate) +
      (doc.dueDate ? " · " + esc(t(state, "dueDate")) + ": " + esc(doc.dueDate) : "") + "</div>" +
      "<div class=\"doc-items\">" + rows + "</div>" +
      "<div class=\"totals\">" +
      "<div class=\"row-between\"><span>" + esc(t(state, "subtotal")) + "</span><span>" + esc(money(state, totals.subtotalMinor, doc.currency)) + "</span></div>" +
      "<div class=\"row-between\"><span>" + esc(t(state, "discount")) + "</span><span>-" + esc(money(state, totals.discountMinor, doc.currency)) + "</span></div>" +
      "<div class=\"row-between\"><span>" + esc(t(state, "tax")) + "</span><span>" + esc(money(state, totals.taxMinor, doc.currency)) + "</span></div>" +
      "<div class=\"row-between\"><strong>" + esc(t(state, "total")) + "</strong><strong>" + esc(money(state, doc.totalMinor, doc.currency)) + "</strong></div>" +
      "<div class=\"row-between\"><span>" + esc(t(state, "paidAmount")) + "</span><span>" + esc(money(state, paid, doc.currency)) + "</span></div>" +
      "<div class=\"row-between\"><span>" + esc(t(state, "balance")) + "</span><span>" + esc(money(state, bal, doc.currency)) + "</span></div></div>" +
      (doc.notes ? "<p>" + esc(doc.notes) + "</p>" : "") + actions + "</section>" +
      "<section class=\"card\"><h2>" + esc(t(state, "payments")) + "</h2>" + paysHtml + "</section>";
  }

  /* ---------- Income ---------- */
  function incomeHtml(state) {
    var list = (state.payments || []).slice().sort(byNewest);
    var now = today(state);
    var monthTotal = D().monthlyEarned(state.payments, now.slice(0, 7), state.settings.baseCurrency || "USD");
    var cards = list.length ? list.map(function (p) {
      return "<div class=\"card\"><div class=\"row-between\"><strong>" + esc(money(state, p.amountMinor, p.currency)) + "</strong>" +
        "<span class=\"muted\">" + esc(p.date) + "</span></div>" +
        "<div class=\"muted\">→ " + esc(money(state, p.convertedMinor, p.convertedCurrency)) + " @" + esc(p.fxRateToBase) +
        (p.source ? " · " + esc(p.source) : "") + (p.clientId ? " · " + esc(clientName(state, p.clientId)) : "") + "</div>" +
        (p.note ? "<div>" + esc(p.note) + "</div>" : "") +
        "<button type=\"button\" class=\"btn small danger\" data-action=\"delete-payment\" data-id=\"" + esc(p.id) + "\">" + esc(t(state, "del")) + "</button></div>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noPayments")) + "</p>";
    return "<div class=\"row-between\"><h1>" + esc(t(state, "income")) + "</h1>" +
      "<a class=\"btn primary\" href=\"#/income/new\">" + esc(t(state, "add")) + "</a></div>" +
      "<section class=\"card hero\"><div class=\"muted\">" + esc(t(state, "earnedThisMonth")) + "</div>" +
      "<div class=\"big-money\">" + esc(money(state, monthTotal, state.settings.baseCurrency || "USD")) + "</div></section>" + cards;
  }

  function paymentFormHtml(state, payment, error, preset) {
    preset = preset || {};
    var p = payment || {
      date: preset.date || today(state), clientId: preset.clientId || "", projectId: preset.projectId || "",
      documentId: preset.documentId || "", amountMinor: null, currency: preset.currency || state.settings.baseCurrency || "USD",
      fxRateToBase: "", source: "", note: "",
    };
    var doc = p.documentId ? (state.documents || []).find(function (d) { return d.id === p.documentId; }) : null;
    if (doc && !payment) { p.currency = doc.currency; p.clientId = doc.clientId; p.projectId = doc.projectId || ""; }
    var base = state.settings.baseCurrency || "";
    var showFx = p.currency !== base;
    return "<h1>" + esc(t(state, "newPayment")) + "</h1>" + errorBox(error) +
      "<form id=\"form-payment\" class=\"card form\">" +
      field(t(state, "date") + " *", textInput("date", p.date, "type=\"date\" required")) +
      "<div class=\"grid2\">" +
      field(t(state, "amount") + " *", "<input name=\"amount\" value=\"" + esc(p.amountMinor !== null && p.amountMinor !== undefined ? D().fromMinor(p.amountMinor, p.currency) : "") + "\" inputmode=\"decimal\" required placeholder=\"0.00\">") +
      field(t(state, "currency"), "<select name=\"currency\" id=\"pay-currency\">" + currencyOptions(p.currency) + "</select>") + "</div>" +
      "<div id=\"fx-group\" class=\"fx-group\"" + (showFx ? "" : " hidden") + ">" +
      field(t(state, "fxRate") + " (" + esc(base) + ") *", textInput("fxRateToBase", p.fxRateToBase || "", "inputmode=\"decimal\" placeholder=\"50.25\"")) +
      "<p class=\"muted\">" + esc(t(state, "amountInDocCurrency")) + "</p></div>" +
      field(t(state, "client"), "<select name=\"clientId\">" + clientOptions(state, p.clientId, true) + "</select>") +
      field(t(state, "project"), "<select name=\"projectId\">" + projectOptions(state, p.projectId) + "</select>") +
      field(t(state, "invoice"), "<select name=\"documentId\">" + documentOptions(state, p.documentId) + "</select>") +
      field(t(state, "source"), "<input name=\"source\" value=\"" + esc(p.source || "") + "\" list=\"sources\" placeholder=\"Fiverr / Upwork\">" +
        "<datalist id=\"sources\"><option value=\"Fiverr\"><option value=\"Upwork\"><option value=\"Direct\"></datalist>") +
      field(t(state, "notes"), "<textarea name=\"note\" rows=\"2\">" + esc(p.note || "") + "</textarea>") +
      "<div class=\"btn-row\"><button class=\"btn primary\" type=\"submit\">" + esc(t(state, "save")) + "</button>" +
      "<a class=\"btn\" href=\"#/income\">" + esc(t(state, "cancel")) + "</a></div></form>";
  }

  /* ---------- Workflows (builder shell + executions) ---------- */
  function workflowsHtml(state, library) {
    const wfs = (library && library.workflows) || [];
    const headOf = (wf) => ((library && library.versions) || []).find((v) => v.id === wf.headVersionId) || null;
    const cards = wfs.length ? wfs.map(function (wf) {
      const head = headOf(wf);
      return "<section class=\"card\"><div class=\"row-between\"><strong>" + esc(wf.name) + "</strong>" +
        "<span class=\"muted\">" + esc(head ? String(head.createdAt || "").slice(0, 10) : "—") + "</span></div>" +
        "<div class=\"btn-row\"><a class=\"btn primary small\" href=\"#/workflows/" + esc(wf.id) + "/build\">" + esc(t(state, "buildWorkflow")) + "</a>" +
        "<a class=\"btn small\" href=\"#/workflows/" + esc(wf.id) + "/executions\">" + esc(t(state, "executions")) + "</a></div></section>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noWorkflows")) + "</p>";
    return "<div class=\"row-between\"><h1>" + esc(t(state, "workflows")) + "</h1><span><a class=\"btn small\" href=\"#/mcp\">" + esc(t(state, "mcpServers")) + "</a> <a class=\"btn small\" href=\"#/plugins\">" + esc(t(state, "plugins")) + "</a></span></div>" +
      "<form id=\"form-workflow-new\" class=\"card form\">" +
      field(t(state, "workflowName"), textInput("name", "", "required maxlength=\"120\"")) +
      "<button class=\"btn primary\" type=\"submit\">" + esc(t(state, "createWorkflow")) + "</button></form>" + cards;
  }

  function agentsHtml(state, library) {
    const agents = (library && library.agents) || [];
    const cards = agents.length ? agents.map(function (a) {
      const specKey = "spec_" + a.specialty;
      const specLabel = t(state, specKey) !== specKey ? t(state, specKey) : a.specialty;
      return "<section class=\"card\"><div class=\"row-between\"><strong>" + esc(a.name) + "</strong>" +
        statusPill(state, a.enabled ? "active" : "archived") + "</div>" +
        "<div class=\"muted\">" + esc(specLabel) + " · " + esc(a.providerId || "") + (a.model ? " · " + esc(a.model) : "") + "</div></section>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noAgents")) + "</p>";
    return "<a class=\"back-link\" href=\"#/workflows\">" + esc(t(state, "backToWorkflows")) + "</a>" +
      "<h1>" + esc(t(state, "agents")) + "</h1>" +
      "<div id=\"agents-root\" data-agents-root=\"1\">" + cards + "</div>";
  }

  function mcpShellHtml(state, library) {
    const bridges = (library && library.bridges) || [];
    const cards = bridges.length ? bridges.map(function (b) {
      return "<section class=\"card\"><strong>" + esc(b.name || "") + "</strong>" +
        "<p class=\"muted mcp-url\">" + esc(b.url || "") + "</p>" +
        "<p class=\"muted\">" + esc(b.status || "") + " · " + esc(b.trustTier || "") + "</p></section>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noServers")) + "</p>";
    return "<a class=\"back-link\" href=\"#/workflows\">" + esc(t(state, "backToWorkflows")) + "</a>" +
      "<h1>" + esc(t(state, "mcpServers")) + "</h1>" +
      "<div id=\"mcp-root\">" + cards + "</div>";
  }

  function pluginsShellHtml(state, library) {
    const installs = (library && library.pluginInstalls) || [];
    const cards = installs.length ? installs.map(function (p) {
      return "<section class=\"card\"><strong>" + esc((p.manifest && p.manifest.name) || p.id || "") + "</strong>" +
        "<p class=\"muted plugin-meta\">" + esc(p.id || "") + " · v" + esc(p.version || "") + " · " + esc(p.enabled ? t(state, "pluginEnabled") : t(state, "pluginDisabled")) + "</p></section>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noPlugins")) + "</p>";
    return "<a class=\"back-link\" href=\"#/workflows\">" + esc(t(state, "backToWorkflows")) + "</a>" +
      "<h1>" + esc(t(state, "plugins")) + "</h1>" +
      "<div id=\"plugins-root\">" + cards + "</div>";
  }

  function credentialsShellHtml(state, library) {
    const rows = (library && library.credentials) || [];
    const cards = rows.length ? rows.map(function (c) {
      return "<section class=\"card\"><strong>" + esc(c.label || c.id || "") + "</strong>" +
        "<p class=\"muted plugin-meta\">" + esc(c.ownerKind || "") + ":" + esc(c.ownerId || "") + " · " + esc(c.providerId || "") + "</p></section>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noCredentials")) + "</p>";
    return "<a class=\"back-link\" href=\"#/workflows\">" + esc(t(state, "backToWorkflows")) + "</a>" +
      "<h1>" + esc(t(state, "credentials")) + "</h1>" +
      "<div id=\"credentials-root\">" + cards + "</div>";
  }

  function cloudSetupShellHtml(state) {
    return "<a class=\"back-link\" href=\"#/settings\">" + esc(t(state, "settings")) + "</a>" +
      "<div id=\"cloud-setup-root\"><p class=\"card muted\">" + esc(t(state, "builderLoading")) + "</p></div>";
  }

  function builderShellHtml(state, workflowId) {
    return "<a class=\"back-link\" href=\"#/workflows\">" + esc(t(state, "backToWorkflows")) + "</a>" +
      "<div id=\"builder-root\" data-workflow-id=\"" + esc(workflowId) + "\"><p class=\"card muted\">" + esc(t(state, "builderLoading")) + "</p></div>";
  }

  function workflowExecutionsHtml(state, library, workflowId) {
    const executions = ((library && library.executions) || []).filter((e) => e.workflowId === workflowId);
    const wf = ((library && library.workflows) || []).find((w) => w.id === workflowId);
    const preview = (v) => esc(JSON.stringify(v == null ? null : v, null, 1).slice(0, 2000));
    const cards = executions.length ? executions.map(function (e) {
      const results = (e.state && e.state.nodeResults) || {};
      const details = Object.entries(results).map(function ([nodeId, r]) {
        return "<details><summary>" + esc(nodeId) + " <span class=\"muted\">" + esc(r.port || "") + "</span></summary><pre>" + preview(r.json) + "</pre></details>";
      }).join("");
      return "<section class=\"card\"><div class=\"row-between\"><strong>" + esc(e.id.slice(0, 18)) + "</strong>" +
        statusPill(state, e.status === "waiting_approval" ? "waitingApproval" : e.status) + "</div>" +
        "<div class=\"muted\">" + esc(e.trigger && e.trigger.type || "") + " · " + esc(String(e.createdAt || "").slice(0, 16).replace("T", " ")) + "</div>" +
        (e.error ? "<div class=\"alert error\" role=\"alert\">" + esc(e.error.nodeId || "") + ": " + esc(e.error.message || "") + "</div>" : "") +
        details + "</section>";
    }).join("") : "<p class=\"card muted\">" + esc(t(state, "noPayments")) + "</p>";
    return "<a class=\"back-link\" href=\"#/workflows\">" + esc(t(state, "backToWorkflows")) + "</a>" +
      "<h1>" + esc(wf ? wf.name : t(state, "workflows")) + " — " + esc(t(state, "executions")) + "</h1>" + cards;
  }

  /* ---------- Shell ---------- */
  function navHtml(state, route) {
    var items = [
      ["#/dashboard", "dashboard"], ["#/clients", "clients"], ["#/documents", "documents"],
      ["#/income", "income"], ["#/settings", "settings"],
    ];
    return "<nav class=\"bottom-nav\">" + items.map(function (it) {
      var active = route && route.indexOf(it[0].slice(1)) === 0;
      return "<a href=\"" + it[0] + "\" class=\"nav-item" + (active ? " nav-active" : "") + "\">" + esc(t(state, it[1])) + "</a>";
    }).join("") + "</nav>";
  }

  globalThis.FCUI = {
    esc: esc, t: t, lang: lang, money: money, clientName: clientName,
    currencyOptions: currencyOptions, clientOptions: clientOptions,
    dashboardHtml: dashboardHtml, setupHtml: setupHtml, settingsHtml: settingsHtml, paywallHtml: paywallHtml,
    clientsHtml: clientsHtml, clientFormHtml: clientFormHtml, clientDetailHtml: clientDetailHtml,
    projectsHtml: projectsHtml, projectFormHtml: projectFormHtml,
    documentsHtml: documentsHtml, documentFormHtml: documentFormHtml, documentDetailHtml: documentDetailHtml,
    itemRowHtml: itemRowHtml, incomeHtml: incomeHtml, paymentFormHtml: paymentFormHtml, navHtml: navHtml,
    workflowsHtml: workflowsHtml, builderShellHtml: builderShellHtml, workflowExecutionsHtml: workflowExecutionsHtml,
    cloudSetupShellHtml: cloudSetupShellHtml, agentsHtml: agentsHtml, mcpShellHtml: mcpShellHtml, pluginsShellHtml: pluginsShellHtml, credentialsShellHtml: credentialsShellHtml,
  };
})();
