package com.family.homeserver;

import android.content.Context;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

// The bundled web app calls the API with relative paths; MainActivity's
// ApiProxyWebViewClient forwards those to the configured server, so the JS
// API base stays empty. This plugin is kept returning "" (relative mode);
// it remains the single place to expose the configured URL if a future
// build switches to direct cross-origin calls + Bearer auth.
@CapacitorPlugin(name = "ServerConfig")
public class ServerConfigPlugin extends Plugin {

    @PluginMethod
    public void getServerUrl(PluginCall call) {
        // Proxy mode (see class comment): relative API paths are intercepted
        // natively and forwarded to the configured server, so JS needs no base.
        JSObject result = new JSObject();
        result.put("url", "");
        call.resolve(result);
    }

    // What's New modal "Update now" button (v1.0.5+): re-run the native
    // bridge update check, which shows the standard update dialog when a
    // newer version is advertised by the Centrino.
    @PluginMethod
    public void promptUpdate(PluginCall call) {
        try {
            MainActivity act = (MainActivity) getActivity();
            if (act != null) act.promptForUpdateFromWeb();
        } catch (Exception ignored) { }
        call.resolve();
    }

    // After a successful password login in the WebView, the login page
    // hands the server-issued device token to native secure storage so a
    // later biometric prompt can exchange it for a fresh session (even
    // after an explicit logout). Switching user re-enrolls automatically.
    @PluginMethod
    public void storeDeviceToken(PluginCall call) {
        try {
            MainActivity act = (MainActivity) getActivity();
            String token = call.getString("token");
            String username = call.getString("username");
            if (act != null && token != null && !token.isEmpty()) {
                act.storeDeviceToken(token, username);
            }
        } catch (Exception ignored) { }
        call.resolve();
    }

    // Login page queries this on load to decide whether to show the
    // "Unlock with fingerprint" button (device token present).
    @PluginMethod
    public void getBiometricState(PluginCall call) {
        JSObject result = new JSObject();
        try {
            MainActivity act = (MainActivity) getActivity();
            if (act != null) {
                result.put("available", act.biometricAvailable());
                result.put("hasToken", act.hasDeviceToken());
                result.put("username", act.deviceTokenUsername());
            }
        } catch (Exception ignored) { }
        call.resolve(result);
    }

    // Downloads in the app shell (v1.0.9+): WebView <a download> taps are
    // swallowed by the API proxy and blob: ZIP downloads do not work in
    // Capacitor WebViews, so the web UI routes them here instead. Streams
    // with the session cookie into Downloads/HomeServer via MediaStore.
    @PluginMethod
    public void downloadFile(PluginCall call) {
        try {
            MainActivity act = (MainActivity) getActivity();
            if (act == null) { resolveDownload(call, false, null, "no-activity"); return; }
            act.downloadNative(call, call.getString("url"), call.getString("filename"), null);
        } catch (Exception e) {
            resolveDownload(call, false, null, "bad-request");
        }
    }

    @PluginMethod
    public void downloadZip(PluginCall call) {
        try {
            MainActivity act = (MainActivity) getActivity();
            if (act == null) { resolveDownload(call, false, null, "no-activity"); return; }
            org.json.JSONArray arr = call.getArray("paths");
            java.util.List<String> paths = new java.util.ArrayList<>();
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) paths.add(arr.optString(i));
            }
            act.downloadNative(call, "/api/files/download-zip", null, paths);
        } catch (Exception e) {
            resolveDownload(call, false, null, "bad-request");
        }
    }

    private void resolveDownload(PluginCall call, boolean ok, String filename, String error) {
        JSObject r = new JSObject();
        r.put("ok", ok);
        if (filename != null) r.put("filename", filename);
        if (error != null) r.put("error", error);
        call.resolve(r);
    }

    // Login page "Unlock with fingerprint" button (v1.0.5+): runs the
    // native biometric prompt; resolves {unlocked:bool,error?} to JS.
    @PluginMethod
    public void promptBiometricUnlock(PluginCall call) {
        try {
            MainActivity act = (MainActivity) getActivity();
            if (act != null) {
                act.unlockWithBiometric(call);
                return;
            }
        } catch (Exception ignored) { }
        JSObject r = new JSObject();
        r.put("unlocked", false);
        r.put("error", "no-activity");
        call.resolve(r);
    }
}
