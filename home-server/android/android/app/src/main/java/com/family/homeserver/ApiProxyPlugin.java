package com.family.homeserver;

import android.util.Base64;
import android.webkit.CookieManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

// Native API transport for the bundled web app. Chromium's
// shouldInterceptRequest cannot expose POST bodies, so JSON calls go
// through fetchNative() here and file uploads stream through in chunks
// (JS slices the File, plugin appends to a temp file, then streams a real
// multipart POST to the server). Cookies live in CookieManager under the
// server origin and are shared with the GET interception proxy and the
// download bridge. On the website this plugin is absent and plain
// fetch/XHR are used unchanged.
@CapacitorPlugin(name = "ApiProxy")
public class ApiProxyPlugin extends Plugin {

    // Opens http or https (HttpsURLConnection extends HttpURLConnection).
    static java.net.HttpURLConnection openHttp(String url) throws java.io.IOException {
        java.net.HttpURLConnection conn = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
        MainActivity.applyLanHostnameVerifier(conn);
        return conn;
    }

    private File uploadTemp;
    private FileOutputStream uploadOut;
    private String uploadPath;
    private String uploadName;

    private String serverBase() {
        String base = getContext().getSharedPreferences(MainActivity.PREFS, android.content.Context.MODE_PRIVATE)
                .getString(MainActivity.KEY_SERVER_URL, "");
        return base == null ? "" : base;
    }

    private void applyCookies(HttpURLConnection conn, String base) {
        String cookie = CookieManager.getInstance().getCookie(base);
        if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
    }

    private void storeCookies(HttpURLConnection conn, String base) {
        List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
        if (setCookies != null) {
            for (String sc : setCookies) CookieManager.getInstance().setCookie(base, sc);
        }
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) bos.write(buf, 0, n);
        return bos.toString(StandardCharsets.UTF_8.name());
    }

    @PluginMethod
    public void fetchNative(PluginCall call) {
        String method = call.getString("method", "GET");
        String path = call.getString("path", "");
        String body = call.getString("body");
        JSONObject headersObj = call.getObject("headers");
        String base = serverBase();
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                if (base.isEmpty()) { call.reject("no server configured"); return; }
                conn = openHttp(base + path);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(60000);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod(method);
                if (headersObj != null) {
                    Iterator<String> keys = headersObj.keys();
                    while (keys.hasNext()) {
                        String k = keys.next();
                        conn.setRequestProperty(k, headersObj.optString(k));
                    }
                }
                applyCookies(conn, base);
                if (body != null && !method.equalsIgnoreCase("GET") && !method.equalsIgnoreCase("HEAD")) {
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    conn.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream out = conn.getOutputStream()) { out.write(bytes); }
                }
                int status = conn.getResponseCode();
                storeCookies(conn, base);
                String text = readAll(status >= 400 ? conn.getErrorStream() : conn.getInputStream());
                JSObject result = new JSObject();
                result.put("status", status);
                result.put("body", text);
                call.resolve(result);
            } catch (Exception e) {
                call.reject(e.getMessage() == null ? "network error" : e.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void beginUpload(PluginCall call) {
        try {
            closeUploadOut();
            uploadPath = call.getString("path", "");
            uploadName = call.getString("filename", "file");
            uploadTemp = new File(getContext().getCacheDir(), "upload-tmp.bin");
            uploadOut = new FileOutputStream(uploadTemp);
            JSObject result = new JSObject();
            result.put("ok", true);
            call.resolve(result);
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "beginUpload failed" : e.getMessage());
        }
    }

    @PluginMethod
    public void appendUpload(PluginCall call) {
        try {
            if (uploadOut == null) { call.reject("beginUpload not called"); return; }
            String data = call.getString("data", "");
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            uploadOut.write(bytes);
            JSObject result = new JSObject();
            result.put("ok", true);
            call.resolve(result);
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "appendUpload failed" : e.getMessage());
        }
    }

    @PluginMethod
    public void finishUpload(PluginCall call) {
        String base = serverBase();
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                closeUploadOut();
                if (base.isEmpty() || uploadTemp == null) { call.reject("upload not begun"); return; }
                String boundary = "----HomeServerBoundary" + System.currentTimeMillis();
                conn = openHttp(base + "/api/files/upload");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(0);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("POST");
                conn.setRequestProperty("X-Home-App", "1");
                conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
                applyCookies(conn, base);
                conn.setChunkedStreamingMode(8192);
                try (OutputStream out = conn.getOutputStream()) {
                    StringBuilder head = new StringBuilder();
                    head.append("--").append(boundary).append("\r\n");
                    head.append("Content-Disposition: form-data; name=\"path\"\r\n\r\n");
                    head.append(uploadPath).append("\r\n");
                    head.append("--").append(boundary).append("\r\n");
                    head.append("Content-Disposition: form-data; name=\"file\"; filename=\"")
                            .append(uploadName.replace("\"", "")).append("\"\r\n");
                    head.append("Content-Type: application/octet-stream\r\n\r\n");
                    out.write(head.toString().getBytes(StandardCharsets.UTF_8));
                    try (FileInputStream in = new FileInputStream(uploadTemp)) {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                    }
                    out.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
                }
                int status = conn.getResponseCode();
                storeCookies(conn, base);
                String text = readAll(status >= 400 ? conn.getErrorStream() : conn.getInputStream());
                JSObject result = new JSObject();
                result.put("status", status);
                result.put("body", text);
                cleanupUpload();
                call.resolve(result);
            } catch (Exception e) {
                cleanupUpload();
                call.reject(e.getMessage() == null ? "upload failed" : e.getMessage());
            }
        }).start();
    }

    private void closeUploadOut() {
        try { if (uploadOut != null) uploadOut.close(); } catch (Exception ignored) { }
        uploadOut = null;
    }

    private void cleanupUpload() {
        closeUploadOut();
        try { if (uploadTemp != null) uploadTemp.delete(); } catch (Exception ignored) { }
        uploadTemp = null;
    }
}
