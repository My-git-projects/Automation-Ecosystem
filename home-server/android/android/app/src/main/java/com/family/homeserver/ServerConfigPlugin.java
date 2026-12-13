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
}
