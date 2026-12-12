// Home Server Android (Capacitor shell).
// Server URL is build-time configurable: set HOME_SERVER_URL before `npx cap sync android`.
// Default matches the Centrino LAN address used in HANDOFF UAT notes.
// NOTE: plain HTTP is LAN-only by design (see docs/HOME-SERVER-ANDROID-APP-PLAN.md);
// AndroidManifest cleartext is scoped to this host in network_security_config.xml.
const serverUrl = process.env.HOME_SERVER_URL || 'http://192.168.10.8:8080';

/** @type {import('@capacitor/cli').CapacitorConfig} */
const config = {
  appId: 'com.family.homeserver',
  appName: 'Home Server',
  webDir: 'www',
  server: {
    url: serverUrl,
    cleartext: true,
  },
  android: {
    // Security review 2026-12-12: mixed content is unnecessary (app origin is
    // plain-HTTP LAN by design) and would weaken a future HTTPS upgrade path.
    allowMixedContent: false,
  },
};

module.exports = config;
