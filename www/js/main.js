/* Freelancer Command main: hash routing, form builders (pure), DOM wiring, import/export/print.
   File download + system print inside Capacitor WebView are unverified until device spike (backlog 2). */
(function () {
  "use strict";
  function D() { return globalThis.FCDomain; }
  function S() { return globalThis.FCState; }
  function UI() { return globalThis.FCUI; }

  /* ---------- routing ---------- */
  function parseRoute(hash) {
    var raw = String(hash || "").replace(/^#/, "");
    var qIndex = raw.indexOf("?");
    var path = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
    var query = {};
    if (qIndex >= 0) {
      String(raw.slice(qIndex + 1)).split("&").forEach(function (pair) {
        if (!pair) return;
        var kv = pair.split("=");
        try { query[decodeURIComponent(kv[0])] = decodeURIComponent(kv.slice(1).join("=") || ""); }
        catch (e) { query[kv[0]] = kv.slice(1).join("=") || ""; }
      });
    }
    var seg = path.split("/").filter(Boolean);
    var name = "dashboard";
    var id = null;
    if (seg.length === 0) name = "dashboard";
    else if (seg[0] === "dashboard") name = "dashboard";
    else if (seg[0] === "clients") {
      if (seg[1] === "new") name = "client-new";
      else if (seg[1]) { id = seg[1]; name = seg[2] === "edit" ? "client-edit" : "client-detail"; }
      else name = "clients";
    } else if (seg[0] === "projects") {
      if (seg[1] === "new") name = "project-new";
      else if (seg[1]) { id = seg[1]; name = "project-edit"; }
      else name = "projects";
    } else if (seg[0] === "documents") {
      if (seg[1] === "new") name = "document-new";
      else if (seg[1]) { id = seg[1]; name = seg[2] === "edit" ? "document-edit" : "document-detail"; }
      else name = "documents";
    } else if (seg[0] === "income") {
      if (seg[1] === "new") name = "payment-new";
      else name = "income";
    } else if (seg[0] === "credentials") name = "credentials";
    else if (seg[0] === "plugins") name = "plugins";
    else if (seg[0] === "mcp") name = "mcp";
    else if (seg[0] === "agents") name = "agents";
    else if (seg[0] === "cloud-setup") name = "cloud-setup";
    else if (seg[0] === "workflows") {
      if (seg[1]) {
        id = seg[1];
        name = seg[2] === "build" ? "workflow-build" : seg[2] === "executions" ? "workflow-executions" : "workflows";
      } else name = "workflows";
    } else if (seg[0] === "settings") name = "settings";
    else if (seg[0] === "setup") name = "setup";
    return { name: name, id: id, query: query };
  }

  /* ---------- pure form builders ---------- */
  function nowISO() { return new Date().toISOString(); }
  function str(v) { return typeof v === "string" ? v.trim() : ""; }

  function buildClient(state, data, existing) {
    var name = str(data.name);
    if (!name) return { ok: false, error: "required" };
    var base = existing || {};
    return {
      ok: true,
      client: {
        id: existing ? existing.id : S().mkId(),
        name: name.slice(0, 120),
        contactName: str(data.contactName).slice(0, 120),
        email: str(data.email).slice(0, 160),
        phone: str(data.phone).slice(0, 40),
        notes: str(data.notes).slice(0, 1000),
        status: data.status === "archived" ? "archived" : (existing ? existing.status : "active"),
        createdAt: existing ? existing.createdAt || "" : nowISO(),
        updatedAt: nowISO(),
      },
    };
  }

  function buildProject(state, data, existing) {
    var name = str(data.name);
    if (!name) return { ok: false, error: "required" };
    if (!str(data.clientId)) return { ok: false, error: "required" };
    var currency = D().isCurrency(data.currency) ? data.currency : (state.settings.baseCurrency || "USD");
    var priceMinor = null;
    if (str(data.price)) {
      priceMinor = D().toMinor(str(data.price), currency);
      if (priceMinor === null) return { ok: false, error: "invalidAmount" };
    }
    var status = ["planned", "active", "completed", "cancelled"].indexOf(data.status) >= 0 ? data.status : "planned";
    return {
      ok: true,
      project: {
        id: existing ? existing.id : S().mkId(),
        clientId: data.clientId, name: name.slice(0, 160), notes: str(data.notes).slice(0, 1000),
        priceMinor: priceMinor, currency: priceMinor === null ? null : currency,
        deadline: S().isValidDateISO(data.deadline) ? data.deadline : null,
        status: status,
        createdAt: existing ? existing.createdAt || "" : nowISO(),
        updatedAt: nowISO(),
      },
    };
  }

  function buildDocument(state, data, existing) {
    if (!str(data.clientId)) return { ok: false, error: "required" };
    var client = (state.clients || []).find(function (c) { return c.id === data.clientId; });
    if (!client) return { ok: false, error: "required" };
    if (!S().isValidDateISO(data.issueDate)) return { ok: false, error: "required" };
    if (!D().isCurrency(data.currency)) return { ok: false, error: "invalidAmount" };
    var currency = data.currency;

    var items = [];
    var rawItems = Array.isArray(data.items) ? data.items : [];
    for (var i = 0; i < rawItems.length; i++) {
      var it = rawItems[i];
      var desc = str(it.desc);
      var priceStr = str(it.price);
      if (!desc && !priceStr && !str(it.qty)) continue; // blank trailing row
      if (!desc) return { ok: false, error: "required" };
      var qty = str(it.qty) || "1";
      var unit = D().toMinor(priceStr || "0", currency);
      if (unit === null || D().lineTotalMinor(qty, unit) === null) return { ok: false, error: "invalidAmount" };
      items.push({ desc: desc.slice(0, 300), qty: qty, unitPriceMinor: unit, lineTotalMinor: D().lineTotalMinor(qty, unit) });
    }
    if (!items.length) return { ok: false, error: "required" };

    var discountMinor = 0;
    if (str(data.discount)) {
      discountMinor = D().toMinor(str(data.discount), currency);
      if (discountMinor === null) return { ok: false, error: "invalidAmount" };
    }
    var taxRateBps = 0;
    if (str(data.taxPercent)) {
      var tp = D().parseDecimal(str(data.taxPercent), 4);
      if (!tp || tp.num < 0n) return { ok: false, error: "invalidAmount" };
      // exact: bps = roundHalfUp(percent * 100)
      var bps = Number((tp.num * 100n * 2n + tp.den) / (2n * tp.den));
      if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000) return { ok: false, error: "invalidAmount" };
      taxRateBps = bps;
    }
    var kind = data.kind === "quote" ? "quote" : "invoice";
    var status = ["draft", "sent", "paid", "cancelled"].indexOf(data.status) >= 0 ? data.status : "draft";
    var doc = {
      id: existing ? existing.id : S().mkId(),
      kind: kind,
      number: existing ? existing.number : D().allocateNumber(state, kind, data.issueDate),
      clientId: data.clientId,
      projectId: str(data.projectId) || null,
      status: status,
      issueDate: data.issueDate,
      dueDate: S().isValidDateISO(data.dueDate) ? data.dueDate : null,
      currency: currency,
      items: items,
      discountMinor: discountMinor,
      taxRateBps: taxRateBps,
      totalMinor: 0,
      notes: str(data.notes).slice(0, 2000),
      sourceQuoteId: existing ? existing.sourceQuoteId || null : null,
      createdAt: existing ? existing.createdAt || "" : nowISO(),
      updatedAt: nowISO(),
    };
    var totals = D().computeTotals(doc);
    doc.discountMinor = totals.discountMinor;
    doc.totalMinor = totals.totalMinor;
    return { ok: true, document: doc };
  }

  function buildPayment(state, data, existing) {
    var base = state.settings.baseCurrency;
    if (!base) return { ok: false, error: "required" };
    if (!S().isValidDateISO(data.date)) return { ok: false, error: "required" };
    if (!D().isCurrency(data.currency)) return { ok: false, error: "invalidAmount" };
    var amountMinor = D().toMinor(str(data.amount), data.currency);
    if (amountMinor === null || amountMinor <= 0) return { ok: false, error: "invalidAmount" };

    var doc = null;
    if (str(data.documentId)) {
      doc = (state.documents || []).find(function (d) { return d.id === data.documentId; });
      if (doc && doc.currency !== data.currency) return { ok: false, error: "amountInDocCurrency" };
    }
    var rate = "1";
    var convertedMinor;
    if (data.currency === base) {
      convertedMinor = amountMinor;
    } else {
      rate = str(data.fxRateToBase);
      if (!rate) return { ok: false, error: "rateRequired" };
      convertedMinor = D().convertMinor(amountMinor, data.currency, rate, base);
      if (convertedMinor === null) return { ok: false, error: "rateRequired" };
    }
    return {
      ok: true,
      payment: {
        id: existing ? existing.id : S().mkId(),
        date: data.date,
        clientId: str(data.clientId) || (doc ? doc.clientId : null),
        projectId: str(data.projectId) || (doc ? doc.projectId || null : null),
        documentId: str(data.documentId) || null,
        amountMinor: amountMinor, currency: data.currency, fxRateToBase: rate,
        baseCurrency: base, convertedCurrency: base, convertedMinor: convertedMinor,
        source: str(data.source).slice(0, 80), note: str(data.note).slice(0, 1000),
        createdAt: existing ? existing.createdAt || "" : nowISO(),
      },
    };
  }

  function convertQuote(state, quote) {
    var copy = JSON.parse(JSON.stringify(quote));
    copy.id = S().mkId();
    copy.kind = "invoice";
    copy.status = "draft";
    copy.number = D().allocateNumber(state, "invoice", S().todayISO());
    copy.issueDate = S().todayISO();
    copy.sourceQuoteId = quote.id;
    copy.createdAt = nowISO();
    copy.updatedAt = nowISO();
    return copy;
  }

  /* Native bridge selection: prefer the in-app NativeFiles plugin (real file to
     Downloads / system print dialog in WebView); fall back to browser download. */
  function saveTextViaBridge(nativePlugin, payload, fallbackFn) {
    if (nativePlugin && typeof nativePlugin.saveText === "function") {
      return { method: "native", promise: Promise.resolve(nativePlugin.saveText(payload)) };
    }
    return { method: "fallback", promise: Promise.resolve(fallbackFn ? fallbackFn() : undefined) };
  }
  function printViaBridge(nativePlugin, payload, fallbackFn) {
    if (nativePlugin && typeof nativePlugin.printHtml === "function") {
      return { method: "native", promise: Promise.resolve(nativePlugin.printHtml(payload)) };
    }
    return { method: "fallback", promise: Promise.resolve(fallbackFn ? fallbackFn() : undefined) };
  }

  globalThis.FCApp = {
    parseRoute: parseRoute, buildClient: buildClient, buildProject: buildProject,
    buildDocument: buildDocument, buildPayment: buildPayment, convertQuote: convertQuote,
    saveTextViaBridge: saveTextViaBridge, printViaBridge: printViaBridge,
  };

  if (typeof document === "undefined") return;

  /* ---------- DOM wiring ---------- */
  var state = S().load();

  var unsaved = false;
  function showSaveErrorBanner() {
    if (document.getElementById("fc-save-error")) return;
    var banner = document.createElement("div");
    banner.id = "fc-save-error";
    banner.className = "alert error";
    banner.setAttribute("role", "alert");
    banner.textContent = tr("saveFailed");
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn small";
    btn.setAttribute("data-action", "export-json");
    btn.textContent = tr("backupJson");
    banner.appendChild(btn);
    document.body.prepend(banner);
  }
  function hideSaveErrorBanner() {
    var banner = document.getElementById("fc-save-error");
    if (banner) banner.remove();
  }
  function persist() {
    try {
      state = S().save(state);
      unsaved = false;
      hideSaveErrorBanner();
      return true;
    } catch (e) {
      // Keep the in-memory state: render() must not reload old storage over
      // it (see render guard), or this work would be silently discarded.
      unsaved = true;
      try { console.error("save failed", e); } catch (e2) { /* ignore */ }
      showSaveErrorBanner();
      return false;
    }
  }
  function langNow() { return UI().lang(state); }
  function tr(key) { return UI().t(state, key); }
  function findById(list, id) { return (list || []).find(function (x) { return x.id === id; }); }

  function redirect(hash) {
    if (location.hash === hash) render();
    else location.hash = hash;
  }

  function getNativeFiles() {
    try {
      return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.NativeFiles) || null;
    } catch (e) { return null; }
  }

  function getNativeBilling() {
    try {
      return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.NativeBilling) || null;
    } catch (e) { return null; }
  }

  function showToast(msg) {
    var old = document.getElementById("fc-toast");
    if (old) old.remove();
    var el = document.createElement("div");
    el.id = "fc-toast";
    el.className = "fc-toast";
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 4000);
  }

  function browserDownload(filename, text, mime) {
    var blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }

  function downloadText(filename, text, mime) {
    var res = saveTextViaBridge(getNativeFiles(), { filename: filename, content: text, mime: mime || "text/plain" }, function () {
      browserDownload(filename, text, mime);
    });
    res.promise.then(function () {
      showToast(tr("exported") + ": " + filename);
    }).catch(function (err) {
      try { console.error("native save failed, falling back", err); } catch (e) { /* ignore */ }
      browserDownload(filename, text, mime);
      showToast(tr("exported") + ": " + filename);
    });
  }

  function iframePrint(html) {
    var frame = document.createElement("iframe");
    frame.style.position = "fixed";
    frame.style.right = "0"; frame.style.bottom = "0";
    frame.style.width = "0"; frame.style.height = "0"; frame.style.border = "0";
    frame.srcdoc = html;
    frame.onload = function () {
      try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch (e) { /* print unavailable */ }
      setTimeout(function () { frame.remove(); }, 60000);
    };
    document.body.appendChild(frame);
  }

  function printDocument(doc) {
    var html = globalThis.FCPdf.documentPrintHtml(state, doc, state.payments);
    var jobName = String(doc.number || tr("invoice")).replace(/[\\/:*?"<>|]/g, "-");
    var res = printViaBridge(getNativeFiles(), { html: html, jobName: jobName }, function () {
      iframePrint(html);
    });
    res.promise.then(function () {
      showToast(tr("exportPdf") + ": " + jobName);
    }).catch(function (err) {
      try { console.error("native print failed, falling back", err); } catch (e) { /* ignore */ }
      iframePrint(html);
    });
  }

  function loadCloudPublic() {
    try {
      var raw = localStorage.getItem("fcCloud1");
      if (!raw) return null;
      var cfg = JSON.parse(raw);
      return cfg && cfg.endpoint ? { endpoint: cfg.endpoint, workerVersion: cfg.workerVersion || null, scriptName: cfg.scriptName || null } : null;
    } catch (e) { return null; }
  }

  function loadWorkflowLibrary() {
    try {
      var raw = localStorage.getItem("fcw1");
      var db = raw ? JSON.parse(raw) : {};
      return { workflows: db.workflows || [], versions: db.versions || [], executions: db.executions || [], agents: db.agents || [], bridges: db.bridges || [], pluginInstalls: db.pluginInstalls || [], pluginRepos: db.pluginRepos || [], credentials: db.credentials || [] };
    } catch (e) { return { workflows: [], versions: [], executions: [] }; }
  }

  function render() {
    if (!unsaved) state = S().load();
    var route = parseRoute(location.hash);
    document.documentElement.lang = langNow();
    document.documentElement.dir = langNow() === "ar" ? "rtl" : "ltr";
    document.title = tr("appName");

    var appEl = document.getElementById("app");
    var navEl = document.getElementById("nav");
    var html = "";

    if (!state.settings.baseCurrency || route.name === "setup") {
      html = UI().setupHtml(state);
      navEl.innerHTML = "";
    } else {
      navEl.innerHTML = UI().navHtml(state, location.hash);
      switch (route.name) {
        case "dashboard": html = UI().dashboardHtml(state); break;
        case "clients": html = UI().clientsHtml(state, route.query.q || ""); break;
        case "client-new":
          html = D().canAddClient(state) ? UI().clientFormHtml(state, null) : UI().paywallHtml(state);
          break;
        case "client-edit": html = UI().clientFormHtml(state, findById(state.clients, route.id)); break;
        case "client-detail": html = UI().clientDetailHtml(state, route.id); break;
        case "projects": html = UI().projectsHtml(state); break;
        case "project-new": html = UI().projectFormHtml(state, null, null, route.query.clientId || ""); break;
        case "project-edit": html = UI().projectFormHtml(state, findById(state.projects, route.id)); break;
        case "documents": html = UI().documentsHtml(state, route.query.kind || "", route.query.status || ""); break;
        case "document-new": html = UI().documentFormHtml(state, null, route.query); break;
        case "document-edit": html = UI().documentFormHtml(state, findById(state.documents, route.id), {}); break;
        case "document-detail": html = UI().documentDetailHtml(state, route.id); break;
        case "income": html = UI().incomeHtml(state); break;
        case "payment-new": html = UI().paymentFormHtml(state, null, null, route.query); break;
        case "workflows": html = UI().workflowsHtml(state, loadWorkflowLibrary()); break;
        case "workflow-build": html = UI().builderShellHtml(state, route.id); break;
        case "workflow-executions": html = UI().workflowExecutionsHtml(state, loadWorkflowLibrary(), route.id); break;
        case "credentials": html = UI().credentialsShellHtml(state, loadWorkflowLibrary()); break;
        case "plugins": html = UI().pluginsShellHtml(state, loadWorkflowLibrary()); break;
        case "mcp": html = UI().mcpShellHtml(state, loadWorkflowLibrary()); break;
        case "agents": html = UI().agentsHtml(state, loadWorkflowLibrary()); break;
        case "cloud-setup": html = UI().cloudSetupShellHtml(state); break;
        case "settings": html = UI().settingsHtml(state, loadCloudPublic()); break;
        default: html = UI().dashboardHtml(state);
      }
    }
    appEl.innerHTML = html;
    window.scrollTo(0, 0);
  }

  function formDataObj(form) {
    var data = {};
    new FormData(form).forEach(function (v, k) { data[k] = v; });
    return data;
  }
  function showError(form, msgKey) {
    var box = form.querySelector(".alert");
    if (!box) {
      box = document.createElement("div");
      box.className = "alert error";
      box.setAttribute("role", "alert");
      form.prepend(box);
    }
    box.textContent = tr(msgKey);
  }
  function upsert(listName, entity) {
    var list = state[listName];
    var i = list.findIndex(function (x) { return x.id === entity.id; });
    if (i >= 0) list[i] = entity; else list.push(entity);
  }

  document.addEventListener("submit", function (ev) {
    var form = ev.target;
    if (!form || !form.id) return;
    var data = formDataObj(form);

    if (form.id === "form-search") { ev.preventDefault(); redirect("#/clients?q=" + encodeURIComponent(data.q || "")); return; }

    if (form.id === "form-setup") {
      ev.preventDefault();
      if (!str(data.name)) { showError(form, "required"); return; }
      state.profile.name = str(data.name); state.profile.businessName = str(data.businessName);
      state.profile.email = str(data.email); state.profile.phone = str(data.phone);
      state.settings.baseCurrency = data.baseCurrency; state.settings.lang = data.lang === "en" ? "en" : "ar";
      persist(); redirect("#/dashboard"); return;
    }

    if (form.id === "form-workflow-new") {
      ev.preventDefault();
      var wfName = str(data.name);
      if (!wfName || !globalThis.FCBuilderModel) { showError(form, "required"); return; }
      var lib = globalThis.FCBuilderModel.createWorkflowLibrary(localStorage);
      lib.createWorkflow(wfName, globalThis.FCBuilderModel.createEmptyGraph(wfName)).then(function (res) {
        redirect("#/workflows/" + res.workflow.id + "/build");
      }).catch(function () { showError(form, "required"); });
      return;
    }

    if (form.id === "form-profile") {
      ev.preventDefault();
      state.profile.name = str(data.name); state.profile.businessName = str(data.businessName);
      state.profile.email = str(data.email); state.profile.phone = str(data.phone);
      state.profile.address = str(data.address); state.profile.taxId = str(data.taxId);
      state.settings.lang = data.lang === "en" ? "en" : "ar";
      state.settings.baseCurrency = data.baseCurrency || state.settings.baseCurrency;
      persist(); render(); return;
    }

    if (form.id === "form-rate") {
      ev.preventDefault();
      var rate = str(data.rateToBase);
      var parsed = D().parseDecimal(rate, 10);
      if (!D().isCurrency(data.currency) || !parsed || parsed.num <= 0n) { showError(form, "invalidAmount"); return; }
      state.settings.fxRatesManual[data.currency] = { rateToBase: rate, date: S().isValidDateISO(data.date) ? data.date : "" };
      persist(); render(); return;
    }

    if (form.id === "form-client") {
      ev.preventDefault();
      var existingC = data.id ? findById(state.clients, data.id) : null;
      if (!existingC && !D().canAddClient(state)) { redirect("#/settings"); return; }
      var rc = buildClient(state, data, existingC);
      if (!rc.ok) { showError(form, rc.error); return; }
      upsert("clients", rc.client); persist();
      redirect("#/clients/" + rc.client.id); return;
    }

    if (form.id === "form-project") {
      ev.preventDefault();
      var existingP = data.id ? findById(state.projects, data.id) : null;
      var rp = buildProject(state, data, existingP);
      if (!rp.ok) { showError(form, rp.error); return; }
      upsert("projects", rp.project); persist(); redirect("#/projects"); return;
    }

    if (form.id === "form-document") {
      ev.preventDefault();
      var existingD = data.id ? findById(state.documents, data.id) : null;
      var descs = form.querySelectorAll("[name='itemDesc']");
      var qtys = form.querySelectorAll("[name='itemQty']");
      var prices = form.querySelectorAll("[name='itemPrice']");
      data.items = [];
      for (var i = 0; i < descs.length; i++) {
        data.items.push({ desc: descs[i].value, qty: qtys[i] ? qtys[i].value : "", price: prices[i] ? prices[i].value : "" });
      }
      var rd = buildDocument(state, data, existingD);
      if (!rd.ok) { showError(form, rd.error); return; }
      upsert("documents", rd.document); persist();
      redirect("#/documents/" + rd.document.id); return;
    }

    if (form.id === "form-payment") {
      ev.preventDefault();
      var rpay = buildPayment(state, data, null);
      if (!rpay.ok) { showError(form, rpay.error); return; }
      state.payments.push(rpay.payment);
      // Close the linked invoice when fully covered.
      if (rpay.payment.documentId) {
        var linked = findById(state.documents, rpay.payment.documentId);
        if (linked && D().balanceMinor(linked, state.payments) <= 0) linked.status = "paid";
      }
      persist(); redirect("#/income"); return;
    }
  });

  document.addEventListener("click", function (ev) {
    var el = ev.target.closest("[data-action]");
    if (!el) return;
    var action = el.getAttribute("data-action");
    var id = el.getAttribute("data-id");

    if (action === "add-item") {
      var wrap = document.getElementById("items");
      var curSel = document.querySelector("[name='currency']");
      var tmp = document.createElement("div");
      tmp.innerHTML = UI().itemRowHtml(state, { desc: "", qty: "1", unitPriceMinor: null, _currency: curSel ? curSel.value : "USD" });
      wrap.appendChild(tmp.firstChild);
      return;
    }
    if (action === "remove-item") {
      var row = el.closest(".item-row");
      var rows = document.querySelectorAll(".item-row");
      if (row && rows.length > 1) row.remove();
      else if (row) row.querySelectorAll("input").forEach(function (i) { i.value = ""; });
      return;
    }
    if (action === "archive-client" || action === "activate-client") {
      var c = findById(state.clients, id);
      if (!c) return;
      if (action === "archive-client" && !confirm(tr("archiveConfirm"))) return;
      c.status = action === "archive-client" ? "archived" : "active";
      persist(); render(); return;
    }
    if (action === "delete-client") {
      if (!confirm(tr("deleteConfirm"))) return;
      var hasDocs = state.documents.some(function (d) { return d.clientId === id; });
      var hasProjects = state.projects.some(function (p) { return p.clientId === id; });
      if (hasDocs || hasProjects) {
        var cc = findById(state.clients, id);
        if (cc) cc.status = "archived";
        persist(); redirect("#/clients"); return;
      }
      state.clients = state.clients.filter(function (c) { return c.id !== id; });
      persist(); redirect("#/clients"); return;
    }
    if (action === "delete-payment") {
      if (!confirm(tr("deleteConfirm"))) return;
      var deletedPay = findById(state.payments, id);
      state.payments = state.payments.filter(function (p) { return p.id !== id; });
      // Re-open a fully-paid invoice whose last covering payment was deleted.
      if (deletedPay && deletedPay.documentId) {
        var linkedDoc = findById(state.documents, deletedPay.documentId);
        if (linkedDoc && linkedDoc.status === "paid" && D().balanceMinor(linkedDoc, state.payments) > 0) {
          linkedDoc.status = "sent";
        }
      }
      persist(); render(); return;
    }
    if (action === "delete-document") {
      var doc = findById(state.documents, id);
      if (!doc) return;
      if (doc.status === "draft") {
        if (!confirm(tr("deleteConfirm"))) return;
        state.documents = state.documents.filter(function (d) { return d.id !== id; });
      } else {
        if (!confirm(tr("deleteConfirm"))) return;
        doc.status = "cancelled";
      }
      persist(); redirect("#/documents"); return;
    }
    if (action === "mark-sent") {
      var d2 = findById(state.documents, id);
      if (d2 && d2.status === "draft") d2.status = "sent";
      persist(); render(); return;
    }
    if (action === "convert-quote") {
      var q = findById(state.documents, id);
      if (!q || q.kind !== "quote") return;
      var inv = convertQuote(state, q);
      state.documents.push(inv);
      persist(); redirect("#/documents/" + inv.id); return;
    }
    if (action === "print-doc") {
      var d3 = findById(state.documents, id);
      if (d3) printDocument(d3);
      return;
    }
    if (action === "delete-rate") {
      delete state.settings.fxRatesManual[el.getAttribute("data-cur")];
      persist(); render(); return;
    }
    if (action === "buy-lifetime" || action === "restore-purchases") {
      var method = action === "buy-lifetime" ? "purchase" : "restorePurchases";
      var started = globalThis.FCBilling.billingViaBridge(getNativeBilling(), method, {}, function () {
        showToast(tr("billingUnavailable"));
      });
      if (started.method === "fallback") return;
      started.promise.then(function (res) {
        var applied = globalThis.FCBilling.applyPurchaseResult(state, res);
        if (applied.ok) {
          state.entitlement = applied.entitlement;
          persist();
          showToast(tr("purchaseSuccess"));
          render();
        } else {
          showToast(tr(action === "buy-lifetime" ? "purchaseFailed" : "noPurchaseFound"));
        }
      }).catch(function () { showToast(tr("purchaseFailed")); });
      return;
    }
    if (action === "sync-cloud") {
      (async function () {
        try {
          var client = globalThis.FCCloudClient.defaultCloudClient();
          var rawDb = {};
          try { rawDb = JSON.parse(localStorage.getItem("fcw1") || "{}"); } catch (e2) { rawDb = {}; }
          var localDb = { workflows: rawDb.workflows || [], versions: rawDb.versions || [], executions: rawDb.executions || [] };
          await client.syncDefinitions(localDb);
          var cloud = await client.pullDefinitions();
          var merged = globalThis.FCCloudClient.mergeCloudIntoLocal(rawDb, cloud);
          localStorage.setItem("fcw1", JSON.stringify(merged.db));
          showToast(tr("syncDone"));
          render();
        } catch (e3) { showToast(tr("cloudNotLinked")); }
      })();
      return;
    }
    if (action === "export-json") {
      var stamp = S().todayISO().replace(/-/g, "");
      downloadText("freelancer-backup-" + stamp + ".json", globalThis.FCBackup.makeBackup(state), "application/json;charset=utf-8");
      return;
    }
    if (action === "export-csv") {
      var kindCsv = el.getAttribute("data-kind");
      var text = "";
      if (kindCsv === "clients") text = globalThis.FCBackup.clientsCsv(state.clients);
      else if (kindCsv === "projects") text = globalThis.FCBackup.projectsCsv(state.projects);
      else if (kindCsv === "documents") text = globalThis.FCBackup.documentsCsv(state.documents, state.payments, S().todayISO());
      else if (kindCsv === "payments") text = globalThis.FCBackup.paymentsCsv(state.payments);
      downloadText("freelancer-" + kindCsv + "-" + S().todayISO().replace(/-/g, "") + ".csv", "\ufeff" + text, "text/csv;charset=utf-8");
      return;
    }
  });

  document.addEventListener("change", function (ev) {
    if (ev.target.id === "pay-currency") {
      var grp = document.getElementById("fx-group");
      if (grp) grp.hidden = ev.target.value === state.settings.baseCurrency;
    }
    if (ev.target.id === "import-file") {
      var file = ev.target.files && ev.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var parsed = globalThis.FCBackup.parseBackup(String(reader.result || ""));
          if (!confirm(tr("restoreConfirm"))) { ev.target.value = ""; return; }
          S().backupCurrent();
          state = S().norm(parsed);
          persist();
          redirect("#/dashboard");
        } catch (e) {
          alert(tr("importFailed") + (e && e.message ? ": " + e.message : ""));
          ev.target.value = "";
        }
      };
      reader.readAsText(file);
    }
  });

  window.addEventListener("hashchange", render);
  render();

  // Silent restore: a reinstall/reinstall-on-new-phone user who already
  // bought lifetime gets unlocked without visiting Settings. Failures are
  // ignored (offline, no Play) - the locally stored entitlement governs.
  if (getNativeBilling()) {
    globalThis.FCBilling.billingViaBridge(getNativeBilling(), "restorePurchases", {}, null).promise.then(function (res) {
      var applied = globalThis.FCBilling.applyPurchaseResult(state, res);
      if (applied.ok && !(state.entitlement && state.entitlement.unlocked)) {
        state.entitlement = applied.entitlement;
        persist();
        render();
      }
    }).catch(function () { /* keep local entitlement */ });
  }
})();
