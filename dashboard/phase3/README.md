# Phase 3 local test workspace

Phase 3 adds four local dashboard screens (Overview, Configure run, Live run, Results), pre-run ETA and Pass/Fail/Skipped history, filtered result exports, per-project Excel reports, and a project-indexed credential workbook with confirmed-rotation tracking.

## Start on Windows

From `D:\Automation-Ecosystem`:

```powershell
npm install
npm run dashboard
```

Open `http://127.0.0.1:3000`. Use **Local Sandbox (simulated)** to preview the screens and create a sample Excel report without contacting a website, device, or credential store. `npm run dashboard:smoke` runs a local integration check using temporary data. `npm run sample:credentials` creates a blank credential workbook template.

## Local data and privacy

- Source runs and logs are kept under `dashboard/phase3/data/`.
- Generated Excel reports are kept under `dashboard/phase3/data/reports/`.
- The optional workbook, pending rotation records, and backups are kept under `dashboard/phase3/data/credentials/` and ignored by Git.
- The server defaults to `0.0.0.0:3000` so it can accept phone connections. Any non-loopback host is protected by the LAN access-key check. Set `DASHBOARD_HOST` and `DASHBOARD_PORT` to override the bind address or port. Run it only on a trusted private Wi-Fi network; do not port-forward the dashboard from your router.
- Both `npm run dashboard` and `npm run dashboard:lan` print `http://127.0.0.1:3000`, detected LAN URLs, and a first-time/recovery authorization link. The access key itself is stable in `%USERPROFILE%\\.automation-ecosystem\\lan-access-key`; the browser stores an HttpOnly authorization cookie for one year. Open the key link once in each browser profile, then bookmark and reuse the plain LAN URL. If the key prompt returns, the browser cleared site data, the laptop's IP changed (cookies belong to the IP origin), or the URL is being opened in another browser profile.
- **Phone setup (Windows):** connect the PC and phone to the same non-guest Wi-Fi. Check the profile with `Get-NetConnectionProfile`; if needed, use `Set-NetConnectionProfile -InterfaceIndex <index> -NetworkCategory Private`. In an elevated PowerShell window, add the Private-only port rule: `New-NetFirewallRule -DisplayName "Automation-Ecosystem dashboard (LAN)" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private`. Then run `npm run dashboard:lan` from the repository root and open the printed `http://<LAN-IPv4>:3000/?key=...` link on the phone. If Windows Firewall prompts, allow Private networks only. The key link is printed again at each startup; the device cookie lasts 30 days. Check `ipconfig` if no LAN link is printed. Remove the rule when no longer needed with `Remove-NetFirewallRule -DisplayName "Automation-Ecosystem dashboard (LAN)"`.
- The dashboard UI and API are served from the same origin and use relative `/api/...` requests, so no permissive CORS policy is needed. The LAN middleware accepts only loopback or private-network clients and requires the access key for other devices. A VPN or guest-Wi-Fi client isolation can still prevent the phone from reaching the PC.
- **Reserve the permanent Wi-Fi address used on this laptop:** Router DHCP currently hands the laptop `192.168.10.8`; the Wi-Fi adapter MAC previously provided is `B4:0E:DE:98:44:C3`. In the router at `http://192.168.10.1`, open Network > LAN > Reserve IP Address and add that MAC (colon-separated) with IP `192.168.10.8`, then save. The reservation table must show the entry; the earlier screenshot showed it empty, so the address was not yet reserved at that point. Keep DHCP enabled. Reconnect Wi-Fi or run `ipconfig /renew`, then verify Wi-Fi still has `192.168.10.8`. If the adapter uses MAC randomization, reserve the current Wi-Fi MAC shown by `Get-NetAdapter -Name 'Wi-Fi'` or turn randomization off for this network. The server now prefers this configured address and warns/falls back to actual detected addresses if it is not assigned. `DASHBOARD_LAN_IP` can override the configured preferred address.
- **Desktop launcher:** Double-click `D:\Automation-Ecosystem\Launch-Automation-Ecosystem.bat`. It reuses a healthy dashboard on port 3000, refuses to disturb an unrelated process using that port, otherwise starts the server in a visible console and opens the browser when `/api/config` responds.
- **Create a branded Desktop shortcut:** Install ImageMagick so `magick` is available, then run this PowerShell one-liner. It converts the included SVG mark to a multi-size icon and creates a shortcut to the launcher:

  ```powershell
  $repo='D:\Automation-Ecosystem'; $svg=Join-Path $repo 'dashboard\phase3\public\automation-ecosystem-logo.svg'; $ico=Join-Path $repo 'Automation-Ecosystem.ico'; $bat=Join-Path $repo 'Launch-Automation-Ecosystem.bat'; if(-not (Get-Command magick -ErrorAction SilentlyContinue)){throw 'Install ImageMagick first'}; & magick $svg -background none -define icon:auto-resize=256,128,64,48,32,16 $ico; if($LASTEXITCODE -ne 0){throw 'ICO conversion failed'}; $desktop=[Environment]::GetFolderPath('Desktop'); $w=New-Object -ComObject WScript.Shell; $s=$w.CreateShortcut((Join-Path $desktop 'Automation-Ecosystem.lnk')); $s.TargetPath=$bat; $s.WorkingDirectory=$repo; $s.IconLocation="$ico,0"; $s.Description='Start the Automation-Ecosystem dashboard'; $s.Save()
  ```
- `ECOSYSTEM_ENV=dev` (default) and `ECOSYSTEM_ENV=test` share the existing non-production run history, logs, reports and credential workbook (`dataScope=dev-test`). This lets tests reuse local development history and test credentials without copying. Runs and reports are tagged with their runtime environment.
- `ECOSYSTEM_ENV=prod` routes history, logs, Excel reports, credentials, rotation state and backups into `data/environments/prod/`, separate from the shared dev/test store. The simulated `local-sandbox` project is blocked in production. Production runs require an initialized production marker and a credential workbook marked `prod`; inherited `BASE_URL` / `TEST_*` variables are cleared (use `PROD_BASE_URL`, `PROD_TEST_USERNAME`, and `PROD_TEST_PASSWORD` only when intentionally needed).
- **Production setup:** set `$env:ECOSYSTEM_ENV='prod'`, run `npm run environment:scrub-prod` to quarantine unmarked or dev/test artifacts if present, then `npm run environment:init-prod` and `npm run sample:credentials`. Fill only production-approved test-account values in the new workbook. Start the server with the same environment setting. `npm run environment:status` shows the active storage paths.
- **Dev/test cleanup:** run `npm run environment:reset` while `ECOSYSTEM_ENV` is `dev` or `test`. It archives run JSON, logs and reports under `data/environments/archives/dev-test/` and leaves the production folder, shared credentials, and credential-rotation state untouched.
- **Production scrub:** `npm run environment:scrub-prod -- --dry-run` lists unmarked or dev/test artifacts. `npm run environment:scrub-prod` moves those files outside the production store into `data/environments/quarantine/`; rerun it to confirm the store is clean. `npm run environment:init-prod` refuses to initialize while files remain in the production directory.
- The dashboard never writes to the repository's `HANDOFF.md` or `shared-state/STATUS.json`.
- The credential template contains blank values. Fill it only with dedicated low-privilege test accounts; avoid production credentials.

## Configure suites

Edit `ecosystem.config.json` to map a project and suite to an existing local command. Paths and commands in the checked-in configuration use this repository's existing Playwright layout. Android/Appium and k6 suites should be added only after their runner configuration and test files exist locally. For richer per-case reporting, add a Playwright annotation with type `dashboard` and a JSON description, or call `src/test-recorder.js` with case inputs, observed negative messages, and recovery actions. Password-like fields are masked before they enter run history or Excel.

The Excel report contains Summary, Test Cases, Test Inputs, Negative Messages, Error Handling, Issues, and Execution Log sheets. When there are no runs or structured case details, it produces an empty/safe report rather than failing. Rotation candidates remain pending until a test explicitly confirms the app accepted the password and a re-login succeeded.
