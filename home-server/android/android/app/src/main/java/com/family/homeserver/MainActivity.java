package com.family.homeserver;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.text.InputType;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.widget.EditText;
import android.widget.Toast;

import com.getcapacitor.BridgeActivity;

import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends BridgeActivity {

    private static final String PREFS = "homeserver";
    private static final String KEY_SERVER_URL = "server_url";
    // Canonical Centrino LAN default (project-local override per docs/HOME-SERVER-ANDROID-APP-PLAN.md).
    // The build-time baked URL (capacitor.config server.url) is only a fallback.
    private static final String DEFAULT_SERVER_URL = "http://192.168.10.8:8080";

    private boolean downloadListenerRegistered = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        registerDownloadListener();
        initServerUrl();
    }

    // Download bridge (Phase 2, 2026-12-13): the web UI downloads via plain
    // <a href="/api/files/content?..." download> anchors (card menu + preview
    // modal). Capacitor's WebView ignores those by default (verified on device:
    // tap Download -> nothing saved). Route them through DownloadManager with
    // the WebView cookie jar attached so the home_session cookie authenticates.
    private void registerDownloadListener() {
        if (!downloadListenerRegistered && getBridge() != null && getBridge().getWebView() != null) {
            downloadListenerRegistered = true;
            getBridge().getWebView().setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
                String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
                // Server serves files via /api/files/content?path=<dir>/<name>, so
                // guessFileName yields "content.png". Prefer the real basename.
                try {
                    String pathParam = Uri.parse(url).getQueryParameter("path");
                    if (pathParam != null && !pathParam.isEmpty()) {
                        String base = pathParam.substring(pathParam.lastIndexOf('/') + 1);
                        if (!base.isEmpty()) fileName = base;
                    }
                } catch (Exception ignored) { }
                DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                String cookies = CookieManager.getInstance().getCookie(url);
                if (cookies != null) {
                    request.addRequestHeader("Cookie", cookies);
                }
                request.addRequestHeader("User-Agent", userAgent);
                request.setTitle(fileName);
                request.setDescription("Home Server download");
                request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "HomeServer/" + fileName);
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(request);
                    Toast.makeText(this, "Downloading " + fileName, Toast.LENGTH_SHORT).show();
                }
            });
        }
    }

    // Runtime server URL (Phase 3, 2026-12-13): first run asks for the server
    // address (replaces rebuild-to-change-IP); the choice persists in
    // SharedPreferences and overrides the build-time baked URL. A background
    // /api/health probe shows a Retry/Change dialog when unreachable, instead
    // of the bare WebView error page.
    private void initServerUrl() {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String saved = prefs.getString(KEY_SERVER_URL, null);
        if (saved == null || saved.isEmpty()) {
            showServerDialog(DEFAULT_SERVER_URL, "Connect to your Home Server",
                    "Enter the server address (example: http://192.168.10.8:8080). "
                            + "Leave as-is if you are not sure; you can change it later by clearing app storage.",
                    (url) -> {
                        saveAndLoad(url);
                    });
        } else {
            applyServerUrl(saved);
        }
    }

    private void saveAndLoad(String url) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_SERVER_URL, url).apply();
        applyServerUrl(url);
    }

    private void applyServerUrl(String url) {
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().loadUrl(url);
        }
        checkHealth(url);
    }

    private void checkHealth(String baseUrl) {
        new Thread(() -> {
            boolean ok = false;
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(baseUrl + "/api/health").openConnection();
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(4000);
                conn.setRequestMethod("GET");
                ok = conn.getResponseCode() == 200;
                conn.disconnect();
            } catch (Exception ignored) { }
            if (!ok) {
                runOnUiThread(() -> showServerDialog(baseUrl, "Can't reach Home Server",
                        "No response from " + baseUrl + ".\nCheck the server is on and the phone is on the same Wi-Fi, then retry or change the address.",
                        (url) -> saveAndLoad(url), () -> applyServerUrl(baseUrl)));
            }
        }).start();
    }

    private interface UrlCallback { void onUrl(String url); }

    private void showServerDialog(String initial, String title, String message, UrlCallback onSave) {
        showServerDialog(initial, title, message, onSave, null);
    }

    private void showServerDialog(String initial, String title, String message, UrlCallback onSave, Runnable onCancel) {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(initial);
        input.setSelection(initial.length());
        AlertDialog.Builder builder = new AlertDialog.Builder(this)
                .setTitle(title)
                .setMessage(message)
                .setView(input)
                .setPositiveButton("Connect", (dialog, which) -> {
                    String url = input.getText().toString().trim();
                    if (url.isEmpty()) url = DEFAULT_SERVER_URL;
                    if (!url.startsWith("http://") && !url.startsWith("https://")) url = "http://" + url;
                    while (url.endsWith("/")) url = url.substring(0, url.length() - 1);
                    onSave.onUrl(url);
                });
        if (onCancel != null) {
            builder.setNegativeButton("Retry", (dialog, which) -> onCancel.run());
        } else {
            builder.setNegativeButton("Use default", (dialog, which) -> onSave.onUrl(DEFAULT_SERVER_URL));
        }
        builder.setCancelable(false);
        builder.show();
    }
}
