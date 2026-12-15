package com.family.homeserver;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.provider.Settings;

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
            showServerDialog(DEFAULT_SERVER_URL, "Connect to your Home Server",
                    "Enter the server address (example: https://192.168.10.9). "
                            + "Leave as-is if you are not sure; you can change it later by clearing app storage.",
                    (url) -> {
                        saveAndLoad(url);
                    });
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
                runOnUiThread(() -> showServerDialog(baseUrl, "Can't reach Home Server",
                        "No response from " + baseUrl + ".\nCheck the server is on and the phone is on the same Wi-Fi, then retry or change the address.",
                        (url) -> saveAndLoad(url), () -> { reloadBundledApp(); checkHealth(baseUrl); }));
            } else {
                lastUpdateCheckMs = System.currentTimeMillis();
                checkForUpdate(baseUrl);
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
                if (remoteCode > ownCode) {
                    runOnUiThread(() -> showUpdateDialog(baseUrl, remoteName, notes, force));
                }
            } catch (Exception ignored) { }
        }).start();
    }

    private void showUpdateDialog(String baseUrl, String remoteName, String notes, boolean force) {
        if (updateDialog != null && updateDialog.isShowing()) return;
        String msg = notes.isEmpty()
                ? "A newer version of home-server is available (" + remoteName + ")."
                : notes + "\n\nNew version: " + remoteName;
        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("Update available — v" + remoteName)
                .setMessage(msg)
                .setPositiveButton("Update now", (d, w) -> startUpdateDownload(baseUrl));
        if (!force) {
            b.setNegativeButton("Later", (d, w) -> updateDialog = null);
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

    private void installDownloadedApk(File apk) {
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apk);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception e) {
            Toast.makeText(this, "Couldn't open the installer for the update.",
                    Toast.LENGTH_LONG).show();
        }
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
                conn.setReadTimeout(60000); // thumb generation on the Centrino can take seconds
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
