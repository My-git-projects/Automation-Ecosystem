# Home Server — Android App Plan

**Status:** Plan only (2026-12-12, user chose "just want the plan"). No app built yet.
**Web app:** `home-server/` — Go stdlib-only single binary (linux/386 target for the
Centrino), embedded UI in `home-server/public/` (`index.html`, `login.html`, `app.js`,
day/night CSS), JSON REST API. Default bind `0.0.0.0:8080` (`HOME_ADDR`); local
development/demo server is **staging on port 8081** (`home-server/staging.ps1`,
also launched by `Launch-Home-Server.bat`). The old `:3033` demo launcher is
retired (2026-12-13) — do not start it.

## 1. What already exists (verified in repo)

| Fact | Evidence |
|---|---|
| UI is a single-page app, API-driven | `public/app.js` calls `/api/...` with `X-Home-App: 1` header on every request (fetch + XHR upload) |
| REST surface is complete | auth (`/api/auth/login|logout|me|change-password`), files (list/upload/content/thumb/rename/move/trash/restore), notes, notifications/broadcasts, portal links, Wi-Fi QR, admin/users/roles/audit |
| Auth = signed `HttpOnly` cookie only | `auth.go:504,565-577` `home_session`, `SameSite=Lax`; `resolveSession()` (`auth.go:619`) reads the cookie — **no `Authorization: Bearer` support anywhere** |
| Login has a CSRF-style gate | Login POST requires header `X-Home-App: 1` (`public/login.html:171`, enforced server-side) — any non-browser client must send it too |
| No PWA yet | No `manifest.webmanifest`, no service worker in `public/` (only html/js/css) |
| Plain HTTP on LAN by design | Cookie `Secure` flag only set over TLS/proxy (`auth.go:569-572`); accepted risk recorded in HANDOFF (2026-12-10) |
| Role-gated UI (must be preserved) | Admin/editor/viewer permissions hide Trash/Files/Notepad/Admin in web UI and are re-checked server-side — the Android app must *not* re-implement authorization, only render what `/api/auth/me` permits |
| Server already tracks file access | `GET /api/files/content|thumb` stamps `file-access.json` (cold-tiering) — Android browsing/previews trigger the same ageing rules for free |

## 2. Options considered

### A. Capacitor wrapper (recommended first release)
Wrap the existing `public/` UI in a native shell (Capacitor → Android WebView).
- **Pros:** 100% UI/API reuse, zero Go changes for v1, role-gating/themes/FAB/
  bottom-tab-bar already mobile-tuned (HANDOFF p5f), ships as a sideloadable APK.
- **Cons:** WebView performance ceiling on low-end phones; file download/upload
  quirks need native bridging (see §4); no offline mode without extra work.
- **Fit:** Family LAN app, sideload-only (not Play Store — `targetSdk`/policy
  overhead not worth it for a home server).

### B. PWA (installable web app)
Add `manifest.webmanifest` + icons + a service worker; "Add to Home Screen" from Chrome.
- **Pros:** No APK/signing at all; auto-updates with server binary.
- **Cons:** Chrome requires **HTTPS** for installability — today the server is
  plain HTTP on LAN, so this needs a TLS terminator (Caddy/nginx reverse proxy or
  Tailscale + `tailscale serve`) in front of `0.0.0.0:8080`. iOS/Safari PWA limits
  don't apply (Android-only goal), but push notifications need FCM-backed Web Push.
- **Fit:** Only if/when remote access via Tailscale/HTTPS exists. Can coexist with A.

### C. Native Kotlin / Jetpack Compose
Rebuild every screen natively against the same REST APIs (Retrofit/OkHttp).
- **Pros:** Best performance, real offline cache, Android share-intent upload
  ("Share → Home Server"), background uploads (WorkManager), push via FCM.
- **Cons:** Duplicates all web UI work (portal, files, trash, notepad, broadcasts,
  Wi-Fi QR, admin users/roles/audit, must-change-password flow) — the largest cost;
  two UIs to keep in sync forever.
- **Fit:** A later v2 for the 2–3 highest-value screens only (Files browse/preview/
  upload, Notifications, Share-Wi-Fi) *inside* the Capacitor shell is cheaper than
  a full native rewrite.

### D. Trusted Web Activity (Bubblewrap/TWA)
Chrome-backed wrapper of the hosted web app. Needs HTTPS + `assetlinks.json`
(domain verification) — blocked by plain-HTTP today; inferior to A for a LAN app.

## 3. Recommended path (phased)

### Phase 1 — Capacitor shell (v1, ~1–2 days)
1. New folder `home-server/android/` (Capacitor project; generated `android/` platform).
   - App id e.g. `com.family.homeserver` (finalise with user; sideload so no Play account needed).
   - `capacitor.config.ts`: `server.url` is **runtime-configurable, not baked** —
     first-run screen asks for LAN address (default from QR/mDNS if added later),
     stored in `SharedPreferences`; e.g. `http://192.168.x.x:8080` (Centrino) or `:8081` (staging dev/demo).
2. **Cleartext:** Android blocks HTTP by default → `android:usesCleartextTraffic="true"`
   scoped via `network_security_config.xml` to the configured LAN host only
   (document: never enable for arbitrary hosts).
3. **Auth:** WebView cookie jar persists `home_session` automatically — login page
   (`/login.html` → `POST /api/auth/login` with `X-Home-App: 1`) works unchanged.
   No server change needed for v1. Session expiry → app detects 401 from
   `/api/auth/me` and routes back to login.
4. **File bridges (the only real work):**
   - Preview/download of `/api/files/content`: intercept WebView downloads —
     save via `DownloadManager`/MediaStore or open in external viewer; blob: URLs
     need a JS→native bridge (current web preview fetches blob, `app.js:1062`).
   - Upload: existing XHR streaming upload works in WebView; add native
     `<input type=file>` accept mapping (Photo/Video/Document FAB types) and,
     later, share-intent receive.
5. **Lifecycle niceties:** splash screen with house/server logo, status-bar theme
   follows day/night CSS, back-button exits last-screen→login (don't lose session),
   keep WebView cookies across restarts (default), `hardwareAccelerated` on.
6. Build **debug APK → sideload on user's phone → UAT checklist** (§5).
   Release signing only if distributing to family phones (one keystore, kept
   outside git, like demo credentials).

### Phase 2 — Native-feeling upgrades (v1.1, optional, inside same shell)
- Share-to-app: Android `ACTION_SEND` intent → upload to chosen folder (personal/shared).
- Notifications: poll `/api/notifications` unread count (web already polls 30 s);
  local notifications on new broadcast. FCM push only if remote access exists.
- HTTPS option: if Tailscale/reverse-proxy lands, PWA (option B) becomes possible
  and the shell can point at the HTTPS URL unchanged.

### Phase 3 — Native screens (only if justified by UAT)
Compose screens for Files + Notifications only, reusing the REST API; requires
the server change in §4. Everything else stays WebView.

## 4. Server change needed ONLY for a native (non-WebView) client

`resolveSession()` accepts the cookie only. A Retrofit client can still work
with OkHttp's persistent `CookieJar` (cookie stored encrypted on device) — so
even Phase 3 can avoid a server change. If a token header is preferred later:
add an `Authorization: Bearer <same signed token>` fallback in
`resolveSession()` next to the cookie read (same `parseToken`/`tokenRevoked`
checks, same logout denylist) + Go tests mirroring the cookie cases. **Not
required for Phase 1/2** — do not touch auth for the wrapper.

## 5. UAT checklist for the APK (mirrors web journeys in HANDOFF)

- [ ] First-run server-address entry; wrong address → clear error, not WebView blank page
- [ ] Login as admin/editor/viewer; viewer sees no Trash/Files/Notepad/Admin (role chrome intact)
- [ ] Must-change-password first-login flow completes on phone
- [ ] Portal: link tiles open externally; Share-Wi-Fi QR renders for viewer, Router tile hidden
- [ ] Files: browse personal/shared, thumbnails, preview (image/text), download-to-device
- [ ] FAB upload: photo (camera+gallery), video, document; progress + error toast; file lands in StorageDir
- [ ] Trash: move/restore/purge respects role (viewer 403s surface as toasts, not crashes)
- [ ] Notepad: personal + shared notes CRUD per ACL
- [ ] Broadcasts: bell badge, panel mark-read syncs with web login on same account
- [ ] Cold tiering sanity: opening an idle file → 503 `FILE_IN_COLD_STORAGE` handled gracefully (message, not spinner forever)
- [ ] Session persistence across app restart; logout revokes (other devices unaffected)
- [ ] Day/night themes both render; bottom tab bar + upload FAB don't overlap (web measured fixes from p5f)

## 6. Testing in this repo

- New Playwright project? No — Android shell is device-tested via `mobile_mcp`/ADB
  (see AGENTS.md Android tooling) once a device/emulator is connected; current repo
  has **no** `tests/android-functional/` specs yet (folder does not exist), despite
  AGENTS.md reserving it. First Android spec (login → files list via accessibility
  ids) should land there with the Phase 1 build, run with WebdriverIO+Appium
  (`http://127.0.0.1:4723`) per AGENTS.md §1.
- Web regressions: existing home-server Playwright spec (9/9 at p5f) must stay green —
  Phase 1 changes no web code except, optionally, the blob-download bridge hook.

## 7. Risks / open decisions for user

1. **Server address discovery:** typed LAN IP vs mDNS (`home-server.local`) vs QR
   pairing — typed IP is v1-minimal; Centrino IP must be static/reserved in router.
2. **Plain HTTP:** acceptable on trusted home LAN (matches server design), but the
   APK must never default to a non-LAN/public URL without enabling TLS.
3. **Signing/distribution:** single sideload APK per phone update = rebuild+reinstall;
   fine for family scale. Play Store is out of scope.
4. **Name/icon:** reuse current house+server glyph from web UI for splash/launcher icon.

## 8. Explicitly not doing (this plan)

No code changes, no server auth changes, no `playwright.config.ts` changes,
nothing committed to Centrino deploy path. Next step when user approves:
scaffold `home-server/android/` (Phase 1.1) on a new `p`-branch per repo convention.
