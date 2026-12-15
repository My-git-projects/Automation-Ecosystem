"""AI triage (slice 1): read-only classification of failed cases.

Loads saved run records, builds a redacted/bounded evidence bundle,
investigates with local Ollama qwen-debug, and classifies each failed
case as "script" or "runtime". Results are cached under shared-state/
by a normalized error fingerprint. No patches are ever applied here;
the healer flow asks permission first (later slice).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx

ROOT = Path(__file__).resolve().parent.parent
RUNS_DIR = ROOT / "dashboard" / "phase3" / "data" / "runs"
# Playwright JSON report of the most recent run (written by the json reporter).
# Phase 6.7: ad-hoc failures land here first; phase3 dashboard runs are only
# written when the phase3 runner drives the suite. Triage reads both.
LATEST_RUN_PATH = ROOT / "reports" / "latest-run.json"
LATEST_RUN_PROJECT = "automation-ecosystem"
CACHE_PATH = ROOT / "shared-state" / "triage-cache.json"
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
MODEL = os.environ.get("TRIAGE_MODEL", "qwen-debug:latest")
TEMPLATE_VERSION = "triage-v1"
# Phase 6.2 widened scope: projects with sanitized (redacted) run evidence.
# Evidence is redacted in evidence_bundle()/redact() before any model call.
ALLOWED_PROJECTS = {"local-sandbox", "pulse-admin-press2india", "automation-ecosystem"}
HEAL_MODEL = os.environ.get("HEAL_MODEL", "qwen-coder:latest")
TESTS_DIR = ROOT / "tests"

_SECRET_RE = re.compile(r"(?i)(bearer\s+\S+|(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+)")
_PHONE_RE = re.compile(r"\+?\d[\d\s-]{7,}\d")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_SENSITIVE_KEYS = {"phone", "password", "passwd", "token", "secret", "api_key", "apikey", "email"}


def redact(text: str) -> str:
    text = (text or "")
    text = re.sub(r"(?i)bearer\s+\S+", "Bearer [REDACTED]", text)
    text = _SECRET_RE.sub(r"\2=[REDACTED]", text)
    text = _EMAIL_RE.sub("[REDACTED]", text)
    return _PHONE_RE.sub("[REDACTED]", text)


def _is_sensitive_value(value: Any) -> bool:
    """True when a free-form input value looks like a secret/contact detail."""
    if not isinstance(value, str):
        return False
    return bool(_EMAIL_RE.search(value) or _SECRET_RE.search(value) or _PHONE_RE.search(value))


def _title_core(case: Dict[str, Any]) -> str:
    """Source-independent identity for a failure: normalized spec title.

    Phase3 caseIds embed project/path/hash (e.g.
    ``chromium-web-functional-...-b0019f``) while latest-run slugs do not;
    the spec title (`name`) is identical in both sources.
    """
    title = case.get("name") or case.get("caseId") or ""
    return re.sub(r"[^a-z0-9]+", "-", str(title).lower()).strip("-")[:80]


def fingerprint(case: Dict[str, Any], category_hint: str = "") -> str:
    msg = ((case.get("error") or {}).get("message") or "")
    # latest-run messages may carry raw ANSI escapes; phase3 ingest strips
    # them (safeMessage) — normalize here so both sources collide (6.10).
    msg = re.sub(r"\x1b\[[0-9;]*m", "", msg)[:300]
    msg = re.sub(r"\d+", "#", redact(msg)).strip().lower()
    msg = re.sub(r"\s+", " ", msg).strip()
    raw = f"{_title_core(case)}|{category_hint}|{TEMPLATE_VERSION}|{MODEL}|{msg}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _cache() -> Dict[str, Any]:
    try:
        return json.loads(CACHE_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_cache(cache: Dict[str, Any]) -> None:
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    CACHE_PATH.write_text(json.dumps(cache, indent=1, ensure_ascii=False), encoding="utf-8")


def load_failed_cases(project_id: str) -> List[Dict[str, Any]]:
    if project_id not in ALLOWED_PROJECTS:
        return []
    out: List[Dict[str, Any]] = []
    if not RUNS_DIR.exists():
        return out
    for f in sorted(RUNS_DIR.glob("*.json")):
        try:
            run = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        if run.get("projectId") != project_id:
            continue
        for case in run.get("cases") or []:
            if case.get("status") == "failed":
                out.append({"runId": run.get("runId"), "case": case})
    return out


def _latest_specs(suite: Dict[str, Any]):
    for spec in suite.get("specs", []) or []:
        yield spec
    for child in suite.get("suites", []) or []:
        yield from _latest_specs(child)


def _slug(*parts: str) -> str:
    raw = "-".join(parts)
    return re.sub(r"[^a-z0-9]+", "-", raw.lower()).strip("-")[:120]


def load_latest_failed_cases(project_id: str = LATEST_RUN_PROJECT) -> List[Dict[str, Any]]:
    """Failed cases from reports/latest-run.json (generic/ad-hoc runs only)."""
    if project_id != LATEST_RUN_PROJECT or not LATEST_RUN_PATH.exists():
        return []
    try:
        report = json.loads(LATEST_RUN_PATH.read_text(encoding="utf-8"))
    except Exception:
        return []
    stats = report.get("stats") or {}
    run_id = f"latest:{stats.get('startTime', 'unknown')}"
    out: List[Dict[str, Any]] = []
    for file_suite in report.get("suites", []) or []:
        file_name = Path(file_suite.get("file") or "").name
        for spec in _latest_specs(file_suite):
            for test in spec.get("tests", []) or []:
                if test.get("status") != "unexpected":
                    continue
                results = test.get("results") or [{}]
                last = results[-1] or {}
                err = last.get("error") or (last.get("errors") or [{}])[0] or {}
                case = {
                    "caseId": _slug(file_name, spec.get("title", "")),
                    "name": spec.get("title", ""),
                    "status": "failed",
                    "error": {"message": err.get("message", "")},
                    "inputs": {},
                    "errorHandling": [],
                    "negative": False,
                    "attachments": [{"name": a.get("name"), "path": a.get("path"),
                                       "contentType": a.get("contentType")}
                                      for a in (last.get("attachments") or [])
                                      if a.get("path")],
                }
                out.append({"runId": run_id, "case": case})
    return out


def evidence_bundle(entry: Dict[str, Any]) -> Dict[str, Any]:
    case = entry["case"]
    err = case.get("error") or {}
    return {
        "runId": entry.get("runId"),
        "caseId": case.get("caseId"),
        "name": case.get("name"),
        "error": redact(str(err.get("message") or ""))[:1200],
        "inputs": {k: "[REDACTED]" if (k.lower() in _SENSITIVE_KEYS or _is_sensitive_value(v)) else v
                   for k, v in (case.get("inputs") or {}).items()},
        "errorHandling": case.get("errorHandling") or [],
        "negative": case.get("negative"),
        "attachments": [({"name": a, "path": None, "contentType": None} if isinstance(a, str)
                         else {"name": (a or {}).get("name"), "path": (a or {}).get("path"),
                               "contentType": (a or {}).get("contentType")})
                        for a in (case.get("attachments") or [])],
    }


_PROMPT = (
    "You are a QA triage investigator. Classify this failed test case as "
    "\"script\" (test code/metadata problem) or \"runtime\" (application or "
    "environment behavior). Evidence may be incomplete; say so. Reply with "
    "ONLY a JSON object: {\"classification\":\"script|runtime|unknown\","
    "\"confidence\":\"high|medium|low\",\"summary\":\"...\","
    "\"evidence\":[\"...\"],\"likelyCauses\":[\"...\"],\"nextChecks\":[\"...\"]}."
    "\nCase evidence:\n"
)


def _extract_json_object(content: str) -> Dict[str, Any]:
    """Parse the first JSON object in model output (tolerates surrounding prose)."""
    if not content:
        return {}
    start = content.find("{")
    if start < 0:
        return {}
    try:
        obj, _ = json.JSONDecoder().raw_decode(content[start:])
        return obj if isinstance(obj, dict) else {}
    except Exception:
        return {}


def _salvage_verdict(content: str) -> Dict[str, Any]:
    """Fallback for malformed model JSON (e.g. unclosed arrays): scrape fields."""
    def _str_field(key: str) -> str:
        m = re.search(r'"' + key + r'"\s*:\s*"((?:[^"\\]|\\.)*)"', content or "")
        if not m:
            return ""
        try:
            return json.loads('"' + m.group(1) + '"')
        except Exception:
            return m.group(1)

    def _list_field(key: str) -> List[str]:
        m = re.search(r'"' + key + r'"\s*:\s*\[(.*?)(?:"nextChecks"\s*:|\])', content or "", re.S)
        if not m:
            return []
        return [json.loads('"' + s + '"') if "\\" in s else s
                for s in re.findall(r'"((?:[^"\\]|\\.)*)"', m.group(1))]

    verdict = {
        "classification": _str_field("classification"),
        "confidence": _str_field("confidence"),
        "summary": _str_field("summary"),
        "evidence": _list_field("evidence"),
        "likelyCauses": _list_field("likelyCauses"),
        "nextChecks": _list_field("nextChecks"),
    }
    return verdict if verdict["classification"] in {"script", "runtime", "unknown"} else {}


def classify(bundle: Dict[str, Any]) -> Dict[str, Any]:
    try:
        resp = httpx.post(
            f"{OLLAMA_URL}/api/chat",
            # think=False: qwen-debug otherwise spends unbounded time in
            # reasoning and blows the timeout (verified live in phase 6.3).
            json={"model": MODEL, "stream": False, "think": False,
                  "options": {"num_predict": 768, "num_gpu": 999},
                  "messages": [{"role": "user", "content": _PROMPT + json.dumps(bundle)}]},
            timeout=180,
        )
        resp.raise_for_status()
        content = resp.json()["message"]["content"]
        parsed = _extract_json_object(content) or _salvage_verdict(content)
        if parsed.get("classification") in {"script", "runtime", "unknown"}:
            parsed.setdefault("evidence", [])
            return parsed
    except Exception as exc:
        return {"classification": "unknown", "confidence": "low", "_transient": True,
                "summary": f"Investigation unavailable ({type(exc).__name__}).",
                "evidence": [], "likelyCauses": [], "nextChecks": ["Retry triage when Ollama is reachable."]}
    return {"classification": "unknown", "confidence": "low", "_transient": True,
            "summary": "Unparseable model reply.",
            "evidence": [], "likelyCauses": [], "nextChecks": []}


def _is_transient(verdict: Dict[str, Any]) -> bool:
    """Transient fallbacks (timeout/unavailable/unparseable) must never be cached."""
    if verdict.get("_transient"):
        return True
    summary = str(verdict.get("summary") or "")
    return summary.startswith("Investigation unavailable") or summary.startswith("Unparseable model reply.")


def triage_failures(project_id: str = "local-sandbox") -> Dict[str, Any]:
    """Read-only triage. Never applies patches or reruns anything."""
    if project_id not in ALLOWED_PROJECTS:
        return {"ok": False, "error": f"Project '{project_id}' is outside the triage scope.",
                "allowed": sorted(ALLOWED_PROJECTS)}
    cache = _cache()
    results, dirty = [], False
    entries = load_failed_cases(project_id) + load_latest_failed_cases(project_id)
    seen = set()
    unique_entries = []
    for entry in entries:
        key = fingerprint(entry["case"])
        if key in seen:  # same failure seen via both phase3 runs and latest-run
            continue
        seen.add(key)
        unique_entries.append(entry)
    for entry in unique_entries:
        case = entry["case"]
        fp = fingerprint(case)
        bundle = evidence_bundle(entry)
        if fp in cache and not _is_transient(cache[fp]):
            verdict, cached = cache[fp], True
        else:
            verdict, cached = classify(bundle), False
            if _is_transient(verdict):
                cache.pop(fp, None)  # evict any stale transient entry; never cache fallbacks
            else:
                cache[fp] = verdict
            dirty = True
        verdict = {k: v for k, v in verdict.items() if not k.startswith("_")}
        results.append({"runId": entry.get("runId"), "caseId": case.get("caseId"),
                        "fingerprint": fp, "fromCache": cached,
                        "attachments": bundle.get("attachments") or [], **verdict})
    if dirty:
        _save_cache(cache)
    return {"ok": True, "project": project_id, "model": MODEL,
            "templateVersion": TEMPLATE_VERSION, "failedCases": results}


def failure_stats(project_id: str, verdicts: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Aggregate stats for the Command Center AI Triage cards/graph (phase 6.10).

    Healed = a case (by name) that failed in an earlier phase3 run for this
    project and passed in a later run. Trend = failed-count per run (last 10).
    """
    counts = {"script": 0, "runtime": 0, "unknown": 0}
    for v in verdicts or []:
        cls = v.get("classification") or "unknown"
        counts[cls if cls in counts else "unknown"] += 1
    healed: List[Dict[str, str]] = []
    healed_names = set()
    first_failed: Dict[str, str] = {}
    trend: List[Dict[str, Any]] = []
    still_failing: List[str] = []
    for f in sorted(RUNS_DIR.glob("*.json")) if RUNS_DIR.exists() else []:
        try:
            run = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        if run.get("projectId") != project_id:
            continue
        trend.append({"runId": run.get("runId"), "startedAt": run.get("startedAt"),
                      "failed": (run.get("summary") or {}).get("failed", 0)})
        still_failing = []
        for case in run.get("cases") or []:
            name = case.get("name") or case.get("caseId") or ""
            if case.get("status") == "failed":
                first_failed.setdefault(name, run.get("runId"))
                still_failing.append(name)
            elif case.get("status") == "passed" and name in first_failed and name not in healed_names:
                healed_names.add(name)
                healed.append({"name": name, "firstFailedRun": first_failed[name],
                               "healedRun": run.get("runId")})
    return {
        "classificationCounts": counts,
        "distinct": len(verdicts or []),
        "totalOccurrences": sum(1 for _ in verdicts or []),
        "cacheHits": sum(1 for v in (verdicts or []) if v.get("fromCache")),
        "healedCount": len(healed),
        "healed": healed[:10],
        "stillFailing": still_failing[:10],
        "stillFailingCount": len(still_failing),
        "trend": trend[-10:],
    }


def _test_file(relpath: str) -> Optional[Path]:
    """Resolve a path strictly inside tests/, or None."""
    p = (TESTS_DIR / relpath).resolve()
    try:
        p.relative_to(TESTS_DIR.resolve())
    except ValueError:
        return None
    return p


def inspect_script(relpath: str) -> Dict[str, Any]:
    """Read-only script inspection (asked for explicitly in the triage flow)."""
    p = _test_file(relpath)
    if p is None:
        return {"ok": False, "error": "Path must be inside tests/."}
    if not p.exists():
        return {"ok": False, "error": f"Not found: {relpath}"}
    text = p.read_text(encoding="utf-8", errors="replace")
    return {"ok": True, "path": relpath, "lines": text.count("\n") + 1,
            "excerpt": redact(text)[:4000]}


def propose_healing_patch(relpath: str, issue: str) -> Dict[str, Any]:
    """Read-only: qwen-coder drafts an old/new replacement. Never writes."""
    inspected = inspect_script(relpath)
    if not inspected.get("ok"):
        return inspected
    try:
        resp = httpx.post(
            f"{OLLAMA_URL}/api/chat",
            json={"model": HEAL_MODEL, "stream": False, "options": {"num_predict": 1024, "num_gpu": 999},
                  "messages": [{"role": "user", "content":
                                "Propose a minimal test-code fix. Reply ONLY with JSON "
                                "{\"old\":\"<exact existing snippet>\",\"new\":\"<replacement>\","
                                "\"explanation\":\"...\"}.\nIssue: " + redact(issue)[:500] +
                                "\nFile:\n" + inspected["excerpt"]}]},
            timeout=180,
        )
        resp.raise_for_status()
        parsed = _extract_json_object(resp.json()["message"]["content"])
        if parsed.get("old") and "new" in parsed:
            return {"ok": True, "path": relpath, "model": HEAL_MODEL,
                    "old": parsed["old"], "new": parsed["new"],
                    "explanation": parsed.get("explanation", "")}
    except Exception as exc:
        return {"ok": False, "error": f"Proposal unavailable ({type(exc).__name__})."}
    return {"ok": False, "error": "Unparseable proposal from model."}


ENV_PATH = ROOT / "shared-state" / "assistant-env.json"
ENVS = ("staging", "production")


def current_env() -> str:
    try:
        v = json.loads(ENV_PATH.read_text(encoding="utf-8")).get("env")
        return v if v in ENVS else "staging"
    except Exception:
        return "staging"


def set_env(env: str) -> Dict[str, Any]:
    if env not in ENVS:
        return {"ok": False, "error": f"Invalid env '{env}'. Allowed: {', '.join(ENVS)}."}
    ENV_PATH.parent.mkdir(parents=True, exist_ok=True)
    ENV_PATH.write_text(json.dumps({"env": env}), encoding="utf-8")
    return {"ok": True, "env": env}


def _production_lock() -> Optional[Dict[str, Any]]:
    """Production (Live) locks healing mutations; reads/triage stay available."""
    if current_env() == "production":
        return {"ok": False, "error": "Production (Live) env: healing actions are locked. Switch to Staging to apply, verify, or roll back patches."}
    return None


HEALER_DIR = ROOT / "shared-state" / "healer"
HEALER_HISTORY = ROOT / "shared-state" / "healer-history.json"


PATCH_ID_RE = __import__("re").compile(r"^patch-[0-9a-f]{8}$")
_ROLLBACK_LOCK = __import__("threading").Lock()


def _record_patch(relpath: str, old: str, new: str, patch_id: str) -> Dict[str, Any]:
    """Store a git-apply-able unified diff + history record so a patch can be rolled back."""
    import difflib as _difflib
    import hashlib as _hashlib
    if not PATCH_ID_RE.match(patch_id):
        raise ValueError(f"Invalid patch id: {patch_id!r}")
    if _test_file(relpath) is None:
        raise ValueError(f"Healer patch target outside tests/: {relpath!r}")
    HEALER_DIR.mkdir(parents=True, exist_ok=True)
    rel = relpath.replace("\\", "/")
    old_n = old if old.endswith("\n") else old + "\n"
    new_n = new if new.endswith("\n") else new + "\n"
    diff = "".join(_difflib.unified_diff(
        old_n.splitlines(keepends=True), new_n.splitlines(keepends=True),
        fromfile=f"a/{rel}", tofile=f"b/{rel}"))
    patch_path = (HEALER_DIR / f"{patch_id}.patch").resolve()
    if patch_path.parent != HEALER_DIR.resolve():
        raise ValueError("Patch path escapes healer dir.")
    patch_path.write_text(diff, encoding="utf-8")
    record = {"patchId": patch_id, "path": rel, "old": old, "new": new,
              "patchFile": str(patch_path),
              "patchSha256": _hashlib.sha256(diff.encode("utf-8")).hexdigest(),
              "rolledBack": False}
    history: List[Dict[str, Any]] = []
    if HEALER_HISTORY.exists():
        try:
            history = json.loads(HEALER_HISTORY.read_text(encoding="utf-8"))
        except Exception:
            history = []
    history.append(record)
    HEALER_HISTORY.write_text(json.dumps(history, indent=2), encoding="utf-8")
    return record


def rollback_patch(patch_id: str) -> Dict[str, Any]:
    """Reverse a previously applied healing patch via `git apply -R` of the stored diff.

    Refuses when the patch is unknown, already rolled back, or the working tree
    has drifted (the reverse patch will not apply cleanly).
    """
    import hashlib as _hashlib
    import subprocess as _sp
    locked = _production_lock()
    if locked:
        return locked
    if not PATCH_ID_RE.match(patch_id or ""):
        return {"ok": False, "error": "Invalid patch id."}
    with _ROLLBACK_LOCK:
        if not HEALER_HISTORY.exists():
            return {"ok": False, "error": "No healing patch history found."}
        try:
            history = json.loads(HEALER_HISTORY.read_text(encoding="utf-8"))
        except Exception:
            return {"ok": False, "error": "Healing patch history is unreadable."}
        record = next((r for r in history if r.get("patchId") == patch_id), None)
        if record is None:
            return {"ok": False, "error": "Unknown patch."}
        if record.get("rolledBack"):
            return {"ok": False, "error": "Patch was already rolled back."}
        # Never trust record["patchFile"]: derive the path from the validated id.
        patch_path = (HEALER_DIR / f"{patch_id}.patch").resolve()
        if patch_path.parent != HEALER_DIR.resolve() or not patch_path.exists():
            return {"ok": False, "error": "Stored patch file missing or outside the healer dir."}
        diff_text = patch_path.read_text(encoding="utf-8", errors="replace")
        if record.get("patchSha256") and _hashlib.sha256(diff_text.encode("utf-8")).hexdigest() != record["patchSha256"]:
            return {"ok": False, "error": "Rollback refused: stored patch does not match its recorded hash."}
        rel = str(record.get("path", "")).replace("\\", "/")
        targets = set()
        for line in diff_text.splitlines():
            if line.startswith(("--- ", "+++ ")):
                targets.add(line[4:].strip().lstrip("ab/"))
        if targets != {rel} or _test_file(rel) is None:
            return {"ok": False, "error": "Rollback refused: stored patch targets unexpected files."}
        # Reverse the recorded snippet exactly-once (the stored .patch above is
        # the audit artifact; snippet reversal is robust for partial-line patches
        # where a line diff cannot apply). Refuses on any drift.
        target = _test_file(rel)
        if target is None or not target.exists():
            return {"ok": False, "error": "Rollback refused: target file missing."}
        text = target.read_text(encoding="utf-8", errors="replace")
        new_snippet, old_snippet = str(record.get("new", "")), str(record.get("old", ""))
        if not new_snippet or text.count(new_snippet) != 1:
            return {"ok": False, "error": "Rollback refused: the file has changed since this patch was applied."}
        target.write_text(text.replace(new_snippet, old_snippet, 1), encoding="utf-8")
        record["rolledBack"] = True
        HEALER_HISTORY.write_text(json.dumps(history, indent=2), encoding="utf-8")
        return {"ok": True, "rolledBack": True, "patchId": patch_id, "path": record["path"]}


def verify_patch(patch_id: str, timeout: int = 300) -> Dict[str, Any]:
    """Phase 6.12: re-run the single patched spec and report pass/fail.

    Shares the suite lock and protected-branch guard with run_test_suite.
    Works for both applied and rolled-back patches (reports current state).
    """
    import os as _os
    import time as _time
    locked = _production_lock()
    if locked:
        return locked
    if not PATCH_ID_RE.match(patch_id or ""):
        return {"ok": False, "error": "Invalid patch id."}
    if not HEALER_HISTORY.exists():
        return {"ok": False, "error": "No healing patch history found."}
    try:
        history = json.loads(HEALER_HISTORY.read_text(encoding="utf-8"))
    except Exception:
        return {"ok": False, "error": "Healing patch history is unreadable."}
    record = next((r for r in history if r.get("patchId") == patch_id), None)
    if record is None:
        return {"ok": False, "error": "Unknown patch."}
    rel = str(record.get("path", "")).replace("\\", "/")
    target = _test_file(rel)
    if target is None or not target.exists():
        return {"ok": False, "error": "Patched file no longer exists under tests/."}
    import tools as _tools
    branch = _tools.current_branch()
    if branch is None or branch.lower() in [b.lower() for b in _tools.load_config().get("protected_branches", [])]:
        return {"ok": False, "refused": True,
                "error": f"Refusing to run tests on '{branch}' (protected/unknown branch)."}
    if not _tools._SUITE_LOCK.acquire(blocking=False):
        return {"ok": False, "refused": True, "error": "Another suite run is already in progress."}
    try:
        env = _os.environ.copy()
        env["PLAYWRIGHT_HTML_OPEN"] = "never"
        env["NO_COLOR"] = "1"
        env["FORCE_COLOR"] = "0"
        started = _time.time()
        code, out, timed_out = _tools._run_capture(
            ["npx", "playwright", "test", f"tests/{rel}", "--reporter=line"],
            timeout=timeout, env=env)
        seconds = round(_time.time() - started, 1)
        passed = (code == 0 and not timed_out)
        return {"ok": True, "patchId": patch_id, "path": rel,
                "rolledBack": bool(record.get("rolledBack")),
                "passed": passed, "exit_code": code, "timed_out": timed_out,
                "seconds": seconds,
                "output_tail": _tools._tail(out, 12, 1200),
                "verdict": ("PASSED" if passed else "TIMED OUT" if timed_out else "FAILED")}
    finally:
        _tools._SUITE_LOCK.release()


def apply_healing_patch(relpath: str, old: str, new: str, permitted: bool = False) -> Dict[str, Any]:
    """Mutating: applies ONLY with permitted=True (set after the user prompt)."""
    locked = _production_lock()
    if locked:
        return locked
    if not permitted:
        return {"ok": False, "confirmation_required": True,
                "error": "Healing patch requires explicit user permission first."}
    if old == new:
        return {"ok": False, "error": "Proposed old and new snippets are identical; nothing to apply."}
    p = _test_file(relpath)
    if p is None or not p.exists():
        return {"ok": False, "error": "Path must be an existing file inside tests/."}
    text = p.read_text(encoding="utf-8", errors="replace")
    if text.count(old) != 1:
        return {"ok": False, "error": f"Snippet must occur exactly once in {relpath} (found {text.count(old)})."}
    p.write_text(text.replace(old, new, 1), encoding="utf-8")
    import uuid as _uuid
    patch_id = "patch-" + _uuid.uuid4().hex[:8]
    try:
        _record_patch(relpath, old, new, patch_id)
    except Exception:
        patch_id = None  # applied, but rollback unavailable; surface honestly below
    return {"ok": True, "applied": True, "path": relpath, "patchId": patch_id,
            "rollbackAvailable": patch_id is not None,
            "next": "Run verification-before-completion on the affected spec."}
