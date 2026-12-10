/* Freelancer Command domain: pure money/FX/status/entitlement logic. No DOM, no storage. */
(function () {
  "use strict";

  var EXPONENTS = { JPY: 0, KWD: 3, JOD: 3, BHD: 3, IQD: 3, OMR: 3, LYD: 3, TND: 3 };
  var CURRENCIES = ["USD", "EUR", "GBP", "SAR", "AED", "EGP", "KWD", "QAR", "JOD", "BHD", "OMR", "IQD", "LYD", "TND", "MAD", "TRY", "CHF", "CAD", "AUD", "CNY", "JPY", "INR", "PKR", "SGD"];
  var FREE_CLIENT_LIMIT = 3;

  function exponent(cur) {
    cur = String(cur || "").toUpperCase();
    return Object.prototype.hasOwnProperty.call(EXPONENTS, cur) ? EXPONENTS[cur] : 2;
  }
  function isCurrency(cur) {
    return typeof cur === "string" && /^[A-Z]{3}$/.test(cur);
  }

  /* Parse a non-negative decimal string into rational num/den (BigInt). null when malformed. */
  function parseDecimal(str, maxFrac) {
    if (typeof str !== "string") return null;
    var s = str.trim();
    var m = /^(\d+)?(?:\.(\d+))?$/.exec(s);
    if (!m || (m[1] === undefined && m[2] === undefined)) return null;
    var intPart = m[1] || "0";
    var fracPart = m[2] || "";
    if (maxFrac != null && fracPart.length > maxFrac) return null;
    return { num: BigInt(intPart + fracPart || "0"), den: BigInt(10 ** fracPart.length), frac: fracPart.length };
  }

  function roundHalfUpDiv(num, den) {
    var q = num / den;
    var r = num % den;
    if (r * 2n >= den) q += 1n;
    return q;
  }
  function toSafeNumber(big) {
    if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(big);
  }

  function toMinor(decimalStr, cur) {
    if (!isCurrency(String(cur || "").toUpperCase())) return null;
    var exp = exponent(cur);
    var p = parseDecimal(decimalStr, exp);
    if (!p) return null;
    // value * 10^exp = num * 10^(exp-frac) / den  (frac <= exp so exact)
    return toSafeNumber(p.num * BigInt(10 ** (exp - p.frac)));
  }

  function fromMinor(minor, cur) {
    if (!Number.isSafeInteger(minor)) return null;
    var exp = exponent(cur);
    var sign = minor < 0 ? "-" : "";
    var digits = String(Math.abs(minor));
    if (exp === 0) return sign + digits;
    digits = digits.padStart(exp + 1, "0");
    return sign + digits.slice(0, -exp) + "." + digits.slice(-exp);
  }

  function formatMoney(minor, cur, lang) {
    var major = fromMinor(minor, cur);
    if (major === null || !isCurrency(cur)) return String(minor);
    try {
      return new Intl.NumberFormat(lang === "en" ? "en-US-u-nu-latn" : "ar-EG-u-nu-latn", {
        style: "currency", currency: cur,
      }).format(Number(major));
    } catch (e) {
      return cur + " " + major;
    }
  }

  function formatMajor(majorStr, cur, lang) {
    var minor = toMinor(String(majorStr), cur);
    return minor === null ? String(majorStr) : formatMoney(minor, cur, lang);
  }

  /* convertedMinor = roundHalfUp(amountMinor * rate * 10^(expTo-expFrom)); rate = base units per 1 foreign unit. */
  function convertMinor(amountMinor, fromCur, rateStr, toCur) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) return null;
    if (!isCurrency(fromCur) || !isCurrency(toCur)) return null;
    var rate = parseDecimal(rateStr, 10);
    if (!rate || rate.num <= 0n) return null;
    var diff = exponent(toCur) - exponent(fromCur);
    var num = BigInt(amountMinor) * rate.num;
    var den = rate.den;
    if (diff >= 0) num *= BigInt(10 ** diff);
    else den *= BigInt(10 ** -diff);
    return toSafeNumber(roundHalfUpDiv(num, den));
  }

  function lineTotalMinor(qtyStr, unitPriceMinor) {
    var q = parseDecimal(qtyStr, 6);
    if (!q || q.num <= 0n || !Number.isSafeInteger(unitPriceMinor)) return null;
    return toSafeNumber(roundHalfUpDiv(BigInt(unitPriceMinor) * q.num, q.den));
  }

  function computeTotals(doc) {
    var items = Array.isArray(doc && doc.items) ? doc.items : [];
    var subtotal = 0n;
    for (var i = 0; i < items.length; i++) {
      var lt = lineTotalMinor(items[i].qty, items[i].unitPriceMinor);
      if (lt === null) lt = 0;
      subtotal += BigInt(lt);
    }
    var discount = BigInt(Number.isSafeInteger(doc.discountMinor) && doc.discountMinor > 0 ? doc.discountMinor : 0);
    if (discount > subtotal) discount = subtotal;
    var taxable = subtotal - discount;
    var bps = BigInt(Number.isSafeInteger(doc.taxRateBps) ? Math.min(10000, Math.max(0, doc.taxRateBps)) : 0);
    var tax = roundHalfUpDiv(taxable * bps, 10000n);
    var total = taxable + tax;
    return {
      subtotalMinor: toSafeNumber(subtotal),
      discountMinor: toSafeNumber(discount),
      taxMinor: toSafeNumber(tax),
      totalMinor: toSafeNumber(total),
    };
  }

  function paidMinorFor(docId, payments) {
    var sum = 0;
    (payments || []).forEach(function (p) {
      if (p.documentId === docId && Number.isSafeInteger(p.amountMinor)) sum += p.amountMinor;
    });
    return sum;
  }

  function balanceMinor(doc, payments) {
    var total = Number.isSafeInteger(doc.totalMinor) ? doc.totalMinor : computeTotals(doc).totalMinor || 0;
    var bal = total - paidMinorFor(doc.id, payments);
    return bal > 0 ? bal : 0;
  }

  function derivedStatus(doc, payments, todayISO) {
    if (doc.status === "cancelled") return "cancelled";
    if (doc.status === "draft") return "draft";
    var total = Number.isSafeInteger(doc.totalMinor) ? doc.totalMinor : computeTotals(doc).totalMinor || 0;
    var paid = paidMinorFor(doc.id, payments);
    if (total === 0 && (doc.status === "paid" || paid > 0)) return "paid";
    if (total > 0 && paid >= total) return "paid";
    if (doc.dueDate && todayISO && doc.dueDate < todayISO) return "overdue";
    return "sent";
  }

  function monthlyEarned(payments, monthYYYYMM, baseCurrency) {
    var sum = 0;
    (payments || []).forEach(function (p) {
      if (typeof p.date === "string" && p.date.slice(0, 7) === monthYYYYMM &&
          p.convertedCurrency === baseCurrency && Number.isSafeInteger(p.convertedMinor)) {
        sum += p.convertedMinor;
      }
    });
    return sum;
  }

  function unpaidByCurrency(documents, payments, todayISO) {
    var out = {};
    (documents || []).forEach(function (d) {
      if (d.kind !== "invoice") return;
      var st = derivedStatus(d, payments, todayISO);
      if (st !== "sent" && st !== "overdue") return;
      var bal = balanceMinor(d, payments);
      if (bal <= 0) return;
      out[d.currency] = (out[d.currency] || 0) + bal;
    });
    return out;
  }

  function activeClientCount(state) {
    return ((state && state.clients) || []).filter(function (c) { return c.status !== "archived"; }).length;
  }

  function canAddClient(state) {
    if (!state) return false;
    if (state.entitlement && state.entitlement.unlocked === true &&
        (state.entitlement.plan === "lifetime" || state.entitlement.plan === "annual")) return true;
    return activeClientCount(state) < FREE_CLIENT_LIMIT;
  }

  function allocateNumber(state, kind, dateISO) {
    var year = String(dateISO || "").slice(0, 4);
    if (!/^\d{4}$/.test(year)) year = String(new Date().getFullYear());
    if (!state.seq) state.seq = { invoice: {}, quote: {} };
    var bucket = kind === "quote" ? "quote" : "invoice";
    if (!state.seq[bucket]) state.seq[bucket] = {};
    var next = (Number.isSafeInteger(state.seq[bucket][year]) ? state.seq[bucket][year] : 0) + 1;
    state.seq[bucket][year] = next;
    var prefix = bucket === "quote" ? "QTE" : "INV";
    return prefix + "-" + year + "-" + String(next).padStart(4, "0");
  }

  function csvEscape(v) {
    var s = v === null || v === undefined ? "" : String(v);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  globalThis.FCDomain = {
    EXPONENTS: EXPONENTS, CURRENCIES: CURRENCIES, FREE_CLIENT_LIMIT: FREE_CLIENT_LIMIT,
    exponent: exponent, isCurrency: isCurrency, parseDecimal: parseDecimal,
    toMinor: toMinor, fromMinor: fromMinor, formatMoney: formatMoney, formatMajor: formatMajor,
    convertMinor: convertMinor, lineTotalMinor: lineTotalMinor, computeTotals: computeTotals,
    paidMinorFor: paidMinorFor, balanceMinor: balanceMinor, derivedStatus: derivedStatus,
    monthlyEarned: monthlyEarned, unpaidByCurrency: unpaidByCurrency,
    activeClientCount: activeClientCount, canAddClient: canAddClient,
    allocateNumber: allocateNumber, csvEscape: csvEscape,
  };
})();
