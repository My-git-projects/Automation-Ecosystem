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
