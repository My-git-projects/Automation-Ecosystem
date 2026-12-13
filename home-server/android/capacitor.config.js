// Home Server Android (Capacitor). The web UI is BUNDLED in the APK
// (www/, synced from ../public via sync-www.ps1) and loads locally — the app
// is the application, not a launcher for the remote website. It talks to the
// user-configured server's API cross-origin (runtime URL from
// SharedPreferences via ServerConfigPlugin; first-run/health dialogs in
// MainActivity). Default Centrino LAN address: http://192.168.10.10:8080.
// NOTE: plain HTTP is LAN-only by design (see docs/HOME-SERVER-ANDROID-APP-PLAN.md);
// network_security_config.xml scopes cleartext to the known LAN hosts.

/** @type {import('@capacitor/cli').CapacitorConfig} */
const config = {
  appId: 'com.family.homeserver',
  appName: 'Home Server',
  webDir: 'www',
  server: {
    // http scheme keeps the app origin same-scheme as the LAN API endpoints
    // (no mixed-content blocking of fetch/XHR to http://192.168.x.x).
    androidScheme: 'http',
  },
  android: {
    // Mixed content stays blocked; the bundled origin is http and API calls
    // go to http LAN hosts, so no mixed-content exception is needed.
    allowMixedContent: false,
  },
};

module.exports = config;
