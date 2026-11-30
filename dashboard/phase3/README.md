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
- The server binds only to `127.0.0.1`. Do not expose it on a network without adding authentication.
- The dashboard never writes to the repository's `HANDOFF.md` or `shared-state/STATUS.json`.
- The credential template contains blank values. Fill it only with dedicated low-privilege test accounts; avoid production credentials.

## Configure suites

Edit `ecosystem.config.json` to map a project and suite to an existing local command. Paths and commands in the checked-in configuration use this repository's existing Playwright layout. Android/Appium and k6 suites should be added only after their runner configuration and test files exist locally. For richer per-case reporting, add a Playwright annotation with type `dashboard` and a JSON description, or call `src/test-recorder.js` with case inputs, observed negative messages, and recovery actions. Password-like fields are masked before they enter run history or Excel.

The Excel report contains Summary, Test Cases, Test Inputs, Negative Messages, Error Handling, Issues, and Execution Log sheets. When there are no runs or structured case details, it produces an empty/safe report rather than failing. Rotation candidates remain pending until a test explicitly confirms the app accepted the password and a re-login succeeded.
