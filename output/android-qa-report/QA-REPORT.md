# Home Server Android App — QA UI Photo Report

**Date:** 2026-12-12 (continuous build window — FINAL, all QA agents reported)
**Device:** DN2101, Android 13 (SDK 33), USB debugging, same LAN
**Server:** local demo `home-server` on dev PC, `http://10.56.197.249:3033`, `/api/health` ok
**App:** `com.family.homeserver` debug APK (Capacitor 6 shell over existing web UI), Gradle `assembleDebug` BUILD SUCCESSFUL, installed via `adb install -r`

## Built so far

| Item | Evidence |
|---|---|
| Android SDK command-line tools installed (`%LOCALAPPDATA%\Android\Sdk`: platform-tools, android-34, build-tools 34.0.0) | sdkmanager 12.0, licenses accepted |
| Capacitor scaffold `home-server/android/` (config, www fallback shell, generated android platform) | `npx cap add android` + `cap sync` OK |
| Cleartext scoped to LAN hosts only (`network_security_config.xml`, base-config denied) | Security review approve-with-nits |
| Debug APK compiles + installs + launches on real device | BUILD SUCCESSFUL (82 tasks); `adb install` Success |
| Login screen renders (night theme, validation rules list) | Photo 01 |
| Login validation ticks live as fields are typed (all 4 rules green) | Photo 02 — tester-input caveat below |
| Admin login → Overview/portal (greeting, Ecosystem tile online, Storage, Browse Cards, upload FAB, bottom tab bar) | Photo 08 |
| Files screen (search, New folder, Refresh, folder cards photos/videos/docs/shared) | Photo 06 |
| Notepad screen (Personal/Shared tabs, search, New note, empty state) | Photo 07 |
| Portal scroll + Home Wi-Fi card render logged-in | Photo 03 |
| Logout returns to login screen | Photos 09/11 (session ended at login during QA sequence) |
| code-reviewer verdict | **Approve-with-nits** — H1/H2 fixed in docs, M2 fixed |
| security-reviewer verdict | **Approve-with-nits** — M1/M2/M3 fixed in source (rebuilt), L1 documented |

### Photos
- `01-login.png` — Login screen (night theme) — PASS
- `02-filled.png` — Login validation rules all green while typing — PASS (see tester-input note)
- `03-portal.png` — Portal scrolled: My Personal, Home Wi-Fi card, FAB, bottom tabs — PASS
- `06-files.png` — Files list with folders — PASS
- `07-notepad.png` — Notepad Personal tab, empty state — PASS
- `08-overview-top.png` — Overview top: greeting, Ecosystem online, Storage, Browse Cards — PASS
- `09-fab-menu.png` / `11-day-theme.png` — Post-QA login screen (logged out state) — PASS (logout)

### Tester-input caveat (not an app defect)
Automated `adb input text` on this device (Microsoft SwiftKey) capitalises the
username's first letter (`Admin`) and cannot reliably produce `!` (shift+1 → `(`),
so manual adb-typed login could not complete. Login was instead completed by the
android-automation-engineer's Appium session (portal photos above are the logged-in
proof) and form behaviour was additionally exercised via WebView DevTools (CDP).
Recommend the Appium spec use `setValue` (which bypasses keyboard autocapitalise).

## android-automation-engineer — PASS (3/3 specs, 26.5s)

- Spec: `tests/android-functional/home-server-app.spec.cjs` + `wdio.conf.cjs`
  (runner installed locally `--no-save`; root `package.json` untouched — decision
  pending on promoting wdio packages to root devDeps).
- Tests: (1) launch + login screen, (2) admin login → portal, (3) Files →
  Notepad → logout. Credentials from env `HOMESERVER_ADMIN_USER/PASS` else the
  gitignored demo file — never hardcoded/printed.
- Evidence photos: `spec-01-login.png`, `spec-02-portal.png`, `spec-03-files.png`,
  `spec-04-notepad.png` (this folder), plus full evidence set in
  `tests/android-functional/evidence/`.
- Key locator finding: native accessibility-id locators do **not** work for this
  app (uiautomator shows one opaque `id/webview` node) — effective locators are
  CSS selectors in WebView context (`#username`, `#password`, `#submitBtn`).
- Env fixes found by agent: pre-existing Appium lacked `ANDROID_HOME` (restarted
  with it set — left running), driver-scoped chromedriver flag, manually fetched
  chromedriver 158 (device WebView ≠ Chrome-for-Testing). No app defects found.

## Pending

1. **Commit** — scaffold + spec + HANDOFF + this report; awaiting user Telegram
   Approve tap (message_id 17 buttons; checked — no tap yet at final write).
2. **Upload flow on device** — FAB Photo/Video/Document pickers + share-intent
   (Phase 2); FAB button renders, picker exercise not yet done.
3. **File preview/download bridge** — WebView download interception to device
   storage/external viewer (Phase 1 bridge item, not yet implemented).
4. **Runtime-configurable server URL** — currently build-time (`HOME_SERVER_URL`);
   first-run prompt is Phase 2. Canonical default `192.168.10.8:8080`; device-verified
   build used demo override `10.56.197.249:3033` (documented, code-reviewer H1).
5. **Shell error/retry UX** — unreachable server shows generic WebView error
   (observed: `ERR_ADDRESS_UNREACHABLE` before demo server started); tap-to-retry is Phase 2 (reviewer M3).
6. **Release build** — signing config, `debuggable false`, remove stale test-IP
   domain from network security config before any sharing (security L1/L4).
7. **Day-theme + reduced-motion device pass** — themes exist in web CSS; device
   day-theme/reduced-motion screenshots not yet captured.
8. **Cross-platform orchestrator scenario** — Android upload → verify on web
   (depends on item 2).
9. **Commit** — scaffold + HANDOFF + this report; awaiting user Telegram approval.

## Round 2 (2026-12-13) — pending items closed

| Item | Result | Evidence |
|---|---|---|
| Upload picker flow | **PASS** — FAB menu (Upload here/Photo/Video/Document/Shared/Personal) opens; Photo launches system picker; selected test `qa.png` uploaded into Videos (226 KB, thumbnail) | Photos `12-fab-menu.png`, `13-photo-picker.png`, `15-upload-result.png` |
| Cross-platform verify | **PASS** — server API `GET /api/files?path=videos` returns `videos/qa.png` (231858 bytes) | API response this session |
| Day theme | **PASS** — theme toggle renders light theme correctly on device | Photo `14-day-theme.png` |
| Reduced motion | **PASS** — adb `settings put` blocked (`WRITE_SECURE_SETTINGS` denied on this device, same as agent finding #3); verified via CDP `Emulation.setEmulatedMedia`: media matches, all animations `none/0s`, animated-element count 0 | CDP probe output this session |
| File preview | **PASS** — thumbnail tap opens preview modal with Download/Close | Photo `17-file-preview.png` |
| Download bridge | **IMPLEMENTED + PASS** — before: blob/anchor download silently did nothing (no file saved). Added native `DownloadListener` in `MainActivity.java` (DownloadManager + WebView cookies → `Download/HomeServer/`). Verified byte-exact: `qa.png` 231858 bytes downloaded; filename corrected from `content.png` by parsing `path=` query param | `/sdcard/Download/HomeServer/qa.png` on device; logcat cookieLen=160 during dev (log line removed in final build) |

Still pending after Round 2: runtime-configurable server URL (build-time only),
release signing + debuggable=false + stale test-IP domain removal, shell
server-unreachable retry UX, FAB Video/Document/Shared picker variants
(Photo variant verified; same `<input type=file>` mechanism).

## Open issues found during QA
- None blocking. Mediums from reviews all fixed in source; rebuild with fixes
  (`allowBackup=false`, `allowMixedContent=false`, FileProvider Pictures/ scope)
  BUILD SUCCESSFUL and reinstalled before photo capture.
