# Command Center — UX Preview

The current interface already treats the dashboard as an operational surface: it can launch and stop work, configure a project/suite/environment, stream progress, and inspect/export results. The suggested improvements below make that control role more explicit while preserving the existing local-first workflow.

## Current screen map

| Screen | Current purpose | Existing controls |
| --- | --- | --- |
| Overview | Recent quality state and quick entry | Project filter, start automation slider, outcome cards, run history, concerns and recent cases |
| Runner | Choose what to execute | Environment, project, suite, tool, case filters, ETA and Run |
| Live Monitor | Operate an active run | State, stop, progress, elapsed/remaining time, issues and logs |
| Results Sheet | Review saved runs | Filters, run details, evidence and CSV/XLSX reporting |

**Future navigation proposal:** place **AI Assistant** after Live Monitor and immediately before Results. This tab is planned; it is not currently implemented.

## Highest-value UI improvements

### 1. Make the Run action a reviewable launch sequence

Before execution, show a compact confirmation panel with **environment**, **project**, **suite**, **selected cases**, **estimated duration**, **whether it writes staging data**, and **credential readiness**. Add a direct link to the suite description. Use a stronger warning style for production or data-creating suites, with a clearly labeled final **Start run** action. Keep the current single-run lock visible and explain why a launch is disabled.

### 2. Add command-center quick actions

Add a “Quick launch” row for the most common safe actions (for example Pulse quick check and Local Sandbox), plus **Repeat last run** and **Open latest report**. Populate the launch with the last-used project/environment only after showing it clearly. The existing Overview slider can remain an expressive entry point, but avoid making a slider the only path to start a run; a standard button is easier to discover and operate with keyboard/accessibility tools.

### 3. Improve live operations

- Add a visible connection state with **Reconnecting / Live / Stale** and last-update time; SSE disconnects should not look like a frozen run.
- Show current test/case name, current step, and latest log event alongside progress when the reporter provides them.
- Make elapsed time and ETA confidence visible, and distinguish “estimated” from measured time.
- Keep **Stop run** persistent during scrolling; use a confirmation step that describes graceful stop behavior and what happens to partial results.
- Provide pause/resume only if the underlying runner can safely implement it; otherwise omit the control.
- Let operators filter console output by All / Errors / Warnings and copy/download logs with secrets already masked.

### 4. Make status actionable

Turn top status pills (branch, Appium, ADB, runner/credentials and connection) into focusable details panels with the last check time and a next action such as “Start Appium” or “Connect a device” only where that operation is safe and implemented. Separate **not installed**, **not running**, **unavailable**, and **not configured** states; they mean different things operationally.

### 5. Improve Results-to-action loop

- Put **Retry failed cases** and **Run same suite** beside the final outcome, with the selected environment and project carried forward visibly.
- Add a run comparison view: baseline vs latest, pass/fail/skip changes, duration delta, and newly introduced issues.
- Group failures by likely cause (assertion, setup/auth, network, timeout) and link each to its log/evidence. Keep automated classification clearly labeled as a hint.
- Show report-generation state and a stable **Download report** action on each run.
- Distinguish test count from dashboard case count; record both when they differ.

### 6. Make environment and data impact understandable

Use plain labels such as **Development + Test (shared)** and **Production (isolated)**, with a small “where results and credentials are stored” disclosure. Mark suites that create orders or other staging data with an impact badge and show the reason in the launch review. Keep any destructive or production action behind an explicit scoped confirmation.

### 7. Phone and accessibility polish

On phone, simplify to a bottom or compact primary nav, make Start/Stop touch targets larger, collapse long logs by default, and keep the run state and primary action sticky. Check contrast, visible focus, screen-reader names, keyboard operation, reduced-motion behavior, and useful empty/loading/error states. The current project selector should remain consistent across screens.

### 8. Add a run-aware AI Assistant tab

The assistant should open with the selected run/case context, offer **Triage this failure** and follow-up questions, and show the model/provider used. Present an answer as a short summary, likely category (test script / application / environment / data / dependency / unknown), confidence, evidence links, expected vs observed behavior, and next diagnostic steps. Mark inferences clearly and let the user rate or correct the triage so recurring patterns can improve.

Default to a local Ollama model for run evidence. Add an optional GenAI route only for questions needing current external information; show the user the exact redacted context that would leave the machine and require an explicit send action. Cache stable schemas/playbooks separately from triage results. Reuse result-cache entries only when a versioned normalized error fingerprint matches, and show when a response came from cache. Keep the first release read-only: suggestions and explanations only, with no automatic code edits or test reruns.

## Suggested build order

1. Launch review + data-impact labels + plain Start button.
2. Live connection freshness and richer current-step visibility.
3. Results retry/report actions and run comparison.
4. Run-aware AI Assistant tab with local-only read-only triage.
5. Actionable dependency status panels.
6. Phone-specific layout and accessibility review.

## Preview wireframe

```text
┌ Command Center ─ Project: Pulse Admin ─ Environment: Dev/Test ─ Runner: Idle ┐
│ Overview   Runner   Live Monitor   Results                                  │
├─────────────────────────────────────────────────────────────────────────────┤
│ Quick launch: [Pulse quick check] [Local sandbox] [Repeat last run]         │
│                                                                             │
│ RUN REVIEW                                                                   │
│ Project: Pulse Admin     Suite: Full regression (43 cases)                  │
│ Environment: Dev/Test    Estimated: ~25 min                                 │
│ Impact: Creates staging data     Credentials: Ready                         │
│                                             [Back] [Start run]              │
├─────────────────────────────────────────────────────────────────────────────┤
│ Recent run: 43 cases · 39 passed · 2 failed · 2 skipped · 18m 42s           │
│ [Retry failed] [Compare with previous] [Download Excel] [View evidence]     │
└─────────────────────────────────────────────────────────────────────────────┘
```

This is a proposal, not an implemented screen. The repository's current visual design is dark navy/blue/purple with an atom mark; these additions can use that existing palette and component language.
