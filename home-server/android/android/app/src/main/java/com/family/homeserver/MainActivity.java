package com.family.homeserver;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.provider.Settings;
import android.view.Gravity;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.text.InputType;
import android.os.Build;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.widget.EditText;
import android.widget.Toast;
import android.util.Log;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginCall;
import com.getcapacitor.BridgeWebViewClient;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.Arrays;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import javax.net.ssl.HttpsURLConnection;

public class MainActivity extends BridgeActivity {

    static final String PREFS = "homeserver";
    static final String KEY_SERVER_URL = "server_url";
    // Centrino live default: direct-LAN HTTPS https://192.168.10.9 (port 443,
    // mkcert home CA — bundled as @raw/mkcert_root trust anchor). The
    // Tailscale MagicDNS name (https://alpine-home.tail8add60.ts.net,
    // publicly valid cert) remains an allowed alternative in the dialog.
    // The web UI is bundled in the APK; this URL is only the API base the
    // bundled app talks to (exposed via ServerConfigPlugin).
    private static final String DEFAULT_SERVER_URL = "https://192.168.10.9";

    // Centrino update bridge client state.
    private long lastUpdateCheckMs = 0;
    private AlertDialog updateDialog = null;
    private int dismissedUpdateCode = -1; // in-process "Later" dismissal per version

    // Opens http or https (HttpsURLConnection extends HttpURLConnection, so the
    // existing HttpURLConnection-typed code works for both schemes).
    static java.net.HttpURLConnection openHttp(String url) throws java.io.IOException {
        java.net.HttpURLConnection conn = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
        applyLanHostnameVerifier(conn);
        return conn;
    }

    // Centrino's LE cert is issued for the tailnet MagicDNS name only (no IP
    // SAN), so default hostname verification rejects https://192.168.10.9
    // even though the chain validates. Accept private-LAN/localhost hosts
    // when the chain is valid (custom verifier runs AFTER chain validation);
    // all other hosts keep the strict default verification.
    static void applyLanHostnameVerifier(java.net.HttpURLConnection conn) {
        if (!(conn instanceof HttpsURLConnection)) return;
        HttpsURLConnection https = (HttpsURLConnection) conn;
        https.setHostnameVerifier((host, session) -> {
            if (host.equals("localhost") || host.startsWith("192.168.")
                    || host.startsWith("10.") || host.startsWith("172.")) {
                return true;
            }
            return HttpsURLConnection.getDefaultHostnameVerifier().verify(host, session);
        });
    }


    private boolean downloadListenerRegistered = false;
    private long lastBackAt = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ServerConfigPlugin.class);
        registerPlugin(ApiProxyPlugin.class);
        super.onCreate(savedInstanceState);
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setWebViewClient(new ApiProxyWebViewClient(getBridge()));
        }
        registerDownloadListener();
        initServerUrl();
    }

    // In-app back navigation: JS SPA pushes history state per view/folder,
    // so WebView history maps to back steps. Order: (1) JS consumes back
    // (open modal/menu), (2) WebView history back (view/folder), (3) at the
    // root, double-back within 2s exits; first press shows a hint toast.
    @Override
    public void onBackPressed() {
        final android.webkit.WebView wv = getBridge() != null ? getBridge().getWebView() : null;
        if (wv == null) {
            super.onBackPressed();
            return;
        }
        wv.evaluateJavascript("window.__homeHandleBack ? String(window.__homeHandleBack()) : 'false'", result -> {
            if ("true".equals(result)) return;
            if (wv.canGoBack()) {
                wv.goBack();
                return;
            }
            long now = System.currentTimeMillis();
            if (now - lastBackAt < 2000) {
                finish();
            } else {
                lastBackAt = now;
                Toast.makeText(this, "Press back again to exit", Toast.LENGTH_SHORT).show();
            }
        });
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
                // Bundled-app downloads carry the app origin (http://localhost);
                // rewrite to the configured server, keeping the session cookie
                // (stored under the app origin by the API proxy).
                String serverBase = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_SERVER_URL, "");
                if (url.startsWith("http://localhost/") && serverBase != null && !serverBase.isEmpty()) {
                    url = serverBase + url.substring("http://localhost".length());
                }
                String cookies = CookieManager.getInstance().getCookie(url);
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

    // Runtime server URL (Phase 3, 2026-12-13; bundled-assets rework
    // 2026-12-13): the web UI ships inside the APK and loads locally — it is
    // NOT loaded from the server. First run asks for the server address; the
    // choice persists in SharedPreferences and is exposed to the bundled JS
    // via ServerConfigPlugin as the API base. A background /api/health probe
    // shows a Retry/Change dialog when unreachable. Changing the URL
    // reloads the bundled app so it re-reads the plugin value.
    private void initServerUrl() {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String saved = prefs.getString(KEY_SERVER_URL, null);
        if (saved == null || saved.isEmpty()) {
            if (BuildConfig.FIRST_RUN_SERVER_DIALOG) {
                showServerDialog(DEFAULT_SERVER_URL, "Connect to your Home Server",
                        "Enter the server address (example: https://192.168.10.9). "
                                + "Leave as-is if you are not sure; you can change it later by clearing app storage.",
                        (url) -> {
                            saveAndLoad(url);
                        });
            } else {
                // Live flavor: hard-coded default URL, no first-run entry dialog.
                saveAndLoad(BuildConfig.SERVER_DEFAULT_URL);
            }
        } else {
            checkHealth(saved);
        }
    }

    private void saveAndLoad(String url) {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_SERVER_URL, url).apply();
        reloadBundledApp();
        checkHealth(url);
    }

    private void reloadBundledApp() {
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().reload();
        }
    }

    private void checkHealth(String baseUrl) {
        new Thread(() -> {
            boolean ok = false;
            try {
                HttpURLConnection conn = openHttp(baseUrl + "/api/health");
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(4000);
                conn.setRequestMethod("GET");
                ok = conn.getResponseCode() == 200;
                conn.disconnect();
            } catch (Exception ignored) { }
            if (!ok) {
                if (BuildConfig.FIRST_RUN_SERVER_DIALOG) {
                    runOnUiThread(() -> showServerDialog(baseUrl, "Can't reach Home Server",
                            "No response from " + baseUrl + ".\nCheck the server is on and the phone is on the same Wi-Fi, then retry or change the address.",
                            (url) -> saveAndLoad(url), () -> { reloadBundledApp(); checkHealth(baseUrl); }));
                } else {
                    // Live flavor: URL entry UI removed — recovery is retry-only.
                    runOnUiThread(() -> new AlertDialog.Builder(MainActivity.this)
                            .setTitle("Can't reach Home Server")
                            .setMessage("No response from " + baseUrl + ".\nCheck the server is on and the phone is on the same Wi-Fi (or Tailscale), then retry.")
                            .setPositiveButton("Retry", (d, w) -> { reloadBundledApp(); checkHealth(baseUrl); })
                            .setCancelable(false)
                            .show());
                }
            } else {
                lastUpdateCheckMs = System.currentTimeMillis();
                checkForUpdate(baseUrl);
                runOnUiThread(this::biometricGateCheck);
            }
        }).start();
    }

    /* -------- Centrino update bridge client (force auto-update) -------- */

    @Override
    public void onStart() {
        super.onStart();
        long now = System.currentTimeMillis();
        if (now - lastUpdateCheckMs > 60000) {
            lastUpdateCheckMs = now;
            String saved = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_SERVER_URL, "");
            if (saved != null && !saved.isEmpty()) checkForUpdate(saved);
        }
        biometricGateCheck();
    }

    // Called from the web What's New modal via ServerConfig.promptUpdate:
    // clears any in-process "Later" dismissal and re-checks the bridge now.
    void promptForUpdateFromWeb() {
        dismissedUpdateCode = -1;
        String saved = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_SERVER_URL, "");
        if (saved != null && !saved.isEmpty()) checkForUpdate(saved);
    }

    private void checkForUpdate(String baseUrl) {
        new Thread(() -> {
            try {
                HttpURLConnection conn = openHttp(baseUrl + "/api/app/update");
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(6000);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("X-Home-App", "1");
                String cookie = CookieManager.getInstance().getCookie(baseUrl);
                if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
                if (conn.getResponseCode() != 200) { conn.disconnect(); return; }
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                try (InputStream in = conn.getInputStream()) {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) != -1) bos.write(buf, 0, n);
                }
                conn.disconnect();
                org.json.JSONObject j = new org.json.JSONObject(bos.toString("UTF-8"));
                int remoteCode = j.optInt("versionCode", 0);
                String remoteName = j.optString("versionName", "");
                String notes = j.optString("notes", "");
                boolean force = j.optBoolean("force", true);
                int ownCode = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
                Log.d("AppUpdate", "remote=" + remoteCode + " own=" + ownCode);
                if (remoteCode > ownCode && remoteCode != dismissedUpdateCode) {
                    runOnUiThread(() -> showUpdateDialog(baseUrl, remoteName, notes, force, remoteCode));
                }
            } catch (Exception ignored) { }
        }).start();
    }

    private void showUpdateDialog(String baseUrl, String remoteName, String notes, boolean force, int remoteCode) {
        if (updateDialog != null && updateDialog.isShowing()) return;
        // NOTE: resolving android.R.attr.textColorPrimary against this app's
        // theme yields transparent (0) here, which made every label invisible
        // on-device (2026-12-15). Pick an explicit fg/bg pair from night mode.
        boolean nightMode = (getResources().getConfiguration().uiMode
                & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        int textColor = nightMode ? 0xFFFFFFFF : 0xFF111111;
        float density = getResources().getDisplayMetrics().density;
        int pad = (int) (20 * density);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(nightMode ? 0xFF1C2333 : 0xFFFFFFFF);
        root.setPadding(pad, pad, pad, pad);
        // Header row: title left, red icon-only close at the far-right corner.
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        TextView title = new TextView(this);
        title.setText("Update available — v" + remoteName);
        title.setTextSize(17);
        title.setLineSpacing(0, 1.25f);
        title.setPadding(0, 0, pad / 2, 0);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        title.setTextColor(textColor);
        header.addView(title, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        if (!force) {
            TextView close = new TextView(this);
            close.setText("\u2715");
            close.setTextColor(0xFFE5484D);
            close.setTextSize(20);
            close.setGravity(Gravity.CENTER);
            close.setContentDescription("Close");
            int touch = (int) (44 * density);
            close.setLayoutParams(new LinearLayout.LayoutParams(touch, touch));
            close.setOnClickListener(v -> {
                dismissedUpdateCode = remoteCode;
                if (updateDialog != null) updateDialog.dismiss();
                updateDialog = null;
            });
            header.addView(close);
        }
        root.addView(header);
        TextView msg = new TextView(this);
        msg.setText(notes.isEmpty() ? "A newer version of home-server is ready." : notes);
        msg.setTextColor(textColor);
        msg.setTextSize(15);
        LinearLayout.LayoutParams msgLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        msgLp.topMargin = pad / 2;
        msg.setLayoutParams(msgLp);
        root.addView(msg);
        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        btnRow.setGravity(Gravity.END);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rowLp.topMargin = pad;
        btnRow.setLayoutParams(rowLp);
        if (!force) {
            TextView later = new TextView(this);
            later.setText("Later");
            later.setTextColor(textColor);
            later.setTextSize(16);
            later.setGravity(Gravity.CENTER);
            later.setPadding(pad, pad / 2, pad, pad / 2);
            later.setOnClickListener(v -> {
                dismissedUpdateCode = remoteCode;
                if (updateDialog != null) updateDialog.dismiss();
                updateDialog = null;
            });
            btnRow.addView(later);
        }
        TextView update = new TextView(this);
        update.setText("Update now");
        update.setTextColor(textColor);
        update.setTextSize(16);
        update.setTypeface(null, android.graphics.Typeface.BOLD);
        update.setGravity(Gravity.CENTER);
        update.setPadding(pad, pad / 2, pad, pad / 2);
        update.setOnClickListener(v -> {
            if (updateDialog != null) updateDialog.dismiss();
            updateDialog = null;
            startUpdateDownload(baseUrl);
        });
        btnRow.addView(update);
        root.addView(btnRow);

        AlertDialog.Builder b = new AlertDialog.Builder(this).setView(root);
        if (!force) {
            b.setOnCancelListener(d -> dismissedUpdateCode = remoteCode);
        }
        b.setCancelable(!force);
        updateDialog = b.show();
        updateDialog.setCanceledOnTouchOutside(false);
    }

    private void startUpdateDownload(String baseUrl) {
        if (android.os.Build.VERSION.SDK_INT >= 26
                && !getPackageManager().canRequestPackageInstalls()) {
            Toast.makeText(this, "Allow installs for home-server, then tap Update now again.",
                    Toast.LENGTH_LONG).show();
            try {
                Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            } catch (Exception ignored) { }
            return;
        }
        AlertDialog progress = new AlertDialog.Builder(this)
                .setTitle("Downloading update…")
                .setMessage("0%")
                .setCancelable(false)
                .create();
        progress.show();
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                File dir = new File(getCacheDir(), "updates");
                //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
                File out = new File(dir, "home-server-latest.apk");
                conn = openHttp(baseUrl + "/api/app/latest.apk");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(60000);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("X-Home-App", "1");
                String cookie = CookieManager.getInstance().getCookie(baseUrl);
                if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
                if (conn.getResponseCode() != 200) throw new java.io.IOException("http " + conn.getResponseCode());
                long total = conn.getContentLength();
                long done = 0;
                try (InputStream in = conn.getInputStream();
                     FileOutputStream fos = new FileOutputStream(out)) {
                    byte[] buf = new byte[32768];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        fos.write(buf, 0, n);
                        done += n;
                        if (total > 0) {
                            final int pct = (int) (done * 100 / total);
                            runOnUiThread(() -> progress.setMessage("Downloading update… " + pct + "%"));
                        }
                    }
                }
                conn.disconnect();
                if (total > 0 && done != total) {
                    throw new java.io.IOException("truncated download (" + done + "/" + total + ")");
                }
                runOnUiThread(() -> { progress.dismiss(); installDownloadedApk(out); });
            } catch (Exception e) {
                if (conn != null) conn.disconnect();
                runOnUiThread(() -> {
                    progress.dismiss();
                    Toast.makeText(MainActivity.this, "Update download failed — check the server and try again.",
                            Toast.LENGTH_LONG).show();
                });
            }
        }).start();
    }

    // Native downloads (v1.0.9): the WebView proxy intercepts /api/*
    // requests, so <a download> taps and blob: ZIP downloads never reach
    // the DownloadManager listener and silently fail on-device. The web
    // UI routes downloads through ServerConfig.downloadFile/downloadZip
    // instead; we stream with the session cookie into
    // Downloads/HomeServer via MediaStore.
    void downloadNative(PluginCall call, String relUrl, String filename, java.util.List<String> zipPaths) {
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                String base = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_SERVER_URL, "");
                if (base == null || base.isEmpty() || relUrl == null || relUrl.isEmpty()) {
                    resolveDownloadAct(call, false, null, "no-server");
                    return;
                }
                String target = base + (relUrl.startsWith("/") ? relUrl : "/" + relUrl);
                conn = openHttp(target);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(300000);
                conn.setRequestMethod(zipPaths != null ? "POST" : "GET");
                conn.setRequestProperty("X-Home-App", "1");
                String cookie = CookieManager.getInstance().getCookie(base);
                if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
                if (zipPaths != null) {
                    conn.setRequestProperty("Content-Type", "application/json");
                    conn.setDoOutput(true);
                    org.json.JSONObject body = new org.json.JSONObject();
                    body.put("paths", new org.json.JSONArray(zipPaths));
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(body.toString().getBytes(StandardCharsets.UTF_8));
                    }
                }
                if (conn.getResponseCode() != 200) {
                    conn.disconnect();
                    resolveDownloadAct(call, false, null, "http-" + conn.getResponseCode());
                    return;
                }
                String fname = filename;
                if (fname == null || fname.isEmpty()) {
                    fname = URLUtil.guessFileName(target, conn.getHeaderField("Content-Disposition"), conn.getContentType());
                }
                writeDownloadToMediaStore(conn, fname);
                conn.disconnect();
                resolveDownloadAct(call, true, fname, null);
            } catch (Exception e) {
                if (conn != null) conn.disconnect();
                resolveDownloadAct(call, false, null, "download-error");
            }
        }).start();
    }

    private void writeDownloadToMediaStore(HttpURLConnection conn, String filename) throws Exception {
        String mime = conn.getContentType();
        if (mime == null || mime.isEmpty()) mime = "application/octet-stream";
        android.net.Uri uri = null;
        OutputStream out = null;
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            android.content.ContentValues values = new android.content.ContentValues();
            values.put(android.provider.MediaStore.Downloads.DISPLAY_NAME, filename);
            values.put(android.provider.MediaStore.Downloads.MIME_TYPE, mime);
            values.put(android.provider.MediaStore.Downloads.RELATIVE_PATH,
                    android.os.Environment.DIRECTORY_DOWNLOADS + "/HomeServer");
            values.put(android.provider.MediaStore.Downloads.IS_PENDING, 1);
            uri = getContentResolver().insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new java.io.IOException("mediastore insert failed");
            out = getContentResolver().openOutputStream(uri, "w");
        } else {
            java.io.File dir = new java.io.File(getExternalFilesDir(android.os.Environment.DIRECTORY_DOWNLOADS), "HomeServer");
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            out = new FileOutputStream(new File(dir, filename));
        }
        try (InputStream in = conn.getInputStream(); OutputStream os = out) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) != -1) os.write(buf, 0, n);
            os.flush();
        }
        if (uri != null && android.os.Build.VERSION.SDK_INT >= 29) {
            android.content.ContentValues values = new android.content.ContentValues();
            values.put(android.provider.MediaStore.Downloads.IS_PENDING, 0);
            getContentResolver().update(uri, values, null, null);
        }
    }

    private void resolveDownloadAct(PluginCall call, boolean ok, String filename, String error) {
        try {
            com.getcapacitor.JSObject r = new com.getcapacitor.JSObject();
            r.put("ok", ok);
            if (filename != null) r.put("filename", filename);
            if (error != null) r.put("error", error);
            call.resolve(r);
        } catch (Exception ignored) { }
    }

    // PackageInstaller Session API (replaces the ACTION_VIEW intent path,
    // whose InstallStaging/InstallInstalling activity chain wedged inside
    // this device's OEM installer on 2026-12-15). The system confirmation
    // UI arrives via InstallResultReceiver's STATUS_PENDING_USER_ACTION.
    private void installDownloadedApk(File apk) {
        PackageInstaller.Session session = null;
        try {
            PackageInstaller installer = getPackageManager().getPackageInstaller();
            PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
                    PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(getPackageName());
            params.setSize(apk.length());
            int sessionId = installer.createSession(params);
            session = installer.openSession(sessionId);
            try (InputStream in = new FileInputStream(apk);
                 OutputStream out = session.openWrite("package", 0, apk.length())) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                session.fsync(out);
            }
            Intent cb = new Intent(this, InstallResultReceiver.class);
            PendingIntent pi = PendingIntent.getBroadcast(this, sessionId, cb,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
            session.commit(pi.getIntentSender());
            session.close();
            session = null;
        } catch (Exception e) {
            if (session != null) {
                try { session.abandon(); } catch (Exception ignored) { }
            }
            Toast.makeText(this, "Couldn't start the update install: " + e.getMessage(),
                    Toast.LENGTH_LONG).show();
        }
    }

    /* -------- Level 1: local biometric unlock (24h window) --------
       The session cookie stays in the app sandbox; reopening after the
       window (BuildConfig.UNLOCK_WINDOW_MS since password login or the
       last successful unlock) requires fingerprint/face/device-PIN.
       Biometrics never leave the phone and the server is untouched.
       Logout (cookie gone) clears the window — next entry needs the
       password again. No enrolled biometric/lockscreen = no lock. */

    private static final String PREF_UNLOCK_AT = "unlock_at_ms";
    private static final String PREF_HAD_SESSION = "had_session_v1";
    private boolean biometricPromptActive = false;
    private int biometricPromptFailures = 0;

    boolean biometricAvailable() {
        try {
            BiometricManager bm = BiometricManager.from(this);
            int r = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK
                    | BiometricManager.Authenticators.DEVICE_CREDENTIAL);
            if (r == BiometricManager.BIOMETRIC_SUCCESS) return true;
            r = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG
                    | BiometricManager.Authenticators.DEVICE_CREDENTIAL);
            return r == BiometricManager.BIOMETRIC_SUCCESS;
        } catch (Exception e) {
            return false;
        }
    }

    private void biometricGateCheck() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
            String base = prefs.getString(KEY_SERVER_URL, "");
            if (base == null || base.isEmpty()) return;
            String cookie = CookieManager.getInstance().getCookie(base);
            boolean loggedIn = cookie != null && cookie.contains("home_session=");
            long now = System.currentTimeMillis();
            boolean had = prefs.getBoolean(PREF_HAD_SESSION, false);
            if (!loggedIn) {
                if (had) {
                    prefs.edit().putBoolean(PREF_HAD_SESSION, false).putLong(PREF_UNLOCK_AT, 0).apply();
                }
                return;
            }
            if (!had) {
                // absent -> present transition = fresh password login; start window.
                prefs.edit().putBoolean(PREF_HAD_SESSION, true).putLong(PREF_UNLOCK_AT, now).apply();
                return;
            }
            long lastUnlock = prefs.getLong(PREF_UNLOCK_AT, 0);
            if (now - lastUnlock <= BuildConfig.UNLOCK_WINDOW_MS) return;
            if (!biometricAvailable()) {
                prefs.edit().putLong(PREF_UNLOCK_AT, now).apply();
                return;
            }
            goToUnlockLogin();
        } catch (Exception e) {
            Log.d("BioLock", "gate check failed: " + e.getMessage());
        }
    }

    private void goToUnlockLogin() {
        try {
            if (getBridge() == null || getBridge().getWebView() == null) return;
            String cur = getBridge().getWebView().getUrl();
            if (cur != null && cur.contains("login.html")) return; // already there
            getBridge().getWebView().loadUrl("http://localhost/login.html?unlock=1");
            Log.d("BioLock", "redirected to unlock login");
        } catch (Exception e) {
            Log.d("BioLock", "unlock redirect failed: " + e.getMessage());
        }
    }

    private void resolveBio(PluginCall call, boolean unlocked, String error) {
        try {
            com.getcapacitor.JSObject r = new com.getcapacitor.JSObject();
            r.put("unlocked", unlocked);
            if (error != null) r.put("error", error);
            call.resolve(r);
        } catch (Exception ignored) { }
    }

    // Per-device login token (issued by the server at password login,
    // stored encrypted on-device). It survives logout (which only ends
    // the session), so after a biometric prompt the token can be
    // exchanged for a fresh session — that is what makes fingerprint
    // unlock work after an explicit logout, and after switching user
    // the newest password login simply re-enrolls a fresh token.
    private SharedPreferences deviceTokenPrefs() {
        try {
            androidx.security.crypto.MasterKey masterKey = new androidx.security.crypto.MasterKey.Builder(this)
                    .setKeyScheme(androidx.security.crypto.MasterKey.KeyScheme.AES256_GCM).build();
            return androidx.security.crypto.EncryptedSharedPreferences.create(this,
                    "device_token_store", masterKey,
                    androidx.security.crypto.EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    androidx.security.crypto.EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
        } catch (Exception e) {
            return getSharedPreferences("homeserver_device_plain", MODE_PRIVATE);
        }
    }

    void storeDeviceToken(String token, String username) {
        if (token == null || token.isEmpty()) return;
        try {
            deviceTokenPrefs().edit()
                    .putString("device_token", token)
                    .putString("device_username", username == null ? "" : username)
                    .apply();
        } catch (Exception ignored) { }
    }

    boolean hasDeviceToken() {
        try {
            String t = deviceTokenPrefs().getString("device_token", "");
            return t != null && !t.isEmpty();
        } catch (Exception e) {
            return false;
        }
    }

    String deviceTokenUsername() {
        try {
            return deviceTokenPrefs().getString("device_username", "");
        } catch (Exception e) {
            return "";
        }
    }

    private void exchangeDeviceToken(PluginCall call) {
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                String base = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_SERVER_URL, "");
                String token = deviceTokenPrefs().getString("device_token", "");
                if (base == null || base.isEmpty() || token == null || token.isEmpty()) {
                    resolveBio(call, false, "no-token");
                    return;
                }
                conn = openHttp(base + "/api/auth/device-login");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(15000);
                conn.setRequestMethod("POST");
                conn.setRequestProperty("X-Home-App", "1");
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setDoOutput(true);
                String payload = "{\"token\":" + org.json.JSONObject.quote(token) + "}";
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(payload.getBytes(StandardCharsets.UTF_8));
                }
                if (conn.getResponseCode() != 200) {
                    conn.disconnect();
                    resolveBio(call, false, "device-login-failed");
                    return;
                }
                String sc = conn.getHeaderField("Set-Cookie");
                conn.disconnect();
                if (sc == null || sc.isEmpty()) {
                    resolveBio(call, false, "no-cookie");
                    return;
                }
                CookieManager.getInstance().setCookie(base, sc);
                resolveBio(call, true, null);
            } catch (Exception e) {
                if (conn != null) conn.disconnect();
                resolveBio(call, false, "device-login-error");
            }
        }).start();
    }

    // Called from the login page's "Unlock with fingerprint" button via
    // ServerConfig.promptBiometricUnlock. Resolves {unlocked:bool}; the
    // login page then navigates onward (existing session cookie, or a
    // fresh session exchanged from the device token after a logout) or
    // stays for password sign-in. Never traps the user: password form
    // is always available on that screen.
    void unlockWithBiometric(PluginCall call) {
        runOnUiThread(() -> {
            if (biometricPromptActive) {
                resolveBio(call, false, "busy");
                return;
            }
            SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
            String base = prefs.getString(KEY_SERVER_URL, "");
            String cookie = (base == null || base.isEmpty()) ? null
                    : CookieManager.getInstance().getCookie(base);
            boolean hasSession = cookie != null && cookie.contains("home_session=");
            if (!hasSession && !hasDeviceToken()) {
                resolveBio(call, false, "no-session");
                return;
            }
            if (!biometricAvailable()) {
                resolveBio(call, false, "unavailable");
                return;
            }
            biometricPromptActive = true;
            try {
                BiometricPrompt.PromptInfo.Builder builder = new BiometricPrompt.PromptInfo.Builder()
                        .setTitle("Unlock home-server")
                        .setSubtitle("Use fingerprint, face or device PIN");
                try {
                    builder.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_WEAK
                            | BiometricManager.Authenticators.DEVICE_CREDENTIAL);
                } catch (Exception e) {
                    builder.setDeviceCredentialAllowed(true);
                }
                BiometricPrompt prompt = new BiometricPrompt(this,
                        ContextCompat.getMainExecutor(this),
                        new BiometricPrompt.AuthenticationCallback() {
                            @Override
                            public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                                biometricPromptActive = false;
                                biometricPromptFailures = 0;
                                getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                                        .putLong(PREF_UNLOCK_AT, System.currentTimeMillis())
                                        .putBoolean(PREF_HAD_SESSION, true).apply();
                                String cookieNow = CookieManager.getInstance().getCookie(base);
                                if (cookieNow != null && cookieNow.contains("home_session=")) {
                                    resolveBio(call, true, null);
                                } else {
                                    // Logged out (or session expired): exchange the
                                    // enrolled device token for a fresh session.
                                    exchangeDeviceToken(call);
                                }
                            }

                            @Override
                            public void onAuthenticationError(int errorCode, CharSequence errString) {
                                biometricPromptActive = false;
                                Log.d("BioLock", "auth error " + errorCode + ": " + errString);
                                resolveBio(call, false, "auth-error-" + errorCode);
                            }

                            @Override
                            public void onAuthenticationFailed() {
                                // single attempt rejected; prompt stays open
                            }
                        });
                prompt.authenticate(builder.build());
            } catch (Exception e) {
                biometricPromptActive = false;
                biometricPromptFailures++;
                Log.d("BioLock", "prompt failed (" + biometricPromptFailures + "): " + e.getMessage());
                resolveBio(call, false, biometricPromptFailures >= 3 ? "prompt-unavailable" : "prompt-error");
            }
        });
    }

    // Server-URL allowlist (security review 2026-12-13, High #2): the typed
    // address becomes the API origin the app sends credentials to, so only
    // private-LAN IPs (and localhost) are accepted — a public hostname/IP
    // can only be a typo or a phishing clone of the login form.
    private static boolean isAllowedServerUrl(String url) {
        String host = Uri.parse(url).getHost();
        if (host == null) return false;
        if (host.equals("localhost") || host.equals("127.0.0.1")) return true;
        if (host.endsWith(".ts.net")) return true; // our tailnet MagicDNS name (Tailscale HTTPS)
        if (host.startsWith("192.168.")) return true;
        if (host.startsWith("10.")) return true;
        if (host.startsWith("172.")) {
            try {
                int second = Integer.parseInt(host.split("\\.")[1]);
                return second >= 16 && second <= 31;
            } catch (Exception ignored) {
                return false;
            }
        }
        return false;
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
                    if (!url.startsWith("http://") && !url.startsWith("https://")) url = "https://" + url;
                    while (url.endsWith("/")) url = url.substring(0, url.length() - 1);
                    if (!isAllowedServerUrl(url)) {
                        Toast.makeText(this, "Only home-network addresses are allowed (e.g. https://192.168.10.9).", Toast.LENGTH_LONG).show();
                        showServerDialog(url, title, message, onSave, onCancel);
                        return;
                    }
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

    // API proxy (bundled-assets mode): the web UI is served from the APK
    // (app origin http://localhost) and calls relative /api/* paths. Those
    // requests are forwarded here to the configured server with the session
    // cookie (kept under the app origin in CookieManager). This keeps the
    // page same-origin from its own perspective — fetch/XHR/img/EventSource
    // and the SameSite=Lax session cookie all behave exactly as on the
    // website, without needing CORS or Bearer tokens. Static assets are
    // served locally by Capacitor (superclass) and never proxied.
    static class ApiProxyWebViewClient extends BridgeWebViewClient {

        ApiProxyWebViewClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri == null || !"localhost".equals(uri.getHost())
                    || uri.getPath() == null || !uri.getPath().startsWith("/api/")) {
                return super.shouldInterceptRequest(view, request);
            }
            // Thumbnails are immutable per URL (the web UI appends &v=<mtime>),
            // so serve them from a small disk cache: intercepted responses are
            // not kept by the WebView HTTP cache, and re-proxying 15 thumbs on
            // every folder visit was a major source of navigation stutter.
            if ("GET".equalsIgnoreCase(request.getMethod())
                    && uri.getPath().startsWith("/api/files/thumb")) {
                return thumbCached(view.getContext(), request, uri);
            }
            return proxy(view.getContext(), request, uri);
        }

        private static final int MAX_THUMB_FILE_BYTES = 8 * 1024 * 1024;
        private static final long MAX_THUMB_CACHE_TOTAL = 256L * 1024 * 1024;

        private static String sha256Hex(String s) {
            try {
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                byte[] dig = md.digest(s.getBytes(StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder(dig.length * 2);
                for (byte b : dig) sb.append(String.format("%02x", b));
                return sb.toString();
            } catch (Exception e) {
                return Integer.toHexString(s.hashCode());
            }
        }

        private WebResourceResponse thumbCached(android.content.Context ctx, WebResourceRequest request, Uri uri) {
            String base = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .getString(KEY_SERVER_URL, "");
            if (base == null || base.isEmpty()) return null;
            File dir = new File(ctx.getCacheDir(), "thumbcache");
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            String key = sha256Hex(base + "|" + uri.toString());
            File cached = new File(dir, key + ".jpg");
            try {
                if (cached.isFile() && cached.length() > 0) {
                    Log.d("ThumbCache", "HIT " + uri.getPath());
                    Map<String, String> h = new HashMap<>();
                    h.put("Cache-Control", "private, max-age=31536000, immutable");
                    h.put("Content-Type", "image/jpeg");
                    return new WebResourceResponse("image/jpeg", "utf-8", 200, "OK", h,
                            new FileInputStream(cached));
                }
            } catch (Exception ignored) {
                // fall through to network fetch
            }
            Log.d("ThumbCache", "MISS " + uri.getPath());
            HttpURLConnection conn = null;
            try {
                String target = base + uri.getPath()
                        + (uri.getEncodedQuery() != null ? "?" + uri.getEncodedQuery() : "");
                conn = openHttp(target);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(180000); // thumb generation queue on the Centrino can take minutes for big folders
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("GET");
                for (Map.Entry<String, String> h : request.getRequestHeaders().entrySet()) {
                    String k = h.getKey();
                    if (k.equalsIgnoreCase("Host") || k.equalsIgnoreCase("Content-Length")
                            || k.equalsIgnoreCase("Cookie")) continue;
                    conn.setRequestProperty(k, h.getValue());
                }
                String cookie = CookieManager.getInstance().getCookie(base);
                if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
                int status = conn.getResponseCode();
                List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
                if (setCookies != null) {
                    for (String sc : setCookies) CookieManager.getInstance().setCookie(base, sc);
                }
                String mime = conn.getContentType();
                boolean cacheable = status == 200 && mime != null
                        && mime.toLowerCase().startsWith("image/jpeg")
                        && conn.getContentLength() >= 0
                        && conn.getContentLength() <= MAX_THUMB_FILE_BYTES;
                if (!cacheable) {
                    // Stream through uncached (errors, webp originals, oversize).
                    Map<String, String> h = new HashMap<>();
                    for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
                        if (e.getKey() != null && !e.getValue().isEmpty()
                                && !e.getKey().equalsIgnoreCase("Transfer-Encoding")) {
                            h.put(e.getKey(), e.getValue().get(0));
                        }
                    }
                    String type = mime == null ? "application/octet-stream" : mime.split(";")[0].trim();
                    InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                    if (stream == null) stream = new ByteArrayInputStream(new byte[0]);
                    return new WebResourceResponse(type, "utf-8", status,
                            conn.getResponseMessage(), h, stream);
                }
                byte[] bytes;
                try (InputStream in = conn.getInputStream();
                     ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                    bytes = out.toByteArray();
                }
                // Persist for next time (atomic rename; readers never see partials).
                try {
                    File tmp = new File(dir, key + ".part" + Thread.currentThread().getId());
                    try (FileOutputStream fos = new FileOutputStream(tmp)) {
                        fos.write(bytes);
                    }
                    if (!tmp.renameTo(cached)) {
                        //noinspection ResultOfMethodCallIgnored
                        tmp.delete();
                    } else {
                        pruneThumbDir(dir);
                    }
                } catch (Exception ignored) {
                    // caching is best-effort; the bytes still serve below
                }
                Map<String, String> h = new HashMap<>();
                h.put("Cache-Control", "private, max-age=31536000, immutable");
                h.put("Content-Type", "image/jpeg");
                return new WebResourceResponse("image/jpeg", "utf-8", 200, "OK", h,
                        new ByteArrayInputStream(bytes));
            } catch (Exception e) {
                Log.d("ThumbCache", "ERR " + uri.getPath() + " " + e.getMessage());
                if (conn != null) conn.disconnect();
                return null;
            }
        }

        private static void pruneThumbDir(File dir) {
            try {
                File[] files = dir.listFiles();
                if (files == null) return;
                long total = 0;
                for (File f : files) total += f.length();
                if (total <= MAX_THUMB_CACHE_TOTAL) return;
                Arrays.sort(files, (x, y) -> Long.compare(x.lastModified(), y.lastModified()));
                for (File f : files) {
                    if (total <= MAX_THUMB_CACHE_TOTAL) break;
                    long len = f.length();
                    if (f.delete()) total -= len;
                }
            } catch (Exception ignored) {
            }
        }

        // getPostBodyInputStream() is not on the public WebResourceRequest
        // interface (hidden API on the WebView provider impl); reflect it.
        private static InputStream postBody(WebResourceRequest request) {
            try {
                return (InputStream) request.getClass().getMethod("getPostBodyInputStream").invoke(request);
            } catch (Exception ignored) {
                return null;
            }
        }

        private WebResourceResponse proxy(android.content.Context ctx, WebResourceRequest request, Uri uri) {
            String base = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .getString(KEY_SERVER_URL, "");
            if (base == null || base.isEmpty()) return null;
            HttpURLConnection conn = null;
            try {
                String target = base + uri.getPath()
                        + (uri.getEncodedQuery() != null ? "?" + uri.getEncodedQuery() : "");
                conn = openHttp(target);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(0); // long-lived streams (SSE, video)
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod(request.getMethod());
                for (Map.Entry<String, String> h : request.getRequestHeaders().entrySet()) {
                    String k = h.getKey();
                    if (k.equalsIgnoreCase("Host") || k.equalsIgnoreCase("Content-Length")
                            || k.equalsIgnoreCase("Cookie")) continue;
                    conn.setRequestProperty(k, h.getValue());
                }
                String cookie = CookieManager.getInstance().getCookie(base);
                if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
                InputStream body = postBody(request);
                if (body != null && !"GET".equalsIgnoreCase(request.getMethod())
                        && !"HEAD".equalsIgnoreCase(request.getMethod())) {
                    conn.setChunkedStreamingMode(8192);
                    try (OutputStream out = conn.getOutputStream()) {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = body.read(buf)) != -1) out.write(buf, 0, n);
                    }
                }
                int status = conn.getResponseCode();
                // Persist session cookies under the app origin.
                List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
                if (setCookies != null) {
                    for (String sc : setCookies) CookieManager.getInstance().setCookie(base, sc);
                }
                Map<String, String> headers = new HashMap<>();
                for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
                    if (e.getKey() != null && !e.getValue().isEmpty()
                            && !e.getKey().equalsIgnoreCase("Transfer-Encoding")) {
                        headers.put(e.getKey(), e.getValue().get(0));
                    }
                }
                String reason = conn.getResponseMessage() == null ? "" : conn.getResponseMessage();
                InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                if (stream == null) stream = new ByteArrayInputStream(new byte[0]);
                String mime = conn.getContentType();
                String type = mime;
                String encoding = "utf-8";
                if (mime != null && mime.contains(";")) {
                    String[] parts = mime.split(";", 2);
                    type = parts[0].trim();
                    for (String p : parts[1].split(";")) {
                        String t = p.trim();
                        if (t.toLowerCase().startsWith("charset=")) encoding = t.substring(8);
                    }
                }
                return new WebResourceResponse(type, encoding, status, reason, headers, stream);
            } catch (Exception ignored) {
                return null; // WebView surfaces its network error page; health dialog covers UX
            }
        }
    }
}
