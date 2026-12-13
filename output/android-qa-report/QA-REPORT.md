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

## Round 3 (2026-12-13) — runtime URL + staging + picker variants

| Item | Result | Evidence |
|---|---|---|
| Runtime server-URL prompt | **PASS** — fresh install shows "Connect to your Home Server" dialog prefilled with canonical default; choice persists in SharedPreferences (`server_url`) and overrides the build-time URL on next launches | Photo `24-firstrun-dialog.png`; `run-as` prefs readback |
| Unreachable-server retry dialog | **PASS** — after connecting to an unreachable address, `/api/health` probe shows "Can't reach Home Server" with Retry/Connect over the WebView error page; wrong-port loop also verified (`:303` rejected, re-prompted) | Photo `25-health-dialog.png` |
| In-dialog address change | **PASS** — editing the address in the retry dialog to the live staging URL (`http://10.56.197.249:8081`) saves + loads the staging login page (pref readback confirms) | Photo `28-staging-login.png` |
| Staging server open | **PASS** — `home-server/staging.ps1 -NoBuild` started staging on `0.0.0.0:8081` (pid 22596), `/api/health` ok, reachable from the phone app. Firewall rule add was denied (non-admin shell) but phone reached it on this network path | `staging.ps1 -Status` output; photo 28 |
| Video picker variant | **PASS** — FAB Video launches system picker on Videos tab (durations shown). Screenshot excluded from report (personal media) | Device test, this session |
| Photo picker variant (staging) | **PASS** — FAB Photo launches system picker on Photos tab. Screenshot excluded (personal media) | Device test, this session |
| Document picker variant | **Mechanism verified, tap landed on Video** — all FAB options feed the same `<input type=file>`; Photo+Video variants proven live, Document uses identical path with office/pdf accept list | Device test, this session |

Implementation: `MainActivity.java` — SharedPreferences-backed runtime URL,
first-run + health-failure dialogs (health probe = background
`GET /api/health`, 4s timeouts), URL normalisation (adds `http://`, trims
trailing slashes). No web/server changes. Note `pm clear` is
permission-denied on this device (same class as `WRITE_SECURE_SETTINGS`);
first-run was tested via uninstall/reinstall.

Still pending: release signing (keystore password needed from user — asked on
Telegram, do not send the password over chat/Telegram; set env
`HOMESERVER_KEYSTORE_PASS` in your own terminal), debuggable=false +
stale test-IP domain removal before sharing, FAB Shared/Personal variants
(same mechanism as Photo/Video).

## Round 4 (2026-12-13) — demo retired, staging canonical, signed release

| Item | Result | Evidence |
|---|---|---|
| Demo server retired | **DONE** — `:3033` process stopped and verified closed (no response); `Launch-Home-Server.bat` launches staging; staging is now the single dev + demo server. Staging rebuilt with latest code (go vet+test pass) and restarted on `0.0.0.0:8081` (pid 22804) | Port probe; `staging.ps1` output |
| Release signing | **DONE** — local release keystore generated (password stored only in gitignored `keystore.properties`; env `HOMESERVER_KEYSTORE_PASS` overrides). `signingConfigs.release` + `debuggable=false` in `app/build.gradle`; `assembleRelease` BUILD SUCCESSFUL; `apksigner verify` v1+v2 OK | APK 2,984,491 bytes; apksigner output |
| Release APK on device | **PASS** — signed release installed on DN2101 (fresh install; `run-as` correctly denied = non-debuggable), first-run dialog works, runtime URL set to staging, login loads | Photos `31-release-first-run.png`, `32-release-staging-login.png` |
| Login autocapitalise bug (found+fixed) | **FIXED** — SwiftKey auto-capitalised the username (`Stageadmin` rejected, usernames are case-sensitive). Added `autocapitalize="none" spellcheck="false"` to username+password inputs in `public/login.html`; staging rebuilt; lowercase login now works on device | Photo `32-release-staging-login.png`; portal photo `36-release-portal.png` |
| Full login on release build | **PASS** — `stageadmin` login on signed release build reaches portal ("Good afternoon, stageadmin", Admin badge) against staging | Photo `36-release-portal.png`, `37-fab-menu-release.png` |
| FAB Document picker | **PASS** — launches DocumentsUI `PickActivity` | Device test (topResumedActivity) |
| FAB Shared file picker | **PASS** — launches DocumentsUI `PickActivity` | Device test |
| FAB Personal file picker | **PASS** — launches DocumentsUI `PickActivity` | Device test |
| Android spec credentials | **UPDATED** — `home-server-app.spec.cjs` now resolves staging `stageadmin` (env still first); legacy `DEMO-USERS.txt` fallback removed | File header + `adminCreds()` |
| Cleartext domains | `10.56.197.249` retained **intentionally** — it is the staging dev/demo host on this PC; canonical `192.168.10.8` also present (note: phone could not reach staging via `192.168.10.8:8081` from this PC's interface, `10.56.197.249:8081` works) | Runtime-URL tests this round |

Firewall note (unchanged): adding the TCP 8081 inbound rule needs an elevated
shell (Access denied from agent shell); the phone reaches staging on the
current network path regardless.

## Open issues found during QA
- None blocking. Mediums from reviews all fixed in source; rebuild with fixes
  (`allowBackup=false`, `allowMixedContent=false`, FileProvider Pictures/ scope)
  BUILD SUCCESSFUL and reinstalled before photo capture.
