# Google Play Deployment Guide — Home Server Android App

**App:** `com.family.homeserver` (Capacitor WebView shell over `home-server/` web UI)
**Status:** Signed release APK + AAB build locally verified (2026-12-13). Not yet Play-submittable — see Blockers.
**Companion docs:** `docs/HOME-SERVER-ANDROID-APP-PLAN.md`, `home-server/android/README.md`

> ⚠️ Read the Blockers section first. The technical build is the easy part;
> Play approval for this app shape (remote-URL WebView shell on a home LAN
> server) has three hard problems: target API 36, a publicly reachable
> HTTPS server for Google's reviewers, and the Minimum Functionality policy.

---

## 1. Hard blockers (must fix before submission)

### 1.1 Target API 36 (Android 16) — required since 2026-08-31
New apps/updates on phones/tablets must target **API 36**. Current project:
Capacitor 6, AGP 8.2.1, compile/target SDK 34, JDK 17 only.

Upgrade path (do in this order, verify build after each step):
1. Install **JDK 21** (Temurin 21) — Capacitor 8 requires it. Keep JDK 17 for
   the Go/Android pipeline if needed; point `JAVA_HOME` at 21 for Android builds.
2. Upgrade Capacitor: `npm i @capacitor/core@^8 @capacitor/android@^8` +
   `@capacitor/cli@^8` (dev), then `npx cap sync android`.
3. Gradle: AGP 8.13.x, Gradle wrapper 8.14+, `compileSdkVersion = 36`,
   `targetSdkVersion = 36` in `variables.gradle`.
4. `sdkmanager "platforms;android-36" "build-tools;36.0.0"` — **already done**
   (installed 2026-12-13, alongside android-34).
5. Re-run: `gradlew assembleRelease bundleRelease`, reinstall on DN2101,
   repeat the login/picker/download smoke tests from the QA report.
6. Watch for behaviour changes at target 36: edge-to-edge enforcement,
   POST_NOTIFICATIONS, photo picker, foreground-service rules. Our native
   code (download bridge, file picker via WebView) should be unaffected,
   but re-verify the Round 2/3/4 checklists.

Until this is done, Play Console will reject any upload.

### 1.2 Public HTTPS server for review — the biggest blocker
The app loads a URL the user types (default `http://192.168.10.8:8080`, dev
staging `http://10.56.197.249:8081`). Google's reviewers are **not on your
LAN**: they will see the first-run dialog / "Can't reach Home Server" and
fail the app for non-functional login.

Before submitting you must provide one of:
- **A publicly reachable HTTPS deployment** of the home-server (e.g. the
  Centrino behind a domain + TLS, or a small VPS/tunnel), **and**
- In Play Console → App access instructions: a **reviewer demo account**
  (`username`/`password` for a role that can log in and use Files) plus the
  exact server URL to enter in the first-run dialog.

Also note: Play requires **HTTPS** for network traffic in most cases; our
cleartext exception is scoped to two LAN IPs in
`network_security_config.xml`. A public HTTPS endpoint fits the default
policy with no cleartext exception needed for it.

### 1.3 Minimum Functionality policy (WebView-wrapper risk)
Play rejects apps that are "little more than a webview/website wrapper".
Mitigations already built in (call these out in the release notes / review
notes):
- Native download bridge (DownloadManager integration, real file saving)
- Native system photo/video/document pickers working through the WebView
- Runtime server-URL configuration with health-check UX (native dialogs)
- Persistent WebView session/cookies, native file handling
Strengthen further before submitting (recommended):
- Add **share-sheet / open-in** for downloaded files, push notifications
  (FCM) for server notifications, and/or a native settings screen.
- Ensure the first-run experience for a reviewer (public HTTPS URL
  prefill option) doesn't look like an empty shell.

If review still rejects under Minimum Functionality, the fallback is a
native (Kotlin/Compose) client per Phase 3 of the plan doc — budget for
that possibility.

---

## 2. Signing & bundles

| Item | Current state |
|---|---|
| Upload keystore | `home-server/android/android/release.keystore` (local, **gitignored**) |
| Password | Only in gitignored `keystore.properties`; override with env `HOMESERVER_KEYSTORE_PASS` |
| Release build | `gradlew assembleRelease` → `app-release.apk` (verified, `apksigner` v1+v2) |
| Play bundle | `gradlew bundleRelease` → `app-release.aab` (2.8 MB, verified builds) |

**Back up the keystore + password outside this PC now** (password manager /
encrypted USB). With Play App Signing enrolled, Google holds the final
signing key, but losing the *upload* key blocks updates until you reset it
through Play support (slow). Never commit either file.

Play Console flow: create app → Release → **Enroll in Play App Signing**
(upload key becomes the "upload key", Google signs user deliveries with the
app signing key). Upload **.aab only** — APK uploads are not accepted for
new apps.

## 3. Developer account & testing tracks

1. **Play Console account:** one-time US$25, identity verification
   (personal accounts created after 2023-11-13 also need DUNS/ID checks
   depending on account type).
2. **Closed testing (mandatory for new personal accounts):** 12 opted-in
   testers, continuously for **14 days**, before you may apply for
   production access. Plan the calendar: recruit 12+ testers (family
   members with Google accounts work) on day 1 of having a working AAB.
3. Tracks: Internal testing (instant, for your own devices) → Closed
   testing (the 12/14-day gate) → Production (review ~1–7 days).

## 4. Store listing & policy forms

- **Privacy Policy URL (mandatory, hosted HTTPS page):** must describe:
  files/photos/videos uploaded to *your own* home server, account login,
  cookies (`home_session`), no analytics/ads currently. Host it on the
  public server from §1.2 or any static host; link GitHub repo file is OK
  only if publicly reachable (this repo is private — host it properly).
- **Data Safety form:** declare — Personal info: user IDs (username);
  Files/photos/videos: user-selected, uploaded to the user's own server
  (collected? it's transmitted to a server *the user configured* — declare
  honestly: data is sent off-device to the user-specified server, not
  shared with third parties, encrypted in transit only over HTTPS);
  no data sold, no ads, no location.
- **Content rating:** questionnaire (user-generated content, simulated
  gambling = none, etc.) → likely "Everyone" with UGC designation.
- **Target audience:** adults/family; not primarily children (avoids
  Families policy burden).
- **App access (review instructions):** demo account + server URL +
  steps: enter URL → login as `reviewer` → Files → upload/download.
- **News / COVID / accessibility declarations:** not applicable.
- **Listing assets:** 512×512 icon, feature graphic 1024×500, ≥2 phone
  screenshots (reuse `output/android-qa-report/` photos — but retake
  against the public HTTPS server so no LAN IP is visible), short+full
  description mentioning family photo/video server, native downloads.

## 5. Recommended sequence (next steps)

1. ☑ AAB pipeline proven locally (target 34). ☐ **Upgrade to target 36**
   (§1.1) — JDK 21 + Capacitor 8; re-run device smoke tests.
2. ☐ Stand up public HTTPS home-server (Centrino domain/TLS or tunnel) +
   create `reviewer` demo account; host Privacy Policy page there.
3. ☐ Back up keystore/password off-PC. Enroll in Play App Signing.
4. ☐ Create Play Console app (`com.family.homeserver`), $25 account,
   identity verification.
5. ☐ Internal track upload (target-36 AAB) → install via Play on DN2101
   → smoke test the Play-delivered build.
6. ☐ Closed track: recruit 12 testers, start 14-day clock immediately.
7. ☐ Complete listing, Data Safety, content rating, App access notes.
8. ☐ Apply for production → submit → respond to any review queries
   (expect a Minimum Functionality question; answer with §1.3 mitigations).

## 6. What "done" looks like

Play Console shows the app in Production; `com.family.homeserver` on the
Play Store installs and logs in against the public HTTPS server from a
phone that has never seen your LAN.
