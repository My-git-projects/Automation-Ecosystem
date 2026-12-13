# Home Server — Android app (Capacitor shell)

Phase 1 of `docs/HOME-SERVER-ANDROID-APP-PLAN.md`: wraps the existing
`home-server/public/` web UI in a native WebView shell. No Go/server changes;
auth reuses the `home_session` cookie (WebView cookie jar persists it).

## Prerequisites (this PC)
- Node.js + npm (repo standard)
- JDK 17
- Android SDK command-line tools (installed to `%LOCALAPPDATA%\Android\Sdk`):
  platform-tools, platform android-34, build-tools 34.x
- Phone (for device testing): Developer options + USB debugging ON, same LAN
  as the server. Verified device at scaffold time: DN2101 / Android 13.

## Build & install
```powershell
cd home-server\android
$env:HOME_SERVER_URL = "http://192.168.10.8:8080"   # Centrino LAN URL (build-time fallback)
npm install
npx cap sync android
cd android; .\gradlew.bat assembleDebug
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

**Dev/demo server:** staging (`home-server\staging.ps1`, port 8081) is the
canonical development + demo server since 2026-12-13; the old `:3033` demo
launcher is retired — do not start it. `Launch-Home-Server.bat` launches staging.

**Two variants (Gradle product flavors, 2026-12-13)** — both co-installable,
same signing key, different launcher label/icon:
- `live` → **"home-server"**, `com.family.homeserver`, navy icon (our house/racks logo)
- `staging` → **"staging-homeserver"**, `com.family.homeserver.staging`, amber icon

Build: `gradlew assembleLiveRelease` / `assembleStagingRelease`
(bundles: `bundleLiveRelease` / `bundleStagingRelease`).

**Release build (signed, `debuggable=false`):**
```powershell
cd home-server\android\android
$env:HOMESERVER_KEYSTORE_PASS = '<set in your own terminal>'  # optional override
.\gradlew.bat assembleRelease   # -> app\build\outputs\apk\release\app-release.apk
```
Signing keystore + `keystore.properties` are local-only and gitignored
(`android/release.keystore`); password lives only there / in
`HOMESERVER_KEYSTORE_PASS`.

## Configuration notes
- **Server URL is runtime-configurable** (Phase 3, 2026-12-13): the app asks
  for the server address on first run and on health-check failure, persists it
  in SharedPreferences (`server_url`), and overrides the build-time URL
  (`capacitor.config.js`, `HOME_SERVER_URL` env) which remains only a fallback.
  Canonical default: `http://192.168.10.8:8080`.
- **Cleartext** is scoped to specific LAN hosts only
  (`res/xml/network_security_config.xml`: canonical `192.168.10.8` + dev-PC
  staging host `10.56.197.249`, staging port 8081) — update the domains if the
  server IP changes; never broaden to arbitrary hosts.
- **Animations**: already in the web UI (`styles-day.css`/`styles-night.css`:
  badge-pop, bell wiggle/pulse, card-in stagger, fab-in, modal-in, login shake;
  global `prefers-reduced-motion` kill rules). CSS/WAAPI only, no library —
  inherited free by the WebView shell.
- `www/` is a fallback shell only; normally `server.url` loads the live web UI.

## Status
Scaffold + first APK build: see HANDOFF.md (2026-12-12 Android entry).
Device UAT checklist: plan doc §5.

## Bundled-app architecture (2026-12-13)

The web UI ships INSIDE the APK (www/ synced from ../public via sync-www.ps1
then assets copied to android/app/src/main/assets/public; capacitor.config has
no server.url, androidScheme=http). The app is not a remote-site launcher:
MainActivity's ApiProxyWebViewClient forwards /api/* GETs to the configured
server and ApiProxyPlugin carries JSON POSTs (incl. login) + chunked uploads
natively (Chromium interception cannot expose POST bodies). Cookies are held
natively under the server origin. Runtime server URL still set via first-run/
health dialogs (SharedPreferences); saving reloads the bundled app.

