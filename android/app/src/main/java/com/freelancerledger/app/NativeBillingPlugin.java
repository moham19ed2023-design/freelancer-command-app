package com.freelancerledger.app;

import android.app.Activity;
import android.util.Base64;

import com.android.billingclient.api.AcknowledgePurchaseParams;
import com.android.billingclient.api.BillingClient;
import com.android.billingclient.api.BillingClientStateListener;
import com.android.billingclient.api.BillingFlowParams;
import com.android.billingclient.api.BillingResult;
import com.android.billingclient.api.PendingPurchasesParams;
import com.android.billingclient.api.ProductDetails;
import com.android.billingclient.api.Purchase;
import com.android.billingclient.api.PurchasesUpdatedListener;
import com.android.billingclient.api.QueryProductDetailsParams;
import com.android.billingclient.api.QueryPurchasesParams;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Collections;
import java.util.List;

/**
 * Google Play Billing for the one-time lifetime unlock
 * (product {@code com.freelancerledger.lifetime}, type INAPP — never a
 * subscription). The JS side decides entitlements from the owned/not-owned
 * result only; payment details stay inside Google Play.
 *
 * Before first release: create the product in Play Console and paste the
 * app licensing public key (Monetize > setup > Licensing) into
 * PLAY_PUBLIC_KEY_B64 below. That key is PUBLIC (safe to commit). While it
 * is empty, purchase results from BillingClient itself are accepted —
 * see docs/RELEASE_RUNBOOK.md (Billing section).
 */
@CapacitorPlugin(name = "NativeBilling")
public class NativeBillingPlugin extends Plugin {

    private static final String PRODUCT_ID = "com.freelancerledger.lifetime";
    private static final String PLAY_PUBLIC_KEY_B64 = "";

    private BillingClient billingClient;
    private PluginCall pendingPurchaseCall;
    private PluginCall pendingSetupCall;
    private Runnable pendingReady;

    private final PurchasesUpdatedListener purchasesListener = (billingResult, purchases) -> {
        PluginCall call = pendingPurchaseCall;
        pendingPurchaseCall = null;
        if (call == null) return;
        int code = billingResult.getResponseCode();
        if (code == com.android.billingclient.api.BillingResponseCode.ITEM_ALREADY_OWNED) {
            restoreInternal(call);
            return;
        }
        if (code != com.android.billingclient.api.BillingResponseCode.OK || purchases == null) {
            call.reject("purchase_failed:" + billingResult.getDebugMessage());
            return;
        }
        for (Purchase purchase : purchases) {
            if (isOwnedLifetime(purchase)) {
                grant(call, purchase);
                return;
            }
        }
        call.reject("no_purchase");
    };

    @PluginMethod
    public void purchase(PluginCall call) {
        pendingPurchaseCall = call;
        withBillingClient(call, () -> queryLifetimeDetails(call, details -> {
            if (details == null) {
                pendingPurchaseCall = null;
                call.reject("product_not_found");
                return;
            }
            List<ProductDetails.OneTimePurchaseOfferDetails> offers =
                    details.getOneTimePurchaseOfferDetailsList();
            if (offers == null || offers.isEmpty()) {
                pendingPurchaseCall = null;
                call.reject("no_offer");
                return;
            }
            BillingFlowParams.ProductDetailsParams productParams =
                    BillingFlowParams.ProductDetailsParams.newBuilder()
                            .setProductDetails(details)
                            .setOfferToken(offers.get(0).getOfferToken())
                            .build();
            BillingFlowParams flowParams = BillingFlowParams.newBuilder()
                    .setProductDetailsParamsList(Collections.singletonList(productParams))
                    .build();
            Activity activity = getActivity();
            if (activity == null) {
                pendingPurchaseCall = null;
                call.reject("no_activity");
                return;
            }
            activity.runOnUiThread(() -> {
                BillingResult result = billingClient.launchBillingFlow(activity, flowParams);
                if (result.getResponseCode() != com.android.billingclient.api.BillingResponseCode.OK) {
                    pendingPurchaseCall = null;
                    call.reject("launch_failed:" + result.getDebugMessage());
                }
            });
        }));
    }

    @PluginMethod
    public void restorePurchases(PluginCall call) {
        withBillingClient(call, () -> restoreInternal(call));
    }

    private void restoreInternal(PluginCall call) {
        billingClient.queryPurchasesAsync(
                QueryPurchasesParams.newBuilder()
                        .setProductType(ProductDetails.ProductType.INAPP)
                        .build(),
                (billingResult, purchases) -> {
                    if (billingResult.getResponseCode() != com.android.billingclient.api.BillingResponseCode.OK) {
                        call.reject("restore_failed:" + billingResult.getDebugMessage());
                        return;
                    }
                    if (purchases != null) {
                        for (Purchase purchase : purchases) {
                            if (isOwnedLifetime(purchase)) {
                                grant(call, purchase);
                                return;
                            }
                        }
                    }
                    JSObject ret = new JSObject();
                    ret.put("owned", false);
                    ret.put("productId", PRODUCT_ID);
                    call.resolve(ret);
                });
    }

    private interface DetailsCallback {
        void onDetails(ProductDetails details);
    }

    private void queryLifetimeDetails(PluginCall call, DetailsCallback callback) {
        QueryProductDetailsParams params = QueryProductDetailsParams.newBuilder()
                .setProductList(Collections.singletonList(
                        QueryProductDetailsParams.Product.newBuilder()
                                .setProductId(PRODUCT_ID)
                                .setProductType(ProductDetails.ProductType.INAPP)
                                .build()))
                .build();
        billingClient.queryProductDetailsAsync(params, (billingResult, productDetailsList) -> {
            if (billingResult.getResponseCode() != com.android.billingclient.api.BillingResponseCode.OK
                    || productDetailsList == null) {
                callback.onDetails(null);
                return;
            }
            for (ProductDetails details : productDetailsList) {
                if (PRODUCT_ID.equals(details.getProductId())) {
                    callback.onDetails(details);
                    return;
                }
            }
            callback.onDetails(null);
        });
    }

    private void withBillingClient(PluginCall call, Runnable onReady) {
        if (billingClient != null && billingClient.isReady()) {
            onReady.run();
            return;
        }
        pendingReady = onReady;
        pendingSetupCall = call;
        if (billingClient == null) {
            billingClient = BillingClient.newBuilder(getContext())
                    .setListener(purchasesListener)
                    .enablePendingPurchases(PendingPurchasesParams.newBuilder()
                            .enableOneTimeProducts()
                            .build())
                    .enableAutoServiceReconnection()
                    .build();
        }
        billingClient.startConnection(new BillingClientStateListener() {
            @Override
            public void onBillingSetupFinished(BillingResult billingResult) {
                Runnable ready = pendingReady;
                PluginCall pending = pendingSetupCall;
                pendingReady = null;
                pendingSetupCall = null;
                if (billingResult.getResponseCode() == com.android.billingclient.api.BillingResponseCode.OK) {
                    if (ready != null) ready.run();
                } else if (pending != null) {
                    pending.reject("billing_unavailable:" + billingResult.getDebugMessage());
                }
            }

            @Override
            public void onBillingServiceDisconnected() {
                // enableAutoServiceReconnection retries setup automatically.
            }
        });
    }

    private boolean isOwnedLifetime(Purchase purchase) {
        return purchase.getProducts() != null
                && purchase.getProducts().contains(PRODUCT_ID)
                && purchase.getPurchaseState() == Purchase.PurchaseState.PURCHASED;
    }

    private void grant(PluginCall call, Purchase purchase) {
        if (!verifyPurchase(purchase)) {
            call.reject("signature_verification_failed");
            return;
        }
        if (!purchase.isAcknowledged()) {
            AcknowledgePurchaseParams ackParams = AcknowledgePurchaseParams.newBuilder()
                    .setPurchaseToken(purchase.getPurchaseToken())
                    .build();
            billingClient.acknowledgePurchase(ackParams, billingResult -> {
                if (billingResult.getResponseCode() == com.android.billingclient.api.BillingResponseCode.OK) {
                    resolveOwned(call);
                } else {
                    call.reject("ack_failed:" + billingResult.getDebugMessage());
                }
            });
        } else {
            resolveOwned(call);
        }
    }

    private void resolveOwned(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("owned", true);
        ret.put("productId", PRODUCT_ID);
        call.resolve(ret);
    }

    private boolean verifyPurchase(Purchase purchase) {
        if (PLAY_PUBLIC_KEY_B64 == null || PLAY_PUBLIC_KEY_B64.isEmpty()) {
            return true;
        }
        try {
            KeyFactory keyFactory = KeyFactory.getInstance("RSA");
            PublicKey publicKey = keyFactory.generatePublic(
                    new X509EncodedKeySpec(Base64.decode(PLAY_PUBLIC_KEY_B64, Base64.DEFAULT)));
            Signature signature = Signature.getInstance("SHA1withRSA");
            signature.initVerify(publicKey);
            signature.update(purchase.getOriginalJson().getBytes(StandardCharsets.UTF_8));
            return signature.verify(Base64.decode(purchase.getSignature(), Base64.DEFAULT));
        } catch (Exception e) {
            return false;
        }
    }
}
