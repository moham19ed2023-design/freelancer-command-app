package com.freelancercommand.app;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.provider.MediaStore;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Small built-in bridge so exports and PDF printing work inside the Capacitor WebView,
 * where Blob downloads and window.print() are no-ops:
 *  - saveText: writes a real file into the public Downloads folder (MediaStore on API 29+).
 *  - printHtml: opens the Android system print dialog for the given HTML
 *    (user can pick "Save as PDF"), which handles Arabic shaping via WebView.
 * No extra npm dependencies.
 */
@CapacitorPlugin(name = "NativeFiles")
public class NativeFilesPlugin extends Plugin {

    private WebView printWebView;

    private static String sanitize(String s, String fallback) {
        if (s == null) return fallback;
        String t = s.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        return t.isEmpty() ? fallback : t;
    }

    @PluginMethod
    public void saveText(PluginCall call) {
        final String filename = sanitize(call.getString("filename"), "export.txt");
        final String content = call.getString("content", "");
        final String mime = call.getString("mime", "text/plain");
        new Thread(() -> {
            try {
                String location = writeToDownloads(filename, content, mime);
                JSObject ret = new JSObject();
                ret.put("filename", filename);
                ret.put("location", location);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("save failed: " + e.getMessage(), e);
            }
        }).start();
    }

    private String writeToDownloads(String filename, String content, String mime) throws IOException {
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues cv = new ContentValues();
            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
            cv.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            cv.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri uri = ctx.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
            if (uri == null) throw new IOException("MediaStore insert returned null");
            try (OutputStream os = ctx.getContentResolver().openOutputStream(uri)) {
                if (os == null) throw new IOException("Could not open output stream");
                os.write(bytes);
            }
            cv.clear();
            cv.put(MediaStore.MediaColumns.IS_PENDING, 0);
            ctx.getContentResolver().update(uri, cv, null, null);
            return uri.toString();
        } else {
            File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            if (!dir.exists()) dir.mkdirs();
            File file = new File(dir, filename);
            try (FileOutputStream fos = new FileOutputStream(file)) {
                fos.write(bytes);
            }
            return file.getAbsolutePath();
        }
    }

    @PluginMethod
    public void printHtml(PluginCall call) {
        final String html = call.getString("html", "");
        final String jobName = sanitize(call.getString("jobName"), "Document");
        Activity act = getActivity();
        if (act == null) {
            call.reject("no activity");
            return;
        }
        act.runOnUiThread(() -> {
            try {
                cleanupPrintWebView();
                final WebView webView = new WebView(act);
                printWebView = webView;
                webView.getSettings().setJavaScriptEnabled(false);
                ViewGroup.LayoutParams lp = new ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
                act.addContentView(webView, lp);
                webView.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageFinished(WebView view, String url) {
                        try {
                            PrintManager pm = (PrintManager) act.getSystemService(Context.PRINT_SERVICE);
                            PrintAttributes attrs = new PrintAttributes.Builder()
                                    .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                                    .build();
                            pm.print(jobName, view.createPrintDocumentAdapter(jobName), attrs);
                            call.resolve(new JSObject());
                        } catch (Exception e) {
                            call.reject("print failed: " + e.getMessage(), e);
                        }
                        // Keep the WebView alive while the spooler lays out/writes, then clean up.
                        new Handler(Looper.getMainLooper()).postDelayed(
                                NativeFilesPlugin.this::cleanupPrintWebView, 120000);
                    }
                });
                webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
            } catch (Exception e) {
                call.reject("print failed: " + e.getMessage(), e);
                cleanupPrintWebView();
            }
        });
    }

    private void cleanupPrintWebView() {
        if (printWebView != null) {
            try {
                if (printWebView.getParent() instanceof ViewGroup) {
                    ((ViewGroup) printWebView.getParent()).removeView(printWebView);
                }
            } catch (Exception ignored) {
            }
            try {
                printWebView.destroy();
            } catch (Exception ignored) {
            }
            printWebView = null;
        }
    }
}
