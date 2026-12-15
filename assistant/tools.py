"""Whitelisted tools for the Automation-Ecosystem assistant.

Design rules
- Only the five functions registered in call_tool() can ever run. The model cannot pass commands.
- Every subprocess uses a fixed argument list from projects.json (no shell=True, no user text in argv).
- Every result is a small JSON-serializable dict, capped in size so it fits a 4K-8K context window.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ASSISTANT_DIR = Path(__file__).resolve().parent
ROOT = ASSISTANT_DIR.parent
CONFIG_PATH = ASSISTANT_DIR / "projects.json"
NOTES_PATH = ASSISTANT_DIR / "notes.md"

IS_WIN = os.name == "nt"
ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_SUITE_LOCK = threading.Lock()


# ----------------------------------------------------------------------------
# helpers
# ----------------------------------------------------------------------------
def load_config() -> Dict[str, Any]:
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def _clean(text: str) -> str:
    return ANSI_RE.sub("", text or "")


def _tail(text: str, max_lines: int = 12, max_chars: int = 1200) -> str:
    lines = [ln.rstrip()[:200] for ln in _clean(text).splitlines() if ln.strip()]
    out = "\n".join(lines[-max_lines:])
    return out[-max_chars:]


def _resolve(cmd: List[str]) -> List[str]:
    exe = shutil.which(cmd[0])
    return [exe or cmd[0]] + list(cmd[1:])


def _kill_tree(proc: "subprocess.Popen[str]") -> None:
    try:
        if IS_WIN:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                timeout=15,
            )
        else:
            proc.kill()
    except Exception:
        pass


def _run_capture(
    cmd: List[str], timeout: int, env: Optional[Dict[str, str]] = None
) -> Tuple[Optional[int], str, bool]:
    """Run a fixed command in the repo root. Returns (exit_code, output, timed_out)."""
    proc = subprocess.Popen(
        _resolve(cmd),
        cwd=str(ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )
    try:
        out, _ = proc.communicate(timeout=timeout)
        return proc.returncode, out or "", False
    except subprocess.TimeoutExpired:
        _kill_tree(proc)
        try:
            out, _ = proc.communicate(timeout=5)
        except Exception:
            out = ""
        return None, out or "", True


def _git(*args: str) -> Tuple[int, str]:
    try:
        code, out, _ = _run_capture(["git", *args], timeout=15)
        return (code if code is not None else 1), out
    except Exception as exc:  # git missing, etc.
        return 1, str(exc)


def current_branch() -> Optional[str]:
    code, out = _git("rev-parse", "--abbrev-ref", "HEAD")
    return out.strip() if code == 0 and out.strip() else None


def _port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


# ----------------------------------------------------------------------------
# mobile_mcp idle check (best effort, Windows only)
# ----------------------------------------------------------------------------
_MOBILE_PS = r"""
$pat = '%PATTERN%'
$snap = { Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $pat -and $_.ProcessId -ne $PID } | ForEach-Object { [pscustomobject]@{ Id = $_.ProcessId; Cpu = [double]$_.KernelModeTime + [double]$_.UserModeTime } } }
$a = @(& $snap)
Start-Sleep -Seconds %SECONDS%
$b = @(& $snap)
$delta = 0.0
foreach ($p in $b) { $old = $a | Where-Object { $_.Id -eq $p.Id } | Select-Object -First 1; if ($old) { $delta += ($p.Cpu - $old.Cpu) } else { $delta += 1e9 } }
@{ found = $b.Count; cpu_ms = [math]::Round($delta / 10000, 1) } | ConvertTo-Json -Compress
"""


def check_mobile_mcp_idle() -> Dict[str, Any]:
    """Heuristic: mobile_mcp is 'idle' if its node processes used < threshold CPU-ms over the sample window.

    Fails closed: if the check itself cannot run, idle is None and callers must refuse to proceed.
    """
    cfg = load_config()["mobile_mcp"]
    if not IS_WIN:
        return {"idle": None, "reason": "mobile_mcp check is implemented for Windows only"}
    ps = shutil.which("powershell") or shutil.which("pwsh")
    if not ps:
        return {"idle": None, "reason": "PowerShell not found"}
    script = _MOBILE_PS.replace("%PATTERN%", cfg["process_pattern"]).replace(
        "%SECONDS%", str(int(cfg["sample_seconds"]))
    )
    try:
        code, out, timed_out = _run_capture(
            [ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], timeout=30
        )
        if timed_out or code != 0:
            return {"idle": None, "reason": "mobile_mcp check failed: " + _tail(out, 3, 300)}
        data = json.loads(out.strip().splitlines()[-1])
        busy = float(data["cpu_ms"]) > float(cfg["idle_cpu_ms_threshold"])
        return {
            "idle": not busy,
            "processes_found": data["found"],
            "cpu_ms_in_window": data["cpu_ms"],
            "reason": "mobile_mcp CPU activity above threshold" if busy else "ok",
        }
    except Exception as exc:
        return {"idle": None, "reason": f"mobile_mcp check error: {exc}"}


# ----------------------------------------------------------------------------
# tool 1: run_check_status
# ----------------------------------------------------------------------------
def run_check_status() -> Dict[str, Any]:
    """Run check-status.ps1 and return only the infrastructure block plus git info.

    Note: the script also copies its full report to the Windows clipboard (existing behaviour).
    """
    cfg = load_config()
    script = ROOT / cfg["status_script"]
    if not script.exists():
        return {"ok": False, "error": f"{cfg['status_script']} not found"}
    ps = shutil.which("powershell") or shutil.which("pwsh")
    if not ps:
        return {"ok": False, "error": "PowerShell not found"}

    code, out, timed_out = _run_capture(
        [ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script)], timeout=90
    )
    if timed_out:
        return {"ok": False, "error": "check-status.ps1 timed out after 90s"}

    text = _clean(out)
    m = re.search(r"\[INFRASTRUCTURE\](.*?)\n\s*\[LAST PLAYWRIGHT RUN\]", text, re.S)
    infra: Dict[str, str] = {}
    if m:
        for line in m.group(1).strip().splitlines():
            line = line.strip().lstrip("-").strip()
            if ":" in line:
                k, v = line.split(":", 1)
                infra[k.strip().lower().replace(" ", "_")] = v.strip()[:300]

    _, porcelain = _git("status", "--porcelain")
    return {
        "ok": code == 0 and bool(infra),
        "branch": current_branch(),
        "uncommitted_files": len([ln for ln in porcelain.splitlines() if ln.strip()]),
        "infrastructure": infra or {"raw": _tail(text, 8, 500)},
    }


# ----------------------------------------------------------------------------
# tool 2: start_dashboard
# ----------------------------------------------------------------------------
def start_dashboard() -> Dict[str, Any]:
    """Spawn the dashboard server fully detached and return as soon as its port answers (max ~5s).

    The child gets no stdio handles (DEVNULL) and its own session/process group, so it can never hold the
    caller's pipes or HTTP connection open. On Windows `start_new_session` is accepted but ignored, so the
    equivalent creation flags are set as well.
    """
    cfg = load_config()["dashboard"]
    port = int(cfg["port"])
    if _port_open(port):
        return {"ok": True, "status": "running", "already_running": True, "url": cfg["url"]}

    kwargs: Dict[str, Any] = {"start_new_session": True, "close_fds": True}
    if IS_WIN:
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(
            subprocess, "CREATE_NO_WINDOW", 0
        )
    try:
        subprocess.Popen(
            _resolve(cfg["command"]),
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            **kwargs,
        )
    except OSError as exc:
        return {"ok": False, "url": cfg["url"], "error": f"Could not launch the dashboard: {exc}"}

    deadline = time.time() + float(cfg.get("startup_wait_seconds", 5))
    while time.time() < deadline:
        if _port_open(port):
            return {"ok": True, "status": "started", "already_running": False, "url": cfg["url"]}
        time.sleep(0.25)
    return {
        "ok": True,
        "status": "starting",
        "already_running": False,
        "url": cfg["url"],
        "note": "Launched, but the port is not open yet (the first run may download 'serve'). Press Start Dashboard again in a few seconds to confirm.",
    }


# ----------------------------------------------------------------------------
# device snapshot (not a model tool: used by the UI status pill)
# ----------------------------------------------------------------------------
_DEVICE_CACHE: Dict[str, Any] = {"t": 0.0, "v": None}


def device_snapshot(ttl: float = 15.0) -> Dict[str, Any]:
    """Appium (port 4723) and ADB device count, cached for `ttl` seconds."""
    now = time.time()
    if _DEVICE_CACHE["v"] is not None and now - _DEVICE_CACHE["t"] < ttl:
        return _DEVICE_CACHE["v"]
    adb_devices: Optional[int] = None
    if shutil.which("adb"):
        try:
            code, out, timed_out = _run_capture(["adb", "devices"], timeout=5)
            if code == 0 and not timed_out:
                adb_devices = len([ln for ln in out.splitlines() if ln.strip().endswith("device") and "List of" not in ln])
        except Exception:
            adb_devices = None
    value = {"appium": _port_open(4723), "adb_devices": adb_devices, "adb_found": adb_devices is not None}
    _DEVICE_CACHE.update(t=now, v=value)
    return value


# ----------------------------------------------------------------------------
# tool 3: run_test_suite
# ----------------------------------------------------------------------------
def run_test_suite(suite: str) -> Dict[str, Any]:
    cfg = load_config()
    suites = cfg["suites"]
    if suite not in suites:
        return {"ok": False, "error": f"Unknown suite '{suite}'", "allowed": sorted(suites)}
    spec = suites[suite]

    branch = current_branch()
    if branch is None:
        return {"ok": False, "refused": True, "error": "Could not determine the git branch; refusing to run."}
    if branch.lower() in [b.lower() for b in cfg["protected_branches"]] or branch == "HEAD":
        return {
            "ok": False,
            "refused": True,
            "branch": branch,
            "error": f"Refusing to run tests on '{branch}' (protected or detached). Switch to a working branch such as dev-p2.",
        }

    if spec.get("requires_device_idle"):
        mm = check_mobile_mcp_idle()
        if mm.get("idle") is not True:
            return {
                "ok": False,
                "refused": True,
                "error": "mobile_mcp is not confirmed idle; refusing to touch the device.",
                "mobile_mcp": mm,
            }

    if not _SUITE_LOCK.acquire(blocking=False):
        return {"ok": False, "refused": True, "error": "Another suite run is already in progress."}
    try:
        env = os.environ.copy()
        env["PLAYWRIGHT_HTML_OPEN"] = "never"  # otherwise the html reporter blocks on failure
        env["NO_COLOR"] = "1"
        env["FORCE_COLOR"] = "0"
        started = time.time()
        code, out, timed_out = _run_capture(
            spec["command"], timeout=int(spec.get("timeout_seconds", 900)), env=env
        )
        elapsed = round(time.time() - started, 1)

        ingest_code, ingest_out, _ = _run_capture(cfg["reports"]["ingest_command"], timeout=90)
        result: Dict[str, Any] = {
            "ok": not timed_out,
            "suite": suite,
            "branch": branch,
            "all_tests_passed": code == 0,
            "exit_code": code,
            "timed_out": timed_out,
            "seconds": elapsed,
            "dashboard_ingest": "ok" if ingest_code == 0 else "failed: " + _tail(ingest_out, 3, 200),
            "output_tail": _tail(out, 10, 900),
            "next": "call parse_latest_report for pass/fail details",
        }
        if timed_out:
            result["error"] = f"Suite killed after {spec.get('timeout_seconds', 900)}s"
        return result
    finally:
        _SUITE_LOCK.release()


# ----------------------------------------------------------------------------
# tool 4: parse_latest_report
# ----------------------------------------------------------------------------
def _iter_specs(suite: Dict[str, Any], titles: Tuple[str, ...] = ()):
    for spec in suite.get("specs", []):
        yield spec, titles
    for child in suite.get("suites", []):
        yield from _iter_specs(child, titles + (child.get("title", ""),))


def _assertion_summary(message: str) -> str:
    lines = [ln.strip() for ln in _clean(message).splitlines() if ln.strip()]
    keep = [ln for ln in lines if re.match(r"(Error:|Locator:|Expected|Received|Timeout:|expect\()", ln)]
    if not keep:
        keep = lines[:2]
    return " | ".join(ln[:120] for ln in keep[:4])[:380]


def parse_latest_report(project: str = "all") -> Dict[str, Any]:
    cfg = load_config()
    report_path = ROOT / cfg["reports"]["latest_json"]
    if not report_path.exists():
        return {"ok": False, "error": f"{cfg['reports']['latest_json']} not found. Run a suite first."}

    patterns: Optional[List[str]] = None
    project = (project or "all").strip().lower()
    catalog_path = ROOT / cfg["reports"]["catalog"]
    known: List[str] = []
    if catalog_path.exists():
        catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
        known = [p["id"] for p in catalog.get("projects", [])]
        if project != "all":
            match = next((p for p in catalog.get("projects", []) if p["id"].lower() == project), None)
            if not match:
                return {"ok": False, "error": f"Unknown project '{project}'", "allowed": ["all"] + known}
            patterns = match.get("filePatterns", [])
    elif project != "all":
        return {"ok": False, "error": "catalog.json missing; only project 'all' is available"}

    report = json.loads(report_path.read_text(encoding="utf-8"))
    totals = {"total": 0, "passed": 0, "failed": 0, "flaky": 0, "skipped": 0}
    by_runner: Dict[str, Dict[str, int]] = {}
    grouped: Dict[Tuple[str, str], List[str]] = {}
    status_map = {"expected": "passed", "unexpected": "failed", "flaky": "flaky", "skipped": "skipped"}

    for file_suite in report.get("suites", []):
        for spec, titles in _iter_specs(file_suite):
            basename = Path(spec.get("file") or file_suite.get("file") or "").name
            if patterns is not None and not any(p in basename for p in patterns):
                continue
            for test in spec.get("tests", []):
                state = status_map.get(test.get("status", ""), "failed")
                runner = test.get("projectName", "default")
                totals["total"] += 1
                totals[state] += 1
                by_runner.setdefault(runner, {"passed": 0, "failed": 0, "flaky": 0, "skipped": 0})[state] += 1
                if state in ("failed", "flaky"):
                    results = test.get("results") or [{}]
                    last = results[-1]
                    err = last.get("error") or (last.get("errors") or [{}])[0] or {}
                    summary = _assertion_summary(err.get("message", "")) or "(no error message)"
                    name = f"{basename} > " + " > ".join([t for t in titles if t] + [spec.get("title", "")])
                    grouped.setdefault((name, summary), []).append(runner)

    max_listed = int(cfg["limits"]["max_failures_listed"])
    failures = [
        {"test": name, "runners": sorted(set(runners)), "assertion": summary}
        for (name, summary), runners in grouped.items()
    ]
    stats = report.get("stats", {})
    return {
        "ok": True,
        "project": project,
        "report_started": stats.get("startTime"),
        "report_file_modified": datetime.fromtimestamp(report_path.stat().st_mtime).strftime("%Y-%m-%d %H:%M"),
        "totals": totals,
        "by_runner": by_runner,
        "failures": failures[:max_listed],
        "failures_omitted": max(0, len(failures) - max_listed),
    }


# ----------------------------------------------------------------------------
# tool 5: append_note
# ----------------------------------------------------------------------------
def append_note(text: str) -> Dict[str, Any]:
    limit = int(load_config()["limits"]["note_max_chars"])
    cleaned = re.sub(r"\s+", " ", str(text or "")).strip()
    if not cleaned:
        return {"ok": False, "error": "Note is empty"}
    cleaned = cleaned[:limit]
    if not NOTES_PATH.exists():
        NOTES_PATH.write_text("# Assistant notes\n\n", encoding="utf-8")
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
    with NOTES_PATH.open("a", encoding="utf-8") as fh:
        fh.write(f"- [{stamp}] {cleaned}\n")
    return {"ok": True, "saved_chars": len(cleaned), "file": "assistant/notes.md"}


def read_handoff_and_status() -> Dict[str, Any]:
    """Return authoritative recent repo context in a compact, read-only result."""
    handoff_path = ROOT / "HANDOFF.md"
    status_path = ROOT / "shared-state" / "STATUS.json"
    try:
        raw_handoff = handoff_path.read_text(encoding="utf-8")
        sections = re.split(r"(?m)(?=^#{1,3}\s)", raw_handoff)
        handoff = "\n".join(section.strip() for section in sections[-2:] if section.strip())
        if len(handoff) > 2200:
            handoff = "[Earlier handoff text omitted]\n" + handoff[-2180:]
    except OSError as exc:
        handoff = f"Could not read HANDOFF.md: {type(exc).__name__}: {exc}"

    try:
        source_status = json.loads(status_path.read_text(encoding="utf-8-sig"))
        test = source_status.get("test_execution", {})
        run = source_status.get("lastRun", {})
        status = {
            "phase": source_status.get("phase"),
            "active_agent": source_status.get("active_agent"),
            "test_execution": {
                "currently_running": test.get("currently_running"),
                "planned": (test.get("planned") or [])[:2],
                "passed_recent": (test.get("passed") or [])[-3:],
                "failed_recent": (test.get("failed") or [])[-2:],
            },
            "dashboard": {
                "status": (source_status.get("dashboard") or {}).get("status"),
                "url": (source_status.get("dashboard") or {}).get("url"),
                "next": (source_status.get("dashboard") or {}).get("next"),
            },
            "last_run": {
                "updated_at": run.get("updatedAt"),
                "runs": [
                    {key: item.get(key) for key in ("projectName", "runner", "total", "passed", "failed", "skipped")}
                    for item in (run.get("runs") or [])[-3:]
                ],
            },
        }
        status_text = json.dumps(status, ensure_ascii=False, indent=2)
    except (OSError, json.JSONDecodeError, AttributeError) as exc:
        status_text = f"Could not read shared-state/STATUS.json: {type(exc).__name__}: {exc}"

    code, log_text = _git("log", "-n", "5", "--oneline")
    recent_commits = "\n".join(log_text.splitlines()[:5]) if code == 0 else f"Could not read git log: {log_text.strip()}"
    text = (
        "## HANDOFF.md — latest sections\n" + handoff
        + "\n\n## shared-state/STATUS.json — current summary\n" + status_text
        + "\n\n## git log -n 5 --oneline\n" + recent_commits
    )
    truncated = len(text) > 4800
    if truncated:
        # Preserve every source section and reserve space for the commit list.
        text = (
            "## HANDOFF.md — latest sections\n" + handoff[-1750:]
            + "\n\n## shared-state/STATUS.json — compact summary\n" + status_text[:1750]
            + "\n\n## git log -n 5 --oneline\n" + recent_commits
        )
    return {
        "ok": True,
        "sources": ["HANDOFF.md", "shared-state/STATUS.json", "git log -n 5 --oneline"],
        "chars": len(text),
        "truncated": truncated,
        "text": text,
    }


# ----------------------------------------------------------------------------
# registry / dispatch / Ollama tool schemas
# ----------------------------------------------------------------------------
TOOL_NAMES = ["run_check_status", "start_dashboard", "run_test_suite", "parse_latest_report", "append_note", "read_handoff_and_status", "triage_failures", "inspect_script", "propose_healing_patch", "apply_healing_patch", "lookup_faq", "home_server_guidance", "search_web"]


def tool_specs() -> List[Dict[str, Any]]:
    cfg = load_config()
    suites = sorted(cfg["suites"])
    projects = ["all"]
    cat = ROOT / cfg["reports"]["catalog"]
    if cat.exists():
        projects += [p["id"] for p in json.loads(cat.read_text(encoding="utf-8")).get("projects", [])]

    def fn(name: str, desc: str, props: Dict[str, Any], required: List[str]) -> Dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": name,
                "description": desc,
                "parameters": {"type": "object", "properties": props, "required": required},
            },
        }

    return [
        fn("run_check_status", "Check repo branch, Appium (4723), ADB devices and running processes.", {}, []),
        fn("start_dashboard", "Start the local test dashboard server (port 3000) if not already running.", {}, []),
        fn(
            "run_test_suite",
            "Run one Playwright test suite. Refused on main or when mobile_mcp is busy. Slow: only on explicit request.",
            {"suite": {"type": "string", "enum": suites}},
            ["suite"],
        ),
        fn(
            "parse_latest_report",
            "Summarize the latest Playwright report: pass/fail counts and failed assertions only.",
            {"project": {"type": "string", "enum": projects}},
            [],
        ),
        fn("append_note", "Append one short note to assistant/notes.md.", {"text": {"type": "string"}}, ["text"]),
        fn("read_handoff_and_status", "Read recent HANDOFF.md sections, current shared-state/STATUS.json summary, and the latest five git commits. Use for recent development, project status, or architecture questions.", {}, []),
        fn("triage_failures", "Read-only AI triage: classify failed cases in saved runs as script or runtime issues with evidence. Never edits or reruns anything.", {"project": {"type": "string", "enum": ["local-sandbox", "pulse-admin-press2india", "automation-ecosystem"]}}, []),
        fn("inspect_script", "Read a test script under tests/ (bounded excerpt) for inspection after the user asks. Read-only.", {"path": {"type": "string"}}, ["path"]),
        fn("propose_healing_patch", "Draft a minimal test-code fix (old/new snippet) with qwen-coder. Read-only; never writes.", {"path": {"type": "string"}, "issue": {"type": "string"}}, ["path", "issue"]),
        fn("apply_healing_patch", "Apply a proposed test-code patch. Refused unless permitted=true was set after explicit user confirmation.", {"path": {"type": "string"}, "old": {"type": "string"}, "new": {"type": "string"}, "permitted": {"type": "boolean"}}, ["path", "old", "new"]),
        fn("lookup_faq", "Deterministic FAQ lookup (no LLM). Use for how-to questions about this ecosystem.", {"query": {"type": "string"}}, ["query"]),
        fn("home_server_guidance", "Deterministic home-server guidance from home-server/README.md. Use for home-server setup/users/Wi-Fi questions.", {"query": {"type": "string"}}, ["query"]),
        fn("search_web", "External web lookup via the opt-in Parallel MCP server (web_search). Refused unless opt_in=true for this single query. Only the redacted query text is sent.", {"query": {"type": "string"}, "opt_in": {"type": "boolean"}}, ["query"]),
    ]


def _cap(result: Dict[str, Any]) -> Dict[str, Any]:
    limit = int(load_config()["limits"]["max_tool_result_chars"])
    blob = json.dumps(result, ensure_ascii=False)
    if len(blob) <= limit:
        return result
    return {"ok": result.get("ok"), "truncated": True, "text": blob[:limit]}


def call_tool(name: str, args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Single entry point used by the server. Unknown names are rejected."""
    args = args if isinstance(args, dict) else {}
    try:
        if name == "run_check_status":
            res = run_check_status()
        elif name == "start_dashboard":
            res = start_dashboard()
        elif name == "run_test_suite":
            res = run_test_suite(str(args.get("suite", "")))
        elif name == "parse_latest_report":
            res = parse_latest_report(str(args.get("project", "all")))
        elif name == "append_note":
            res = append_note(str(args.get("text", "")))
        elif name == "read_handoff_and_status":
            res = read_handoff_and_status()
        elif name == "triage_failures":
            import triage as _triage
            res = _triage.triage_failures(str(args.get("project", "local-sandbox")))
        elif name == "inspect_script":
            import triage as _triage
            res = _triage.inspect_script(str(args.get("path", "")))
        elif name == "propose_healing_patch":
            import triage as _triage
            res = _triage.propose_healing_patch(str(args.get("path", "")), str(args.get("issue", "")))
        elif name == "apply_healing_patch":
            import triage as _triage
            res = _triage.apply_healing_patch(str(args.get("path", "")), str(args.get("old", "")),
                                              str(args.get("new", "")), permitted=bool(args.get("permitted")))
        elif name == "lookup_faq":
            import knowledge as _knowledge
            res = _knowledge.lookup_faq(str(args.get("query", "")))
        elif name == "home_server_guidance":
            import knowledge as _knowledge
            res = _knowledge.home_server_guidance(str(args.get("query", "")))
        elif name == "search_web":
            import websearch as _websearch
            res = _websearch.search_web(str(args.get("query", "")), opt_in=bool(args.get("opt_in")))
        else:
            res = {"ok": False, "error": f"Unknown tool '{name}'", "allowed": TOOL_NAMES}
    except Exception as exc:
        res = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    # This tool already caps its own source bundle near 1,200 tokens. Let that
    # bounded bundle pass intact instead of truncating it at the generic 2,500-char cap.
    if name == "read_handoff_and_status" and len(json.dumps(res, ensure_ascii=False)) <= 6500:
        return res
    if name in {"triage_failures", "inspect_script", "propose_healing_patch", "apply_healing_patch", "lookup_faq", "home_server_guidance", "search_web"} and len(json.dumps(res, ensure_ascii=False)) <= 6500:
        return res
    return _cap(res)
