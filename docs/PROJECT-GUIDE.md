# Automation Ecosystem — Project Guide

**Snapshot:** 2026-12-03. This guide describes the checked-in implementation and recent handoff. The dashboard is a local application with optional private-LAN access; it is not currently deployed as a public hosted service. “Command Center” is the user-facing name going forward.

## What the system does

The repository combines application-specific browser automation with a local control surface. The Command Center lets an operator select an environment, project, suite, and cases; launch or stop a run; watch output; inspect saved history; and export reports. Test code remains runnable directly through Playwright as well.

There is also an optional local assistant prototype in `assistant/`. Chat, file context, and voice integrations were implemented, but real microphone/TTS setup and end-to-end validation remain incomplete. The current work focus is the Command Center and test runner. Android/Appium and performance tooling are represented in configuration/dependency choices, but corresponding in-repo test suites are not yet present.

## Architecture and run flow

```mermaid
flowchart LR
  Operator[Operator browser / phone] --> UI[Command Center static UI]
  UI -->|same-origin REST + SSE| API[Express server]
  API --> Config[ecosystem.config.json]
  API --> Runner[RunManager + shared run lock]
  Runner -->|child process| PW[Playwright project runner]
  PW --> Web[Target staging application]
  PW --> Reporter[Playwright reporter]
  Reporter --> History[Local run JSON + logs]
  Runner --> History
  History --> Export[ExcelJS reports / CSV and XLSX exports]
  UI -->|status/events| API
  API --> Env[dev/test shared store or isolated prod store]
  API --> LAN[LAN authorization middleware]
```

### Future AI Assistant tab (planned)

The planned navigation order is **Overview → Runner → Live Monitor → AI Assistant → Results**. The assistant should be a triage and explanation layer attached to a selected run/case, not another test runner. It can build a bounded, redacted evidence bundle from run JSON, case metadata, relevant log excerpts, and explicitly attached artifacts. A model/provider gateway routes private run triage to local Ollama by default. An optional external GenAI provider can answer questions that need current external information, only when enabled and after the user sees what context would be sent.

Recommended structured triage fields: issue category (`test-script`, `application`, `environment`, `data`, `dependency`, `unknown`), concise summary, observed vs expected, likely causes ranked with confidence, evidence pointers to case/log/artifact locations, next diagnostic checks, safe workaround, and whether a human should review before retrying. The assistant should distinguish evidence from inference and should not silently edit tests, rerun suites, or deploy fixes.

Use two cache concepts carefully:

- A local playbook/template cache stores stable output schemas, triage rules, and known issue guidance so requests stay consistent. Keep templates versioned.
- An application-level result cache can reuse a prior triage for a normalized issue fingerprint (error signature, failed step/category, runner/model/template versions), with a freshness policy and a link to the source run. Exclude secrets and customer values from the key. Invalidate when relevant versions change.

The schema still consumes some prompt/context tokens unless the selected model runtime/provider supports prefix or prompt caching. The reliable savings come from bounded context, reusing normalized triage for duplicate errors, and asking the model for concise structured fields rather than repeatedly sending whole logs. A live-information provider should be an explicit separate route; local Ollama knowledge is not current web search.

Implementation should start with read-only triage on saved Local Sandbox and sanitized failed runs, then add user follow-up questions scoped to the selected run, and only later add the optional external provider. Never include credential files, tokens, full browser state, unfiltered customer records, or raw traces by default.

1. The UI reads public project/suite configuration from the Express API. Private command strings are not sent to the browser.
2. A selection is validated against `dashboard/phase3/ecosystem.config.json`, environment rules, and the shared run lock.
3. The runner starts the configured local command as a child process. For Pulse/BDL this invokes Playwright with the matching isolated project selector.
4. Output is parsed into progress, issues, and a final run record. The UI receives live events over Server-Sent Events; the monitor can request a stop.
5. Run JSON/logs persist under the configured local data directories. Reports can be generated as Excel and filtered CSV/XLSX exports.

### Main components

| Area | Location | Responsibility |
| --- | --- | --- |
| Test suites | `tests/projects/<project-id>/` | Isolated app specs, helpers, modules and scenarios |
| Project runner scripts | `projects/<project-id>/scripts/` | Project-specific PowerShell entry points |
| Playwright config | `playwright.config.ts` | Browser and app-specific project discovery/isolation |
| Command Center | `dashboard/phase3/public/` | Overview, Runner, Live Monitor and Results UI |
| Command Center API | `dashboard/phase3/server/` | Express API, run coordination, LAN authorization and status |
| Runner/reporting | `dashboard/phase3/src/` | Config validation, process execution, history, Excel and event parsing |
| Runtime configuration | `dashboard/phase3/ecosystem.config.json` | Projects, suites, commands, environments, estimates and tool patterns |
| Local assistant prototype | `assistant/` | FastAPI chat/file/voice service; separate from the Command Center server |
| Shared handoff/status | `HANDOFF.md`, `shared-state/` | Human progress notes and small runtime status artifacts |

## Development phases

This is a reconstruction from milestone notes and `HANDOFF.md`; phases reflect the work sequence, not a formal release contract.

1. **Phase 1 — Automation foundation and analytics:** Playwright web suites, project registry, JSON report ingestion and an initial local analytics dashboard. Generic smoke checks, application tests and early Android/cross-platform/performance placeholders were established.
2. **Phase 2A — Local assistant:** FastAPI chat interface backed by local Ollama, project context, file parsing and a bounded tool allowlist. Server startup/HTTP behavior had environment limitations at the initial checkpoint.
3. **Phase 2B — Voice prototype:** Optional faster-whisper transcription, Piper TTS, wake-word listener and WebSocket status/confirmation flow. Dependencies and endpoints were checked; a complete real microphone and configured Piper voice round trip remains a local-machine validation task.
4. **Phase 3 — Command Center and operational controls:** Reworked dashboard into Overview, Runner, Live Monitor and Results; suite estimates, run lock, history, Excel export, credential workbook support, environment separation, LAN authorization and launcher support were added.
5. **Project-specific automation and isolation:** Pulse Admin gained reusable helpers, business modules and S01–S07 scenarios. BDL Fleet Management has its own specs and runner. Playwright selectors and root npm shortcuts isolate them.
6. **Current refinement:** Run selection/monitor compatibility and regression fixes. A recent Pulse full-suite baseline in the handoff was 43 discovered cases in the Command Center configuration; later regression execution and targeted retries are recorded there. BDL has previously had staging login/navigation failures. Treat staging outcomes as time-sensitive.

## Current state and pending work

### Available now

- `npm run dashboard` starts the Phase 3 Command Center on port 3000 by default.
- `npm run test:pulse` and `npm run test:bdl` invoke isolated project runners. `npm run test:all` is the explicit combined command.
- The simulated Local Sandbox can exercise the interface without target-site access.
- Local history, logs, Excel reports and credential workbooks use the dashboard's configured data paths. Production-mode storage is isolated from shared dev/test data and has initialization/scrub commands.
- Private-LAN phone access is supported with an authorization key/cookie flow. This is intended for trusted private Wi-Fi, not public exposure.

### Pending / incomplete

- Complete a real microphone transcription and configure/test the optional Piper voice model; verify the wake-word experience on the target PC.
- Validate Android automation on a connected device with Appium/UiAutomator2; the configured Android and cross-platform Playwright project slots do not themselves mean app specs exist.
- Add actual k6/JMeter and Android-vitals checks before advertising those as runnable suites.
- Resolve or recheck BDL staging login/API configuration if a fully green combined run is required.
- On the next authorized Pulse run, confirm the latest project-specific live-monitor behavior during an in-progress run (the latest handoff only confirmed completed-run filtering).
- Decide and implement UX improvements from the companion preview.
- Add container packaging only after choosing the supported host/device-access model.

## Installation and dependencies

### Prerequisites

- Windows PowerShell for the checked-in launchers and PowerShell project runners.
- Node.js 18 or newer (dashboard package engine); use a currently supported LTS release for new installations.
- npm and Git.
- Playwright browser binaries for the browser(s) being run. Example: `npx playwright install chromium`.
- For real suites: network access and authorized test accounts for the target staging apps. Credentials are local/ignored; do not commit them.

### Node packages

Install root dependencies with `npm install` (prefer `npm ci` for repeatable clean installs where the lockfile is current).

| Package | Used for |
| --- | --- |
| `@playwright/test` | TypeScript browser test runner and fixtures |
| `@types/node` | Node.js TypeScript types |
| `exceljs` | Dashboard Excel report/workbook handling |
| `express` | Phase 3 dashboard HTTP API/static server |
| `@axe-core/playwright` | Accessibility audit integration (no current suite is implied) |
| `lighthouse`, `playwright-lighthouse` | Lighthouse/Core Web Vitals integration (suite still pending) |
| `webdriverio` | WebdriverIO client dependency for future/current Appium work; no Android specs are presently listed in the repo map |

Playwright browser executables are separate from npm packages. Install them after dependency installation. Appium server, Android SDK/ADB, device drivers, and k6/JMeter are external tools and are not installed by `npm install`.

### Optional assistant Python environment

The assistant is a separate service on `127.0.0.1:8765`, with Ollama expected at `http://localhost:11434`. From `assistant/` create a virtual environment and install `requirements.txt`. The list includes FastAPI/Uvicorn, HTTPX/Pydantic, document readers (`pypdf`, `openpyxl`, `python-docx`, `xlrd`), and optional voice/audio/model packages (`faster-whisper`, `av`, `openwakeword`, `sounddevice`, `numpy`, `piper-tts`, WebSockets). Audio/model packages can require platform-specific binaries, microphone permissions, model downloads, and significant disk/CPU/GPU resources. The assistant is not a dependency of the Command Center.

## Commands and operations

```powershell
# Install and launch the Command Center
npm install
npx playwright install chromium
npm run dashboard

# Isolated test suites
npm run test:pulse
npm run test:bdl

# Explicit combined run
npm run test:all

# Dashboard checks/tools (these do not replace target-app tests)
npm run dashboard:smoke
npm run dashboard:verify
npm run environment:status
```

For LAN access, follow the detailed [Phase 3 guide](../dashboard/phase3/README.md); it covers private Wi-Fi, firewall setup and authorization recovery. Do not expose port 3000 to the public internet. Keep test accounts least-privileged and use environment-specific accounts.

### Data and configuration

- Edit `dashboard/phase3/ecosystem.config.json` to register a project, suites, allowed tools, local commands, case metadata and time estimates.
- Keep commands scoped to project paths and the matching Playwright project selector. Generic browser projects intentionally ignore `tests/projects/**`.
- Dashboard history/log/report paths are resolved by its environment manager. Dev and test share the non-production store; prod uses a distinct store and requires explicit initialization.
- `shared-state/session.json` is reserved as an optional runtime bridge for dynamic cross-platform IDs/tokens/OTPs. Do not commit secrets.
- Credential files, generated reports and local run state should remain outside version control according to `.gitignore`.

## Deployment model and future Docker path

### Today

The supported path is local Windows execution. `Launch-Automation-Ecosystem.bat` delegates to `Launch-Automation-Ecosystem.ps1`; the supervisor can manage local services such as the dashboard/Appium. The dashboard binds to `0.0.0.0:3000` by default but requires key-based authorization for non-loopback LAN clients. This is LAN reachability, not cloud deployment. No Dockerfile, Compose file, CI deployment workflow or public hosting contract is currently present.

### Recommended containerization sequence

1. **Separate configuration from writable data.** Make the repository/image immutable; mount explicit volumes for `dashboard/phase3/data`, generated reports and any approved credential workbook. Provide `.env.example` with placeholders only.
2. **Create a dashboard image first.** Use a pinned Node LTS base, install with `npm ci`, copy only needed source, run as a non-root user, expose 3000, and add a health check for a read-only status endpoint. Keep secrets out of image layers and build args.
3. **Add Compose for local reproducibility.** Bind the web UI to loopback by default (`127.0.0.1:3000:3000`), mount persistent data, set environment variables, and document backup/restore. LAN mode should be an explicit opt-in.
4. **Choose how browser tests run.** A runner container needs Playwright's matching browser dependencies and browser binaries. Since suites access target websites, ensure outbound network and test credentials are deliberately provided. Do not run untrusted test code with host mounts or Docker socket access.
5. **Treat Android as a separate device integration.** A container cannot transparently own a Windows USB/ADB/Appium device. Prefer a host-side Appium/ADB service or a dedicated Android runner and document the bridge/network boundary. Keep it out of the basic dashboard image.
6. **Keep the assistant optional.** Its Ollama model, audio devices and Python ML dependencies make a separate service/profile more appropriate. CPU/GPU, model storage, microphone forwarding and TTS voice files need explicit host-specific setup.
7. **Validate portability.** From a clean clone, build, start the simulated sandbox, create a report, restart with the same volume, and confirm history persists. Only then document the image as installable on other systems.

For GitHub, commit source, lockfiles, sample config and safe documentation. Do not commit `.env`, account workbooks, tokens, customer exports, generated run history, voice models or Ollama weights. A future GitHub Actions workflow can build/check the dashboard image; publish to GHCR only after a release/tag policy and secret/data handling are agreed.

## Source-of-truth notes

For latest run outcomes and session-specific details see [`HANDOFF.md`](../HANDOFF.md). For test folder rules see [`AGENTS.md`](../AGENTS.md). This guide summarizes the current architecture and should be updated when runner, deployment, or suite support changes.
