# Automation Ecosystem

Local-first web automation, a project-isolated Playwright test library, and a command center for launching runs and reviewing their output.

## Start here

- [Project guide](docs/PROJECT-GUIDE.md) — architecture, phases, setup, dependencies, run/deploy flow, current status, and a future Docker path.
- [Command Center UX preview](docs/COMMAND-CENTER-UX-PREVIEW.md) — what the current UI does and proposed interaction improvements.
- [Phase 3 dashboard guide](dashboard/phase3/README.md) — detailed Windows setup, LAN access, environment/data safety, exports, and configuration.
- [Test project map](tests/projects/README.md) — suite isolation and commands.
- [Current handoff](HANDOFF.md) — latest session state and immediate next steps.

## Quick start (Windows)

```powershell
npm install
npx playwright install chromium
npm run dashboard
```

Open `http://127.0.0.1:3000`. Use **Local Sandbox (simulated)** to preview without contacting a target application. For a real project run, select its project and suite in Runner and review the environment and estimated duration before starting.
