/* Freelancer Command state: single versioned JSON in localStorage, normalized on every load.
   Pattern mirrors proven hidden-tasks local-first design: def()/norm()/save() + corrupt raw preserved to .bak */
(function () {
  "use strict";
  var KEY = "fc1";
  var SCHEMA = 2; // sv2: OMR/LYD/TND corrected to 3-decimal exponents (sv1 stored 2-decimal values)
  var D = function () { return globalThis.FCDomain; };

  function mkId() {
    try {
      var a = new Uint8Array(12);
      crypto.getRandomValues(a);
      return Array.from(a, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    } catch (e) {
      return (Date.now().toString(16) + Math.random().toString(16).slice(2)).padEnd(24, "0").slice(0, 24);
    }
  }
  function isId(x) { return typeof x === "string" && /^[a-f0-9]{16,64}$/.test(x); }

  function todayISO(date) {
    var d = date || new Date();
    var m = String(d.getMonth() + 1).padStart(2, "0");
    var day = String(d.getDate()).padStart(2, "0");
    return d.getFullYear() + "-" + m + "-" + day;
  }
  function isValidDateISO(s) {
    if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    var p = s.split("-").map(Number);
    var d = new Date(p[0], p[1] - 1, p[2]);
    return d.getFullYear() === p[0] && d.getMonth() === p[1] - 1 && d.getDate() === p[2];
  }

  function def() {
    return {
      sv: SCHEMA,
      settings: { lang: "ar", baseCurrency: "", fxRatesManual: {} },
      profile: { name: "", businessName: "", email: "", phone: "", address: "", taxId: "" },
      entitlement: { unlocked: false, plan: null, expiresAt: null },
      seq: { invoice: {}, quote: {} },
      clients: [], projects: [], documents: [], payments: [],
    };
  }

  function sStr(v, max) {
    if (typeof v !== "string") return "";
    return v.trim().slice(0, max || 200);
  }
  function sMinor(v) {
    return Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  function sDateOrNull(v) { return isValidDateISO(v) ? v : null; }
  function sTs(v) { return typeof v === "string" ? v.slice(0, 40) : ""; }
  function sEnum(v, allowed, fallback) { return allowed.indexOf(v) >= 0 ? v : fallback; }
  function sCurrency(v) {
    if (typeof v !== "string") return null;
    var u = v.trim().toUpperCase();
    var dom = D();
    return dom && dom.isCurrency(u) ? u : null;
  }
  function isPlain(o) { return !!o && typeof o === "object" && !Array.isArray(o); }

  function normClients(list) {
    var out = [], seen = {};
    (Array.isArray(list) ? list : []).forEach(function (c) {
      if (!isPlain(c)) return;
      var name = sStr(c.name, 120);
      if (!name) return;
      var id = isId(c.id) ? c.id : mkId();
      if (seen[id]) return;
      seen[id] = true;
      out.push({
        id: id, name: name, contactName: sStr(c.contactName, 120),
        email: sStr(c.email, 160), phone: sStr(c.phone, 40), notes: sStr(c.notes, 1000),
        status: sEnum(c.status, ["active", "archived"], "active"),
        createdAt: sTs(c.createdAt), updatedAt: sTs(c.updatedAt),
      });
    });
    return out;
  }

  function normProjects(list) {
    var dom = D();
    var out = [], seen = {};
    (Array.isArray(list) ? list : []).forEach(function (p) {
      if (!isPlain(p)) return;
      var name = sStr(p.name, 160);
      if (!name || typeof p.clientId !== "string" || !p.clientId) return;
      var id = isId(p.id) ? p.id : mkId();
      if (seen[id]) return;
      seen[id] = true;
      var price = sMinor(p.priceMinor);
      var cur = sCurrency(p.currency);
      out.push({
        id: id, clientId: p.clientId.slice(0, 64), name: name, notes: sStr(p.notes, 1000),
        priceMinor: price, currency: price === null ? null : cur,
        deadline: sDateOrNull(p.deadline),
        status: sEnum(p.status, ["planned", "active", "completed", "cancelled"], "planned"),
        createdAt: sTs(p.createdAt), updatedAt: sTs(p.updatedAt),
      });
    });
    return out;
  }

  function normItems(list) {
    var dom = D();
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (it) {
      if (!isPlain(it)) return;
      var desc = sStr(it.desc, 300);
      var unit = sMinor(it.unitPriceMinor);
      var qty = typeof it.qty === "string" ? it.qty.trim() : String(it.qty == null ? "" : it.qty);
      if (!desc || unit === null) return;
      var lt = dom ? dom.lineTotalMinor(qty, unit) : null;
      if (lt === null) return;
      out.push({ desc: desc, qty: qty, unitPriceMinor: unit, lineTotalMinor: lt });
    });
    return out;
  }

  function normDocuments(list) {
    var dom = D();
    var out = [], seen = {};
    (Array.isArray(list) ? list : []).forEach(function (d) {
      if (!isPlain(d)) return;
      if (typeof d.clientId !== "string" || !d.clientId) return;
      var kind = sEnum(d.kind, ["quote", "invoice"], "invoice");
      var currency = sCurrency(d.currency);
      if (!currency) return;
      var id = isId(d.id) ? d.id : mkId();
      if (seen[id]) return;
      seen[id] = true;
      var doc = {
        id: id, kind: kind, number: sStr(d.number, 32), clientId: d.clientId.slice(0, 64),
        projectId: typeof d.projectId === "string" && d.projectId ? d.projectId.slice(0, 64) : null,
        status: sEnum(d.status, ["draft", "sent", "paid", "cancelled"], "draft"),
        issueDate: sDateOrNull(d.issueDate) || todayISO(),
        dueDate: sDateOrNull(d.dueDate),
        currency: currency,
        items: normItems(d.items),
        discountMinor: sMinor(d.discountMinor) || 0,
        taxRateBps: Number.isSafeInteger(d.taxRateBps) ? Math.min(10000, Math.max(0, d.taxRateBps)) : 0,
        totalMinor: 0, notes: sStr(d.notes, 2000),
        sourceQuoteId: typeof d.sourceQuoteId === "string" && d.sourceQuoteId ? d.sourceQuoteId.slice(0, 64) : null,
        createdAt: sTs(d.createdAt), updatedAt: sTs(d.updatedAt),
      };
      if (dom) {
        var t = dom.computeTotals(doc);
        doc.discountMinor = t.discountMinor;
        doc.totalMinor = t.totalMinor;
        doc.items.forEach(function (it, i) { it.lineTotalMinor = dom.lineTotalMinor(it.qty, it.unitPriceMinor); });
      }
      out.push(doc);
    });
    return out;
  }

  function normPayments(list, baseCurrency) {
    var dom = D();
    var out = [], seen = {};
    (Array.isArray(list) ? list : []).forEach(function (p) {
      if (!isPlain(p)) return;
      var amount = sMinor(p.amountMinor);
      if (amount === null || amount <= 0) return;
      var payCur = sCurrency(p.currency);
      if (!dom || !payCur) return;
      if (!isValidDateISO(p.date)) return;
      var id = isId(p.id) ? p.id : mkId();
      if (seen[id]) return;
      seen[id] = true;
      var baseSnap = sCurrency(p.baseCurrency) || sCurrency(baseCurrency) || payCur;
      var rate = typeof p.fxRateToBase === "string" && p.fxRateToBase.trim() ? p.fxRateToBase.trim() : "1";
      // Snapshot is sacred: keep a valid stored convertedMinor untouched.
      var converted = sMinor(p.convertedMinor);
      var convCur = sCurrency(p.convertedCurrency) || baseSnap;
      if (converted === null) {
        converted = payCur === baseSnap ? amount : dom.convertMinor(amount, payCur, rate, baseSnap);
        convCur = baseSnap;
      }
      if (converted === null) return;
      out.push({
        id: id, date: p.date,
        clientId: typeof p.clientId === "string" && p.clientId ? p.clientId.slice(0, 64) : null,
        projectId: typeof p.projectId === "string" && p.projectId ? p.projectId.slice(0, 64) : null,
        documentId: typeof p.documentId === "string" && p.documentId ? p.documentId.slice(0, 64) : null,
        amountMinor: amount, currency: payCur, fxRateToBase: rate,
        baseCurrency: baseSnap, convertedCurrency: convCur, convertedMinor: converted,
        source: sStr(p.source, 80), note: sStr(p.note, 1000), createdAt: sTs(p.createdAt),
      });
    });
    return out;
  }

  function norm(input) {
    var s = def();
    if (!isPlain(input)) return s;
    var allowed = ["settings", "profile", "entitlement", "seq", "clients", "projects", "documents", "payments"];
    allowed.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(input, k)) s[k] = input[k];
    });

    // settings
    var dom = D();
    var setIn = isPlain(s.settings) ? s.settings : {};
    var fx = {};
    if (isPlain(setIn.fxRatesManual)) {
      Object.keys(setIn.fxRatesManual).forEach(function (curKey) {
        var cur = sCurrency(curKey);
        var e = setIn.fxRatesManual[curKey];
        if (dom && cur && isPlain(e) && dom.parseDecimal(String(e.rateToBase), 10) &&
            dom.parseDecimal(String(e.rateToBase), 10).num > 0n) {
          fx[cur] = { rateToBase: String(e.rateToBase).trim(), date: sDateOrNull(e.date) || "" };
        }
      });
    }
    s.settings = {
      lang: setIn.lang === "en" ? "en" : "ar",
      baseCurrency: sCurrency(setIn.baseCurrency) || "",
      fxRatesManual: fx,
    };

    var profIn = isPlain(s.profile) ? s.profile : {};
    s.profile = {
      name: sStr(profIn.name, 120), businessName: sStr(profIn.businessName, 160),
      email: sStr(profIn.email, 160), phone: sStr(profIn.phone, 40),
      address: sStr(profIn.address, 300), taxId: sStr(profIn.taxId, 60),
    };

    var entIn = isPlain(s.entitlement) ? s.entitlement : {};
    var plan = sEnum(entIn.plan, ["lifetime", "annual"], null);
    s.entitlement = {
      unlocked: entIn.unlocked === true && plan !== null,
      plan: plan, expiresAt: sDateOrNull(entIn.expiresAt),
    };

    var seqIn = isPlain(s.seq) ? s.seq : {};
    function normSeq(bucket) {
      var o = {};
      if (isPlain(bucket)) Object.keys(bucket).forEach(function (y) {
        if (/^\d{4}$/.test(y) && Number.isSafeInteger(bucket[y]) && bucket[y] >= 0) o[y] = bucket[y];
      });
      return o;
    }
    s.seq = { invoice: normSeq(seqIn.invoice), quote: normSeq(seqIn.quote) };

    s.clients = normClients(s.clients);
    s.projects = normProjects(s.projects);
    s.documents = normDocuments(s.documents);
    s.payments = normPayments(s.payments, s.settings.baseCurrency);

    // One-time sv1 -> sv2 migration: sv1 encoded OMR/LYD/TND minor units at
    // 2 decimals; scale by 10 so the stored major value is unchanged.
    // Runs only when the incoming sv is not already 2, so it never re-scales.
    if (dom && (!isPlain(input) || input.sv !== 2)) {
      var THREE = { OMR: 1, LYD: 1, TND: 1 };
      var scale10 = function (v) {
        return Number.isSafeInteger(v) && Number.isSafeInteger(v * 10) ? v * 10 : v;
      };
      s.projects.forEach(function (p) {
        if (THREE[p.currency] && p.priceMinor !== null) p.priceMinor = scale10(p.priceMinor);
      });
      s.documents.forEach(function (d) {
        if (THREE[d.currency]) {
          d.items.forEach(function (it) { it.unitPriceMinor = scale10(it.unitPriceMinor); });
          d.discountMinor = scale10(d.discountMinor || 0);
        }
        var t = dom.computeTotals(d);
        d.discountMinor = t.discountMinor;
        d.totalMinor = t.totalMinor;
        d.items.forEach(function (it) { it.lineTotalMinor = dom.lineTotalMinor(it.qty, it.unitPriceMinor); });
      });
      s.payments.forEach(function (p) {
        if (THREE[p.currency]) p.amountMinor = scale10(p.amountMinor);
        if (THREE[p.convertedCurrency]) p.convertedMinor = scale10(p.convertedMinor);
      });
    }
    s.sv = SCHEMA;
    return s;
  }

  function defaultStorage() {
    try { return typeof localStorage !== "undefined" ? localStorage : null; } catch (e) { return null; }
  }

  function load(storage) {
    var store = storage || defaultStorage();
    if (!store) return def();
    var raw = null;
    try { raw = store.getItem(KEY); } catch (e) { return def(); }
    if (!raw) return def();
    try {
      return norm(JSON.parse(raw));
    } catch (e) {
      try { store.setItem(KEY + ".bak", raw); } catch (e2) { /* ignore */ }
      return def();
    }
  }

  function save(state, storage) {
    var store = storage || defaultStorage();
    var clean = norm(state);
    if (store) {
      store.setItem(KEY, JSON.stringify(clean)); // quota/unavailable must surface, never silently lose work
    }
    return clean;
  }

  function backupCurrent(storage) {
    var store = storage || defaultStorage();
    if (!store) return null;
    try {
      var raw = store.getItem(KEY);
      if (raw) store.setItem(KEY + ".bak", raw);
      return raw;
    } catch (e) { return null; }
  }

  globalThis.FCState = {
    KEY: KEY, SCHEMA: SCHEMA, def: def, norm: norm, load: load, save: save,
    backupCurrent: backupCurrent, mkId: mkId, isId: isId,
    todayISO: todayISO, isValidDateISO: isValidDateISO,
  };
})();
