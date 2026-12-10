/* Lifetime billing: pure product/entitlement logic plus native bridge
   selection. The actual Google Play purchase happens in the native
   NativeBillingPlugin; this module never sees payment details. */
(function () {
  "use strict";
  var PRODUCT_ID = "com.freelancerledger.lifetime";

  function lifetimeEntitlement() {
    return { unlocked: true, plan: "lifetime", expiresAt: null };
  }

  /* Grant the lifetime entitlement only for an owned lifetime product. */
  function applyPurchaseResult(state, result) {
    var current = (state && state.entitlement) || { unlocked: false, plan: null, expiresAt: null };
    if (result && result.owned === true && result.productId === PRODUCT_ID) {
      return { ok: true, entitlement: lifetimeEntitlement() };
    }
    return { ok: false, entitlement: current };
  }

  function billingViaBridge(nativePlugin, methodName, payload, fallbackFn) {
    if (nativePlugin && typeof nativePlugin[methodName] === "function") {
      try {
        return { method: "native", promise: Promise.resolve(nativePlugin[methodName](payload)) };
      } catch (e) {
        return { method: "native", promise: Promise.reject(e) };
      }
    }
    return { method: "fallback", promise: Promise.resolve(fallbackFn ? fallbackFn() : undefined) };
  }

  globalThis.FCBilling = {
    PRODUCT_ID: PRODUCT_ID,
    lifetimeEntitlement: lifetimeEntitlement,
    applyPurchaseResult: applyPurchaseResult,
    billingViaBridge: billingViaBridge,
  };
})();
