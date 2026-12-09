package com.freelancerledger.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeFilesPlugin.class);
        registerPlugin(NativeBillingPlugin.class);
        registerPlugin(NativeSecureStorePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
