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
$env:HOME_SERVER_URL = "http://192.168.10.8:8080"   # your Centrino LAN URL; demo launcher uses :3033
npm install
npx cap sync android
cd android; .\gradlew.bat assembleDebug
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

## Configuration notes
- **Server URL is build-time** (`capacitor.config.js`, `HOME_SERVER_URL` env).
  Changing server requires re-sync + rebuild. Runtime-configurable URL is a
  Phase 2 candidate.
- **Cleartext** is scoped to specific LAN hosts only
  (`res/xml/network_security_config.xml`: canonical `192.168.10.8` + the
  2026-12-12 device-test override `10.56.197.249`) — update the domains if the
  server IP changes; never broaden to arbitrary hosts. The device-verified
  build used `HOME_SERVER_URL=http://10.56.197.249:3033` (local demo server on
  the dev PC); a clean checkout defaults to `http://192.168.10.8:8080`.
- **Animations**: already in the web UI (`styles-day.css`/`styles-night.css`:
  badge-pop, bell wiggle/pulse, card-in stagger, fab-in, modal-in, login shake;
  global `prefers-reduced-motion` kill rules). CSS/WAAPI only, no library —
  inherited free by the WebView shell.
- `www/` is a fallback shell only; normally `server.url` loads the live web UI.

## Status
Scaffold + first APK build: see HANDOFF.md (2026-12-12 Android entry).
Device UAT checklist: plan doc §5.
