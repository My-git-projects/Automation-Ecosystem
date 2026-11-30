# HANDOFF.md — Live Progress & Session State

## Last Updated
- **Date:** November 30, 2026
- **Last Active Agent:** ChatGPT (continued from Claude's Phase 2A handoff)

## Phase Summary
- **Phase 1 (functional automation + analytics dashboard): COMPLETE as of this snapshot.**
- **Phase 2A (local assistant chatbox): COMPLETE on `dev-p2`.**
- **Phase 2B (local voice input and TTS): websocket/dependency and error-handling fixes committed on `dev-p2`; real audio/model checks remain.**

## Phase 2A — Assistant Checkpoint (2026-11-30)
- Reviewed `assistant/server.py`, `assistant/tools.py`, `assistant/file_parser.py`, `assistant/requirements.txt`, and `assistant/static/index.html`.
- Assistant UI now uses the dashboard's dark navy/blue/purple palette and triangular atom mark. It has a responsive two-pane workspace, branch/Ollama/ADB-Appium status pills, project selection, quick actions, attached-file list/chips, drag/drop and attach controls, Markdown tables/code blocks with copy buttons, collapsible tool calls, and an AbortController/finally path that restores Send and re-enables actions.
- Backend already has `think: false` by default for Qwen; any returned reasoning is kept in a collapsible notes section. Dashboard launch uses detached `Popen` with DEVNULL output and a five-second startup poll. Upload/delete endpoints and in-memory extraction cover PDF, Excel, CSV, Word, text, JSON, logs and ZIP. ZIP extraction skips binaries, unsafe paths, secrets and `node_modules`; context is capped for the 4K–8K model window. Requirements include pypdf, openpyxl, python-docx and xlrd for legacy XLS.
- Checkpoint files: `assistant/static/index.html`, `HANDOFF.md`, `shared-state/STATUS.json`. Assistant backend/parser/config files are included in the Phase 2A commit.
- Verification passed: Python syntax compilation for `assistant/server.py`, `assistant/tools.py`, and `assistant/file_parser.py`; embedded JavaScript syntax via Node; sample text extraction.
- Live verification limitation: this environment denied local socket binding on port 8765. The assistant server did not become reachable, and the FastAPI TestClient did not complete in this Python environment. Therefore the Start Dashboard UI-idle behavior and HTTP upload/delete round trip are **not confirmed** here.
- Exact next step: from the assistant folder, run `.venv/Scripts/python.exe server.py`, open `http://127.0.0.1:8765`, click **Start Dashboard** and confirm the composer returns to **Send**, then attach and remove a small `.txt` file. Confirm the dashboard at `http://localhost:3000`.

## Phase 2B — Local Voice Checkpoint (2026-11-30)
- Added optional CPU-only voice services in `assistant/voice.py`: faster-whisper `base` with `device="cpu"`, `compute_type="int8"`; Piper TTS via a local subprocess and configured `.onnx` model; and microphone/package health checks that do not load voice models during server startup.
- Added opt-in wake-word listener in `assistant/voice_listener.py` using openWakeWord ONNX, 16 kHz microphone frames, energy cutoff and silence timeout. Default wake word is `hey_jarvis`; custom model and Piper paths are configurable through `assistant/projects.json` or environment variables.
- Added `POST /voice/transcribe`, `POST /voice/speak`, `POST /voice/wake`, and `WS /ws/voice`. Voice-triggered `run_test_suite` and `append_note` tool calls return a confirmation request and wait for the UI confirmation before execution.
- UI has Mic recording/transcription, Wake Word on/off, Voice Reply mute/unmute, status indicators, transcript insertion, and wake transcript forwarding to chat.
- Modified files: `assistant/voice.py`, `assistant/voice_listener.py`, `assistant/server.py`, `assistant/static/index.html`, `assistant/requirements.txt`, `assistant/projects.json`, `HANDOFF.md`, `shared-state/STATUS.json`.
- Dependency audit: `pip check` reports no broken installed packages, and the current assistant venv has importable modules for every listed requirement, including `uvicorn[standard]`, `websockets`, `av`, faster-whisper, openWakeWord, sounddevice, numpy and Piper. A Piper voice model is not configured yet.
- Checks passed: Python syntax compilation for assistant server/tools/parser/voice/listener; assistant module import with optional voice packages missing; voice health shows missing mic/STT/Piper cleanly; registered voice route inspection; frontend JavaScript syntax check.
- Not confirmed: a live server HTTP startup and mic/audio round trip. This environment denies local socket access, so the app could not be reached on 127.0.0.1:8765. No physical microphone, wake model or Piper voice model is configured here.
- Setup on the local PC (PowerShell):
  1. `cd D:\Automation-Ecosystem\assistant`
  2. `D:\Automation-Ecosystem\assistant\.venv\Scripts\python.exe -m pip install -r requirements.txt`
  3. Optional custom wake model: `$env:ASSISTANT_WAKE_MODEL = 'D:\Automation-Ecosystem\assistant\models\hey_test_agent.onnx'`; set `$env:ASSISTANT_WAKE_WORD` to its displayed name. Default is `hey_jarvis`.
  4. Download a Piper `.onnx` voice and its matching `.onnx.json`, then set `$env:PIPER_MODEL = 'D:\path\to\voice.onnx'`.
  5. Run `D:\Automation-Ecosystem\assistant\.venv\Scripts\python.exe server.py`, then open `http://127.0.0.1:8765`.
- Check `/api/health` for voice and hardware availability; the UI WebSocket status is `/ws/voice`. Test Mic, Wake Word and Voice Reply independently. PTT fills the composer for review; wake-word transcripts are sent to chat. A voice request to run tests or append a note prompts for confirmation first.
- Exact next step: install the requirements on the local machine, set the Piper model path, launch the server and test Mic once; then turn on Wake Word and confirm both transcription and protected-tool confirmation on the actual microphone.
## Phase 2B Follow-up — WebSocket, Wake Fallback, and Launcher (2026-11-30)
- Requirements now use `uvicorn[standard]` and include explicit `websockets` and `av` entries. `/ws/voice` accepts status connections and handles disconnect/reset cases quietly.
- No literal `D:\path\to\custom-wake-word.onnx` configuration was present. The configured custom wake path defaults to empty and the wake phrase defaults to `hey_jarvis`. If a configured custom `.onnx` is missing, the listener selects `hey_jarvis`; when its packaged ONNX model is absent, it attempts to download the built-in model on first use.
- `/voice/transcribe` logs full exceptions with `LOGGER.exception` and returns a detail string including the exception. Browser MediaRecorder WebM is decoded through faster-whisper's `av` support. The UI parses error bodies defensively and displays `detail` instead of throwing on a failed/non-JSON response.
- Live verification passed: assistant HTTP health startup returned on branch `dev-p2`; a WebSocket client connected to `/ws/voice` and received the initial `voice_status` event, with no 404 or connection-reset output. Voice package import, Python compilation, JS syntax/error handling, launcher PowerShell parsing, and `pip check` passed. Missing custom wake path selected `hey_jarvis` in the fallback check.
- Created `assistant/start-assistant.ps1` and the Desktop shortcut `C:\Users\AMMAR ANSARI\OneDrive\Desktop\Automation-Ecosystem Assistant (Local).lnk`. The shortcut checks required imports, installs requirements if missing, starts the assistant, opens the browser, and keeps a PowerShell window available to stop the process.
- Not tested with a real spoken recording. Wake-word model download and Piper playback depend on local model files/network; no Piper `.onnx` voice is configured. Exact next step: double-click the Desktop shortcut, test Mic with a short phrase, then configure `PIPER_MODEL` to a downloaded voice `.onnx` and test Voice Reply.
## Phase 1 — What Exists

### Test suites (Playwright Test, TypeScript)
| Spec | Project / module | State |
|---|---|---|
| `tests/bdl-login.spec.ts` | BDL Fleet Management — sign in and access | Runs; passing in last recorded run |
| `tests/bdl-masters.spec.ts` | BDL Fleet Management — client and vendor records | Runs; passing in last recorded run |
| `tests/web-functional/smoke-check.spec.ts` | Automation Ecosystem — example.com heading | **Failing** in last recorded run (see baseline) |
| `tests/example.spec.ts` | Automation Ecosystem — sample smoke | Counted in the project's 3 tests per browser (2 passed, 1 failed overall; the failure is smoke-check) |
| `tests/android-functional/` | Android (WebdriverIO + Appium :4723) | Folder empty; project `android-usb` configured |
| `tests/e2e-cross-platform/` | Web + Android sync | Folder empty; project `e2e-sync` configured; `web-android-sync.spec.ts` not yet written |
| `tests/non-functional/*` | performance / lighthouse-a11y / android-vitals | Folders exist; no specs yet |

BDL credentials are read from `projects/bdl-fleet-management/project-info.csv` (gitignored); `BDL_EMAIL` / `BDL_PASSWORD` env vars override.

### Dashboard (local Test Analytics Dashboard)
- Files: `dashboard/index.html`, `app.js`, `styles.css`, `data/catalog.json`, `data/history.json`; adapter `scripts/update-dashboard.js`.
- Features: dark mode + atom logo, greeting/date-time, project picker, functional/non-functional/both filter, module + iteration filters, case search, pass/fail/needs-review summaries, run and retest timelines, raised concerns, per-module evidence.
- Run: `npm run test:report` (ingest `reports/latest-run.json`) then `npm run dashboard` -> http://localhost:3000.
- Ingest has been run at least once (`lastRun` in `shared-state/STATUS.json`, updatedAt 2026-11-29T13:57:30Z).
- **Still unconfirmed:** visual/interaction review of the dashboard in a browser.
- `dashboard/data/history.json` still contains seed sample runs; reset to `[]` once real history is wanted.

### Active baseline (last recorded run, 2026-11-29, chromium / firefox / webkit)
- BDL Fleet Management: 8 tests per browser -> 5 passed, 0 failed, 3 skipped (all three browsers).
- Automation Ecosystem: 3 tests per browser -> 2 passed, 1 failed.
  - chromium + firefox: `smoke-check.spec.ts` — `getByRole('heading', { name: 'Example Domain' })` not found within 5000 ms (live MCP DOM also showed no h1).
  - webkit: `smoke-check.spec.ts` — `page.goto` SSL peer certificate error on https://example.com (environment/cert issue, not an assertion).
- Totals: 33 tests -> 21 passed, 3 failed, 9 skipped. The 3 failures are all the same smoke-check spec.
- Source of truth: `shared-state/STATUS.json` -> `lastRun`, and `reports/latest-run.json`.

### Infrastructure notes
- Mobile MCP: 0 local Android devices connected at last check. Appium must be running on :4723 for Android specs.
- Free-tier rule: AI writes/edits specs through MCP; the user runs `npx playwright test` in PowerShell and pastes logs back on failure.
- `test:run` uses a single `&` (cmd.exe semantics) so the dashboard parser runs even when tests fail; may differ in Git Bash.
- Dashboard platform is derived from project name (android/adb/mobile = Android-USB, e2e/sync = E2E-Sync, else Web). `npx serve` downloads on first use.

## Config / Structure Changes Already Made (per AGENTS.md rule)
- `playwright.config.ts`: reporters = list + html + json (`reports/latest-run.json`); added projects `android-usb`, `e2e-sync`; `testIgnore` for android-functional / e2e-cross-platform on chromium/firefox/webkit.
- `package.json`: scripts `test:run`, `test:report`, `dashboard`. (There are NO `test:web` / `test:android` / `test:e2e` npm scripts; those names are only suite keys for the Phase 2A assistant.)
- `.gitignore`: credential CSVs and `har/` contents ignored; `ollama/models/` ignored.
- `projects/**` registry + `scripts/project-info.js`; BDL `.har` and `test-data-log.csv` moved under `projects/bdl-fleet-management/`.
- `CHANGELOG.md`, `MILESTONE-DASHBOARD-UPDATE.md` document the dashboard work.

## Next Steps
- [x] Phase 2A assistant workspace committed on `dev-p2`.
- [x] Phase 2B voice endpoints, UI, CPU-only inference configuration, websocket fixes, wake fallback, transcription error detail, and Desktop launcher committed on `dev-p2`.
- [ ] Test real microphone transcription and configure a Piper voice model for playback.
- [ ] Resolve the existing example.com smoke-check baseline and preview the analytics dashboard.
- [ ] Verify an Android device via Mobile MCP / `adb devices` when available.
## Blockers
- Claude (filesystem MCP) cannot run git, PowerShell, Appium, or tests; those must be run by the user.
- Phase 2A dashboard visual review and upload/remove HTTP round trip remain unconfirmed.

## Phase 2B Chat and Transcription Fixes (2026-11-30)
- On `dev-p2`, chat now logs full backend/Ollama tracebacks. Qwen3 content is buffered and any reasoning preceding `</think>` is suppressed, since this Ollama/Qwen build emitted reasoning in `message.content` despite `think=false`. The browser still renders streamed tokens and visible request errors; Voice Reply remains a client-side fire-and-forget request after chat completion, so it cannot delay `/api/chat`.
- faster-whisper base is initialized on CPU/int8 in a background worker after startup. Model initialization and transcription failures log tracebacks. Browser microphone recordings are converted to mono 16 kHz PCM WAV; the backend decodes WAV with Python's standard library to avoid the installed PyAV `metadata_errors` incompatibility.
- Verification: assistant started on `dev-p2` and `/api/health` reported Ollama online and STT ready; Playwright typed chat returned `ORANGE42` without displaying the Qwen reasoning; a generated 1-second 16 kHz mono WAV returned HTTP 200 with CPU/int8 metadata and empty text as expected for silence. Python compilation, frontend JavaScript syntax, and `git diff --check` passed. No physical speech recording was used.
- Files changed: `assistant/server.py`, `assistant/voice.py`, `assistant/static/index.html`, `HANDOFF.md`, `shared-state/STATUS.json`.
- Checkpoint: committed on `dev-p2` (`Fix assistant chat and voice transcription`); unrelated pending working-tree edits remain untouched.

## `/api/chat` Context and Streaming Checkpoint (2026-11-30)
- Set the default Ollama context to 8192. Normal prompts no longer include tool schemas unless the latest user request explicitly asks for an assistant action. Attached files get a larger context share and remain injected in the prompt under filename-labeled sections. Missing in-memory file IDs now return a clear chat error.
- Added PowerShell request summaries (model, num_ctx, outbound message count, submitted file ID count, and tool schema count), console logging for Ollama/backend failures, and visible NDJSON error events for non-200 and empty responses. `/ws/voice` now suppresses identical consecutive status frames.
- Verification via Python HTTP requests to `127.0.0.1:8765`: ordinary prompt streamed `CHAT_OK`; uploaded PDF `chat-context.pdf` was extracted (49 chars) and the attached-file question streamed `ORCHID-7391`; a deliberately missing Ollama model returned a UI error event with HTTP 200 stream and logged its 404 traceback; WebSocket sent its initial `voice_status` but no repeat during a stable 1.4-second interval. `py_compile` and `git diff --check` passed.
- Files changed in this checkpoint: `assistant/server.py`, `HANDOFF.md`, `shared-state/STATUS.json`; `assistant/file_parser.py` reviewed and its existing filename-labeled context builder is used unchanged.
- Checkpoint committed on `dev-p2`; unrelated pending working-tree edits are preserved.

## Architecture Grounding Tool (2026-11-30)
- Added the read-only `read_handoff_and_status()` tool in `assistant/tools.py`. It reads the latest HANDOFF sections, a concise current STATUS summary, and the five newest commits. Its response is capped near 1,200 tokens and passes intact through the normal tool-result cap.
- Expanded `assistant/server.py` system guidance with the four architecture layers and the `mobile_mcp` idle guardrail. Prompts about recent development, completed work, project status, or architecture invoke the grounding tool before Ollama and add its authoritative result to the model context.
- Port diagnosis: WinError 10048 came from an existing Python assistant process (PID 20504) already listening on `127.0.0.1:8765`. It was stopped before starting the updated server for verification.
- Verification: `py_compile` and `git diff --check` passed; direct tool result was 4,585 chars (about 1,146 tokens), with HANDOFF, STATUS, and git log present. The exact requested chat prompt emitted `tool` and `tool_result` events for `read_handoff_and_status`, included the current HEAD commit, and returned a final token. Cold model response took 263 seconds.
- Files changed: `assistant/tools.py`, `assistant/server.py`, `HANDOFF.md`, `shared-state/STATUS.json`.
- Checkpoint: this entry is included with the scoped source and status updates on `dev-p2`; unrelated working-tree changes remain untouched, and port 8765 is free for the user's launcher.

## Local Chat, GPU, and One-Click Launcher Checkpoint (2026-11-30)
- Reviewed `AGENTS.md`, this handoff, shared status, the last ten commits, and `assistant/server.py`, `tools.py`, `file_parser.py`, `voice.py`, `static/index.html`, and `projects.json`. The chat path uses only local Ollama at `http://localhost:11434`; no OpenAI/Google/Gemini/GenAI key references or cloud model clients were found in the inspected files. Existing NDJSON token events, PDF `file_ids` injection, error events, and handoff grounding remain in place.
- Changed the default assistant context from 8192 to 4096; `/api/health` reports `think=false` and `num_ctx=4096`. Whisper uses CPU/int8, ONNX Runtime exposes CPU execution providers only, and the wake listener was off after launcher startup. During a prior active-listener sample it used about 13% of one core (about 1.1% across 12 cores), so it was not pegging CPU.
- GPU check while prompting: Ollama 0.40.19 and `nvidia-smi` identified the GTX 1650 Ti with 4096 MiB. At 4096 context, `ollama ps` showed `qwen3:4b` at 34% CPU / 66% GPU (API sample: 3.53 GB model allocation, 2.34 GB VRAM). GPU works without extra permissions, but this machine still spills part of the model to CPU/RAM; 100% GPU placement was not achieved.
- Added `assistant/launch-assistant.bat` and Desktop shortcut `Automation-Ecosystem Assistant.lnk`. The batch checks/reuses a healthy assistant, starts local Ollama if needed, starts the venv server minimized, waits for health, and opens the browser. Fixed the wait loop for Windows redirected-console launches. Fresh-stop/relaunch passed cleanly and returned `dev-p2`, Ollama online, `num_ctx=4096`.
- Verification through the local HTTP API: typed prompt returned `LOCALCHATOK` (20.2 s), generated PDF upload extracted 49 chars and answered `ORCHID-7391` (25.3 s), and the requested HANDOFF/STATUS prompt invoked `read_handoff_and_status`, returned all sources including current HEAD, and answered (136.7 s). Chat requests were sampled while running; GPU placement remained 66% GPU.
- Files changed: `assistant/server.py`, `assistant/launch-assistant.bat`, `HANDOFF.md`, `shared-state/STATUS.json`; Desktop shortcut created outside the repository.
- Checkpoint: implementation and verification are recorded for the scoped `dev-p2` commit; unrelated existing working-tree edits remain untouched.

## Cumulative Milestone Note (2026-11-30)
- Created `MILESTONE-UPDATE-ECOSYSTEM-THROUGH-2026-11-30.md` as a copy-ready cumulative summary of the test foundation, dashboard, local assistant, document/voice features, grounding, launcher, verification, constraints, and notable commits.
- Exact next step: review the milestone wording and upload/copy it to the milestone documentation system.

## Phase 3 Dashboard Refresh (2026-12-01)
- Updated the Phase 3 dashboard UI with a four-screen workflow, launch slider, branch/Appium/ADB/lock status pills, filtered run views, grouped monitor issues, and refreshed Results actions. Added read-only `GET /api/system/status` in `dashboard/phase3/server/system-status.js`; it reports the Git branch, Appium port, ADB devices, runner/workbook lock, and a compact HANDOFF digest. It does not write `HANDOFF.md` or `shared-state/STATUS.json`.
- Replaced root `package.json` and regenerated `package-lock.json`: WebdriverIO is 10.2.0, ExcelJS is 4.4.0, and the ExcelJS UUID override resolves to uuid 11.1.1. The manifest allow-lists EdgeDriver 8.0.0 and GeckoDriver 8.0.0; `npm install-scripts ls` reported no unreviewed install scripts.
- Checks passed: dashboard JavaScript syntax checks; `npm ls exceljs webdriverio uuid --all`; `npx playwright test --list` (33 tests); `npm run dashboard:smoke` (two structured sample cases, workbook/report/export and empty-credential handling); and live `/api/config` plus `/api/system/status` probes. The status endpoint returned branch `p3`, Appium stopped, ADB unavailable in this environment, and free runner/workbook locks. The temporary dashboard server was stopped after probing.
- `npm audit` reports four moderate `minimatch` findings through WebdriverIO's `archiver` dependency chain. npm only offers a breaking WebdriverIO downgrade through `npm audit fix --force`; no force fix was run. Install also warned that local Node v24.20.0 is below WebdriverIO 10.2.0's declared v24.22.1 minimum; Playwright discovery and the Phase 3 smoke test still passed.
- Browser rendering and the five interactive checks have **not** been confirmed yet. Exact next step: run `npm run dashboard`, open `http://127.0.0.1:3000`, and report the five requested UI checks (status pills, launch slider/recent scenario, Runner estimate/pie scopes, live monitor filters/Stop, Results filters/exports/report). Then update this checkpoint with the result if changes are needed.

## Phase 3 Latest Run Review (2026-12-01)
- The newest saved dashboard run (`run-20261201-010041-c745`) was **failed**: three browser executions failed for the existing `example.com` smoke check (Chromium/Firefox could not find the expected heading; WebKit hit an SSL certificate error). It ran about 26 seconds against a 22-second estimate. A blank local credential sheet also produced a non-blocking warning.
- The run exposed a Playwright reporter bug: `TestCase.titlePath` is callable, but the reporter treated it as an array, producing `TypeError` and omitting structured case records. Fixed `dashboard/phase3/src/playwright-reporter.js` to support the callable API; syntax and a structured-record check passed, as did `npm run dashboard:smoke`. The failed historical run predates this fix; the real browser suite has not been rerun.
- Exact next step: after the user completes the five dashboard browser checks, rerun the web-functional suite when the external `example.com` route is healthy and confirm the Results screen contains structured case details.



