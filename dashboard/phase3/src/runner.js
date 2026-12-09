'use strict';
/**
 * RunManager: executes one selection at a time.
 *  - loads the active credential and passes it as env vars
 *  - spawns each CLI step (Windows-safe: shell + taskkill for stop)
 *  - streams log lines, parses progress/summary, detects issues
 *  - merges structured results written via src/test-recorder.js
 *  - saves the run JSON and writes the Excel report
 *  - commits a credential rotation only when the test confirmed it
 *
 * Events: 'status' | 'log' | 'issue' | 'finished'  (payloads are plain objects)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const EventEmitter = require('events');
const { spawn } = require('child_process');

const { ensureDir } = require('./lib/fs-safe');
const { validateSelection, buildCommands, isFullSuite } = require('./config');
const hist = require('./eta-and-history');
const creds = require('./credential-sync');
const { generateProjectReport } = require('./excel-reporter');
const { assertProductionReady, buildRunnerEnvironment } = require('./environment');
const runLock = require('./run-lock');

const LIVE_LOG_CAP = 20000;
const MAX_ISSUES = 500;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

class RunManager extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.current = null;
  }

  setConfig(config) {
    if (this.isRunning()) throw new Error('Cannot reload config during a run.');
    this.config = config;
  }

  isRunning() {
    return Boolean(this.current && this.current.status === 'running');
  }

  isBusy() {
    return this.isRunning() || runLock.inspect(this.config).busy;
  }

  // ------------------------------------------------------------ start / stop

  /** Validate, prepare and kick off a run. Resolves immediately with the first snapshot. */
  async start(selection = {}) {
    if (this.isBusy()) throw new Error('A run is already in progress on this dashboard or another dashboard instance.');
    const cfg = this.config;
    assertProductionReady(cfg);
    const sel = {
      projectId: selection.projectId,
      suiteId: selection.suiteId,
      tool: selection.tool,
      caseIds: Array.isArray(selection.caseIds) ? selection.caseIds.filter(Boolean) : [],
    };
    const v = validateSelection(cfg, sel);
    if (!v.ok) throw new Error(v.error);
    const steps = buildCommands(cfg, sel);
    const eta = hist.estimateEta(hist.loadHistory(cfg.paths.historyDir), sel, cfg);
    const runId = hist.newRunId();

    const heldLock = runLock.acquire(cfg, runId);

    try { ensureDir(cfg.paths.logsDir); } catch (err) { runLock.release(heldLock); throw err; }
    const totalEta = eta.parts.reduce((a, p) => a + (p.etaSec || 0), 0) || steps.length;
    const state = {
      runId,
      selection: sel,
      project: v.project,
      suite: v.suite,
      cases: v.cases,
      fullSuite: isFullSuite(v.suite, sel.caseIds),
      status: 'running',
      environment: { ...cfg.environment },
      startedAt: new Date(),
      finishedAt: null,
      eta,
      steps: steps.map((s, i) => ({
        ...s,
        etaSec: (eta.parts[i] && eta.parts[i].etaSec) || totalEta / steps.length,
        weight: ((eta.parts[i] && eta.parts[i].etaSec) || totalEta / steps.length) / totalEta,
        progress: 0,
        parsedProgress: false,
        exitCode: null,
        durationSec: null,
        startedAt: null,
      })),
      stepIndex: -1,
      logs: [],
      issues: [],
      issueKeys: new Set(),
      outputCounts: {},
      secrets: [],
      child: null,
      stopRequested: false,
      resultFile: path.join(os.tmpdir(), `${runId}.ndjson`),
      logStream: fs.createWriteStream(path.join(cfg.paths.logsDir, `${runId}.log`), { flags: 'a' }),
      credential: null,
      rotation: null,
      run: null,
      runLock: heldLock,
    };
    this.current = state;
    this._log(state, 'system', 'environment', `environment=${cfg.environment.name}; dataScope=${cfg.environment.dataScope}`);
    this.emit('status', this.snapshot());

    this._execute(state).catch(async (err) => {
      this._issue(state, 'error', `Runner error: ${err.message}`, 'Runner', 'runner');
      await this._finish(state, 'error').catch(() => {});
    });
    return this.snapshot();
  }

  /** Request stop; kills the current process tree. */
  stop() {
    const s = this.current;
    if (!s || s.status !== 'running') return false;
    s.stopRequested = true;
    this._log(s, 'system', 'runner', 'Stop requested. Ending the current process…');
    if (s.child) killTree(s.child);
    return true;
  }

  // ------------------------------------------------------------ execution

  async _execute(state) {
    const cfg = this.config;
    const { project, suite } = state;
    const role = suite.credentialRole || 'default';
    const credOpts = {
      workbookPath: cfg.paths.credentialWorkbook,
      pendingFile: cfg.paths.pendingCredentials,
      backupDir: cfg.paths.credentialBackups,
      sheet: project.credentialSheet,
      ...creds.sourceOptions(project, cfg._configPath), // project-info.csv when credentialSource is "project-info"
    };

    if (cfg.environment.name === 'prod') await creds.assertWorkbookEnvironment(cfg.paths.credentialWorkbook, 'prod');

    // Write any rotations that were blocked by a locked workbook last time.
    if (fs.existsSync(cfg.paths.pendingCredentials) && fs.existsSync(cfg.paths.credentialWorkbook)) {
      const flushed = await creds.flushPending(credOpts).catch(() => []);
      for (const f of flushed) if (f.written) this._log(state, 'system', 'credentials', `Wrote pending rotation ${f.key} to the workbook.`);
    }

    // Credential lookup is best-effort: a run without credentials still runs.
    let cred = null;
    try {
      cred = await creds.getActiveCredential(project.id, { ...credOpts, role });
      state.secrets.push(cred.password);
      state.baseUrl = cred.baseUrl;
      const shownUser = cred.displayUser || cred.username;
      state.credential = { role, username: shownUser, source: cred.source, rotation: null };
      this._log(state, 'system', 'credentials', `Using ${cred.source} credential for ${shownUser || '(no username)'} (role: ${role}).`);
    } catch (err) {
      state.credential = { role, username: '', source: 'none', rotation: null };
      this._issue(state, 'warning', `No credential loaded: ${err.message}`, 'Credentials', 'credentials');
    }

    const env = {
      ...buildRunnerEnvironment(process.env, cfg.environment, creds.credentialEnv(cred)),
      RUN_ID: state.runId,
      RUN_RESULT_FILE: state.resultFile,
      RUN_REPORTS_DIR: cfg.paths.reportsDir,
      TEST_PROJECT_ID: project.id,
      TEST_SUITE_ID: suite.id,
      TEST_CASE_IDS: state.fullSuite ? '' : state.cases.map((c) => c.id).join(','),
      TEST_CREDENTIAL_ROLE: role,
      ECOSYSTEM_CONFIG: cfg._configPath,
      FORCE_COLOR: '0',
    };

    // Rotation: generate the candidate up front and park it as "unconfirmed" before the test runs.
    if (suite.rotatesCredential) {
      if (cred && cred.rotationSupported === false) {
        // project-info.csv is read-only: never change a password that could not be written back.
        state.rotation = { attempted: false, confirmed: false, workbookUpdated: false, role, note: `Skipped: ${cred.source} credentials cannot be rotated.` };
        this._issue(state, 'warning', state.rotation.note, 'Credentials', 'credentials');
      } else if (cred) {
        const candidate = creds.generateCandidatePassword();
        creds.storeUnconfirmedCandidate(cfg.paths.pendingCredentials, project.id, role, candidate, state.runId);
        state.secrets.push(candidate);
        env.TEST_NEW_PASSWORD = candidate;
        state.rotation = { attempted: true, confirmed: false, workbookUpdated: false, role, note: '' };
        this._log(state, 'system', 'credentials', 'Generated a new candidate password (TEST_NEW_PASSWORD).');
      } else {
        state.rotation = { attempted: false, confirmed: false, workbookUpdated: false, role, note: 'Skipped: no current credential.' };
      }
    }

    for (let i = 0; i < state.steps.length; i++) {
      if (state.stopRequested) break;
      state.stepIndex = i;
      const step = state.steps[i];
      if (step.warning) this._issue(state, 'warning', step.warning, 'Config', 'runner');
      this.emit('status', this.snapshot());
      await this._runStep(state, step, { ...env, TEST_TOOL: step.tool });
    }
    await this._finish(state);
  }

  _runStep(state, step, env) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (code) => {
        if (done) return;
        done = true;
        step.exitCode = code;
        step.durationSec = Math.round((Date.now() - step.startedAt) / 100) / 10;
        step.progress = 1;
        state.child = null;
        this._log(state, 'system', 'runner', `${step.tool} finished with exit code ${code}.`);
        resolve(code);
      };

      step.startedAt = Date.now();
      this._log(state, 'system', 'runner', `> ${step.command}`);
      let child;
      try {
        child = spawn(step.command, {
          cwd: this.config.paths.workspaceRoot,
          env,
          shell: true,
          windowsHide: true,
          detached: process.platform !== 'win32', // own process group so stop() can kill children
        });
      } catch (err) {
        this._issue(state, 'error', `Could not start "${step.command}": ${err.message}`, 'Launch', step.tool);
        return finish(-1);
      }
      state.child = child;
      readline.createInterface({ input: child.stdout }).on('line', (l) => this._handleLine(state, step, l, 'info'));
      readline.createInterface({ input: child.stderr }).on('line', (l) => this._handleLine(state, step, l, 'stderr'));
      child.on('error', (err) => {
        this._issue(state, 'error', `Process error: ${err.message}`, 'Launch', step.tool);
        finish(-1);
      });
      child.on('close', (code, signal) => finish(code === null ? (signal ? -1 : null) : code));
    });
  }

  _handleLine(state, step, rawLine, level) {
    let line = String(rawLine).replace(ANSI, '').replace(/\r/g, '');
    if (!line.trim()) return;
    for (const s of state.secrets) if (s) line = line.split(s).join('••••'); // never log passwords
    this._log(state, level, step.tool, line);

    const tool = this.config.tools[step.tool] || {};
    if (tool._progressRe) {
      const m = line.match(tool._progressRe);
      if (m && Number(m[2]) > 0) {
        step.progress = Math.min(Number(m[1]) / Number(m[2]), 1);
        step.parsedProgress = true;
      }
    }
    for (const [key, re] of Object.entries(tool._summaryRes || {})) {
      const m = re && line.match(re);
      if (m) {
        const n = Number(m.slice(1).find((g) => g !== undefined));
        if (Number.isFinite(n)) {
          state.outputCounts[step.tool] = state.outputCounts[step.tool] || {};
          state.outputCounts[step.tool][key] = n;
        }
      }
    }
    for (const ip of this.config.issuePatterns) {
      if (ip.re.test(line)) {
        this._issue(state, ip.severity || 'warning', line, ip.label, step.tool);
        break; // one issue per line
      }
    }
  }

  // ------------------------------------------------------------ logging

  _log(state, level, source, message) {
    const entry = { ts: new Date().toISOString(), level, source, message };
    state.logs.push(entry);
    if (state.logs.length > LIVE_LOG_CAP) state.logs.splice(0, state.logs.length - LIVE_LOG_CAP);
    try { state.logStream.write(`${entry.ts} [${level}] [${source}] ${message}\n`); } catch { /* ignore */ }
    this.emit('log', { runId: state.runId, ...entry });
  }

  _issue(state, severity, message, label, source) {
    const key = `${label}|${message}`;
    if (state.issueKeys.has(key) || state.issues.length >= MAX_ISSUES) return;
    state.issueKeys.add(key);
    const issue = { ts: new Date().toISOString(), severity, label, message, source };
    state.issues.push(issue);
    this.emit('issue', { runId: state.runId, ...issue });
  }

  // ------------------------------------------------------------ progress

  _progress(state) {
    if (state.status !== 'running') return state.status === 'passed' || state.status === 'failed' ? 1 : null;
    let p = 0;
    state.steps.forEach((s, i) => {
      if (i < state.stepIndex || s.exitCode !== null) p += s.weight;
      else if (i === state.stepIndex && s.startedAt) {
        const elapsed = (Date.now() - s.startedAt) / 1000;
        const sp = s.parsedProgress ? s.progress : Math.min(elapsed / Math.max(s.etaSec, 1), 0.95);
        p += s.weight * sp;
      }
    });
    return Math.min(p, 0.99);
  }

  /** Failed cases plus same-origin screenshot URLs for the Command Center. */
  _failureEvidence(state) {
    let cases = [];
    if (state.run && Array.isArray(state.run.cases)) cases = state.run.cases;
    else cases = [...this._readStructuredResults(state).cases.values()];
    return cases.filter((c) => c && c.status === 'failed').map((c) => ({
      caseId: c.caseId,
      name: c.name || c.caseId,
      message: (c.error && c.error.message) || 'Test case failed',
      images: (Array.isArray(c.attachments) ? c.attachments : [])
        .map((a) => (a && typeof a.url === 'string' && a.url.startsWith('/reports/') ? a.url : ''))
        .filter(Boolean),
    }));
  }

  /** Plain-object view for the UI. */
  snapshot({ logTail = 200 } = {}) {
    const s = this.current;
    if (!s) return { status: 'idle' };
    const end = s.finishedAt || new Date();
    const elapsedSec = Math.round((end - s.startedAt) / 1000);
    const progress = this._progress(s);
    return {
      runId: s.runId,
      status: s.status,
      projectId: s.project.id,
      environment: { name: s.environment.name, dataScope: s.environment.dataScope },
      selection: s.selection,
      projectName: s.project.name,
      suiteName: s.suite.name,
      toolLabel: (this.config.tools[s.selection.tool] || {}).label || s.selection.tool,
      caseCount: s.cases.length,
      startedAt: s.startedAt.toISOString(),
      finishedAt: s.finishedAt ? s.finishedAt.toISOString() : null,
      elapsedSec,
      etaSec: s.eta.etaSec,
      etaBasis: s.eta.basis,
      remainingSec: s.status === 'running' ? hist.remainingTime({ etaSec: s.eta.etaSec, elapsedSec, progress: progress || 0 }) : 0,
      progress,
      stepIndex: s.stepIndex,
      steps: s.steps.map((x) => ({ tool: x.tool, command: x.command, exitCode: x.exitCode, weight: x.weight, durationSec: x.durationSec })),
      issues: s.issues,
      logs: s.logs.slice(-logTail),
      summary: s.run ? s.run.summary : null,
      reportPath: s.run ? s.run.reportPath : null,
      credential: s.credential,
      evidence: this._failureEvidence(s),
    };
  }

  // ------------------------------------------------------------ finish

  _readStructuredResults(state) {
    const out = { cases: new Map(), issues: [], rotationConfirmed: false };
    let raw = '';
    try { raw = fs.existsSync(state.resultFile) ? fs.readFileSync(state.resultFile, 'utf8') : ''; } catch { /* ignore */ }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type === 'rotation-confirmed') out.rotationConfirmed = true;
      else if (rec.type === 'issue') out.issues.push(rec);
      else if (rec.caseId) {
        const { type, ts, ...c } = rec;
        out.cases.set(`${c.caseId}::${c.tool || ''}`, c); // last record for a case wins (retries)
      }
    }
    return out;
  }

  _summarize(state, structured) {
    const cases = [...structured.cases.values()];
    if (cases.length) {
      const s = { total: cases.length, passed: 0, failed: 0, skipped: 0, source: 'structured' };
      for (const c of cases) if (s[c.status] !== undefined) s[c.status] += 1;
      return { summary: s, cases };
    }
    const tools = Object.keys(state.outputCounts);
    if (tools.length) {
      const s = { total: 0, passed: 0, failed: 0, skipped: 0, source: 'output-parse' };
      for (const t of tools) for (const k of ['passed', 'failed', 'skipped']) s[k] += state.outputCounts[t][k] || 0;
      s.total = s.passed + s.failed + s.skipped;
      return { summary: s, cases: [] };
    }
    // Last resort: exit codes. Every selected case counts as passed/failed per step.
    const s = { total: 0, passed: 0, failed: 0, skipped: 0, source: 'exit-code' };
    for (const step of state.steps) {
      if (step.exitCode === null) continue;
      s.total += state.cases.length;
      if (step.exitCode === 0) s.passed += state.cases.length; else s.failed += state.cases.length;
    }
    return { summary: s, cases: [] };
  }

  async _finish(state, forcedStatus) {
    if (state.status !== 'running') return;
    const cfg = this.config;
    const structured = this._readStructuredResults(state);
    for (const i of structured.issues) this._issue(state, i.severity || 'warning', i.message, i.label || 'Reported by test', i.tool || 'test');
    const { summary, cases } = this._summarize(state, structured);

    // Attach config names and estimates to case records.
    const byId = new Map((state.suite.cases || []).map((c) => [c.id, c]));
    for (const c of cases) {
      const def = byId.get(c.caseId);
      if (def) {
        c.name = c.name || def.name;
        if (def.negative && !c.negative) c.negative = { expectedError: def.expectedError || '', matched: false, observedMessages: [] };
      }
    }

    const anyNonZero = state.steps.some((s) => s.exitCode !== null && s.exitCode !== 0);
    let status = forcedStatus;
    if (!status) {
      if (state.stopRequested) status = 'stopped';
      else if (summary.failed > 0 || anyNonZero) status = 'failed';
      else if (summary.total > 0 && summary.skipped === summary.total) status = 'skipped';
      else status = 'passed';
    }

    // Credential rotation: commit only when the test confirmed the new password works.
    if (state.rotation && state.rotation.attempted) {
      const role = state.rotation.role;
      if (structured.rotationConfirmed) {
        state.rotation.confirmed = true;
        try {
          const res = await creds.commitCandidate(state.project.id, role, {
            workbookPath: cfg.paths.credentialWorkbook,
            pendingFile: cfg.paths.pendingCredentials,
            backupDir: cfg.paths.credentialBackups,
            sheet: state.project.credentialSheet,
            changedBy: `${state.runId}@${os.hostname()}`,
          });
          state.rotation.workbookUpdated = res.workbookUpdated;
          state.rotation.note = res.message;
          this._log(state, 'system', 'credentials', res.message);
          if (!res.workbookUpdated) this._issue(state, 'warning', res.message, 'Credentials', 'credentials');
        } catch (err) {
          state.rotation.note = err.message;
          this._issue(state, 'error', `Rotation confirmed but not recorded: ${err.message}`, 'Credentials', 'credentials');
        }
      } else {
        state.rotation.note = 'Not confirmed by the test. The candidate stays under "unconfirmed" in pending-rotations.json in case the app already accepted it.';
        this._issue(state, 'warning', state.rotation.note, 'Credentials', 'credentials');
      }
      if (state.credential) state.credential.rotation = state.rotation;
    }

    state.finishedAt = new Date();
    const actualSec = Math.round((state.finishedAt - state.startedAt) / 1000);
    const run = {
      schemaVersion: 1,
      runId: state.runId,
      projectId: state.project.id,
      projectName: state.project.name,
      suiteId: state.suite.id,
      suiteName: state.suite.name,
      tool: state.selection.tool,
      caseIds: state.selection.caseIds,
      fullSuite: state.fullSuite,
      status,
      startedAt: state.startedAt.toISOString(),
      finishedAt: state.finishedAt.toISOString(),
      durations: {
        estimatedSec: state.eta.etaSec,
        actualSec,
        varianceSec: Number.isFinite(state.eta.etaSec) ? actualSec - state.eta.etaSec : null,
        etaBasis: state.eta.basis,
      },
      summary,
      steps: state.steps.map((s) => ({ tool: s.tool, command: s.command, exitCode: s.exitCode, durationSec: s.durationSec })),
      cases,
      issues: state.issues,
      logs: state.logs.slice(-cfg.defaults.maxLogLinesInRun),
      credential: state.credential,
      environment: {
        name: state.environment.name,
        dataScope: state.environment.dataScope,
        baseUrl: state.baseUrl || '',
        machine: os.hostname(),
        node: process.version,
        platform: `${os.platform()} ${os.release()}`,
      },
      reportPath: null,
    };
    hist.saveRun(run, cfg.paths.historyDir);

    if (cfg.defaults.generateExcelAfterRun) {
      try {
        run.reportPath = await generateProjectReport(run, { outDir: cfg.paths.reportsDir, projectName: state.project.name });
        hist.saveRun(run, cfg.paths.historyDir);
        this._log(state, 'system', 'report', `Excel report written: ${run.reportPath}`);
      } catch (err) {
        this._issue(state, 'warning', `Excel report not written: ${err.message}`, 'Report', 'report');
      }
    }

    try { fs.unlinkSync(state.resultFile); } catch { /* ignore */ }
    state.logStream.end();
    state.run = run;
    state.status = status;
    runLock.release(state.runLock);
    state.runLock = null;
    this.emit('finished', this.snapshot());
  }
}

/** Kill a process and all its children (shell + test runner + browsers). */
function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
  }
}

module.exports = { RunManager, killTree };
