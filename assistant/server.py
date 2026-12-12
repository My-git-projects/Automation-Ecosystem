"""Local assistant server: FastAPI + static chatbox on top of a local Ollama.

Run (from the assistant/ folder, venv active):
    python server.py
Then open http://127.0.0.1:8770 (ports 8765/8766 are never bound; see PORT below)

Everything binds to 127.0.0.1 only. The model can only call the whitelisted tools in tools.py.
Uploaded files live in memory only (they disappear when the server stops).
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sys
import uuid
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional

import hashlib
import hmac
import secrets
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

sys.path.insert(0, str(Path(__file__).resolve().parent))
import file_parser  # noqa: E402
import tools  # noqa: E402
import voice  # noqa: E402
import voice_listener  # noqa: E402

BASE_DIR = Path(__file__).resolve().parent
INDEX_HTML = BASE_DIR / "static" / "index.html"

OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://localhost:11434").rstrip("/")
DEFAULT_MODEL = os.environ.get("ASSISTANT_MODEL", "qwen3:4b")
HOST = os.environ.get("ASSISTANT_HOST", "127.0.0.1")
# Ports 8765/8766 must never be occupied by the assistant (user constraint,
# phase 6.9): remap to the next allowed port starting at 8770.
FORBIDDEN_PORTS = {8765, 8766}
PORT = int(os.environ.get("ASSISTANT_PORT", "8770"))
while PORT in FORBIDDEN_PORTS:
    PORT += 1
# --- Per-launch token auth (phase 6.14, bughunter+QA reviewed) ---
# Token comes from ASSISTANT_TOKEN (launcher-generated) or is minted per-process.
# ASSISTANT_NO_AUTH=1 is a loud dev/test bypass, refused on non-loopback binds.
NO_AUTH = os.environ.get("ASSISTANT_NO_AUTH") == "1" and HOST in ("127.0.0.1", "localhost", "::1")
TOKEN_FROM_ENV = bool(os.environ.get("ASSISTANT_TOKEN"))
AUTH_TOKEN = os.environ.get("ASSISTANT_TOKEN") or secrets.token_urlsafe(32)
AUTH_TOKEN_HASH = hashlib.sha256(AUTH_TOKEN.encode()).hexdigest()
TOKEN_ID = AUTH_TOKEN_HASH[:8]


def _token_ok(candidate: str) -> bool:
    if NO_AUTH:
        return True
    if not candidate:
        return False
    return hmac.compare_digest(hashlib.sha256(candidate.encode()).hexdigest(), AUTH_TOKEN_HASH)


def _token_file() -> Path:
    base = os.environ.get("LOCALAPPDATA") or str(Path.home())
    return Path(base) / "AutomationAssistant" / "token.txt"


# 4 GB VRAM: default to 4K for lower KV-cache pressure; allow an 8K override.
NUM_CTX = max(2048, min(8192, int(os.environ.get("ASSISTANT_NUM_CTX", "4096"))))
# qwen3 "thinking": off by default (faster, no raw reasoning in the reply). ASSISTANT_THINK=1 turns it on;
# any reasoning the model still returns is shown in a collapsible section instead of the answer.
# p6.17 measured: think=true is FASTER to first answer token than think=false on
# this Ollama+qwen3 build (39s vs 60-98s) because think=false leaks reasoning into
# content at full length, while proper thinking streams separately and stops.
THINK = os.environ.get("ASSISTANT_THINK", "1") == "1"
MAX_TOOL_ROUNDS = 3
FITS_4GB_MAX_GB = 3.2  # rough: weights above this tend to spill to CPU on a 4 GB card
CHARS_PER_TOKEN = 3.5
PROMPT_RESERVE_TOKENS = 900  # system prompt + tool schemas + reply headroom
FILE_CTX_SHARE = 0.5  # share of the usable prompt budget that attached files may take
MAX_FILES = 8
TOOL_INTENT_RE = re.compile(
    r"\b(run\s+(?:the\s+)?(?:tests?|test suite|e2e|playwright)|start\s+(?:the\s+)?dashboard|"
    r"check\s+(?:the\s+)?status|current\s+status|list\s+(?:android\s+)?devices|"
    r"latest\s+report|last\s+run|append\s+(?:a\s+)?note|"
    r"triage|failed\s+cases?|why\s+did\s+.{0,30}fail|inspect\s+(?:the\s+)?script|healing\s+patch|heal\s+(?:the\s+)?test|"
    r"how\s+(?:do|can)\s+i|faq|home[-\s]?server|centrino|search\s+(?:the\s+)?web|look\s+up\s+online|latest\s+news|"
    r"weather|forecast|current\s+(?:time|date|temperature)|today'?s\s+(?:news|weather)|stock\s+price|who\s+won)\b",
    re.I,
)
GROUNDING_RE = re.compile(
    r"\b(recent development|what(?:'s| is) been done|what has been done|what(?:'s| is| has been) done|project status|architecture|"
    r"handoff and status|from handoff)\b",
    re.I,
)

PROMPT_BUDGET_CHARS = int((NUM_CTX - PROMPT_RESERVE_TOKENS) * CHARS_PER_TOKEN)
FILE_BUDGET_CHARS = int(PROMPT_BUDGET_CHARS * FILE_CTX_SHARE)

SYSTEM_PROMPT = (
    "You are the local assistant for the Automation-Ecosystem test repo (Playwright web tests, "
    "Android via Appium, a local dashboard). Be concise: short sentences, no preamble. "
    "Use Markdown (tables, bold, code blocks) when it helps. "
    "Use a tool only when the user asks for that action or for current status. "
    "Tool results are authoritative and already compact; never invent counts, failures or paths. "
    "You cannot run arbitrary commands. If a tool refuses, explain the reason in one sentence. "
    "If files are attached, answer from them and say when an excerpt was shortened.\n\n"
    "Automation-Ecosystem architecture (four layers):\n"
    "1. Web functional layer: TypeScript Playwright tests in tests/web-functional/.\n"
    "2. Android layer: Appium 2 + physical Android over USB; share dynamic values through shared-state/session.json. Keep mobile_mcp idle during Appium runs.\n"
    "3. Assistant layer: the local FastAPI/Ollama assistant runs from dev-p2 and uses a strict read/write tool allowlist.\n"
    "4. Dashboard layer: the local analytics dashboard summarizes project, module, iteration, test, and concern data.\n"
    "When asked about recent development, what's been done, project status, or architecture, first use read_handoff_and_status. "
    "For those answers, rely only on that tool's HANDOFF.md, STATUS.json, and git-log data; do not guess or supplement with assumptions."
)

# Quick actions run their tool directly and render the result deterministically (no model call):
# instant, can't stall on a 4B model, and can't hallucinate numbers.
QUICK_ACTIONS: Dict[str, Dict[str, Any]] = {
    "check_status": {"tool": "run_check_status", "args": {}},
    "start_dashboard": {"tool": "start_dashboard", "args": {}},
    "run_e2e": {"tool": "run_test_suite", "args": {"suite": "test:e2e"}},
    "summarize_last_run": {"tool": "parse_latest_report", "args": {"project": "all"}},
    "ai_triage": {"tool": "triage_failures", "args": {"project": "local-sandbox"}},
}

app = FastAPI(title="Automation-Ecosystem Assistant", docs_url=None, redoc_url=None)
LOGGER = logging.getLogger("automation_assistant")


@app.middleware("http")
async def _auth_middleware(request: Request, call_next):
    # Host allowlist (DNS-rebinding defense-in-depth, applies to every route).
    host_hdr = (request.headers.get("host") or "").rsplit("@", 1)[-1]
    hostname = urlparse(f"//{host_hdr}").hostname or ""
    if hostname not in ("127.0.0.1", "localhost", "::1", "testserver"):
        return JSONResponse({"detail": "Invalid host."}, status_code=421)
    path = request.url.path
    if path == "/" and request.method == "GET":
        return await call_next(request)
    if path == "/api/health" and request.method == "GET":
        if _token_ok(request.headers.get("x-assistant-token") or ""):
            return await call_next(request)
        return JSONResponse({"ok": True, "token_id": TOKEN_ID})
    if not _token_ok(request.headers.get("x-assistant-token") or ""):
        return JSONResponse({"detail": "Unauthorized: open the assistant via launch-assistant.bat."},
                            status_code=401)
    return await call_next(request)
FILES: Dict[str, Dict[str, Any]] = {}  # file_id -> {id, name, kind, size_bytes, text, notes}


@app.on_event("startup")
async def warm_voice_model() -> None:
    """Warm STT off the event loop so model loading does not delay server startup."""
    if NO_AUTH:
        print("[auth] ASSISTANT_NO_AUTH=1: token auth DISABLED (dev/test only).", flush=True)
    else:
        try:
            tf = _token_file()
            tf.parent.mkdir(parents=True, exist_ok=True)
            tf.write_text(AUTH_TOKEN, encoding="utf-8")
        except Exception:
            pass  # token file is a launcher-reuse convenience, never fatal
    # Pre-warm the chat model (p6.17) so the first user message doesn't pay load time.
    async def _prewarm() -> None:
        try:
            async with httpx.AsyncClient(timeout=120) as client:
                await client.post(f"{OLLAMA_URL}/api/chat", json={
                    "model": DEFAULT_MODEL, "stream": False, "keep_alive": "10m", "think": False,
                    "messages": [{"role": "user", "content": "Reply with: ok"}],})
        except Exception:
            pass  # warm-up is best-effort; Ollama may simply be offline
    asyncio.create_task(_prewarm())
    if voice._has_module("faster_whisper"):
        asyncio.create_task(asyncio.to_thread(voice.initialize_whisper))


@app.on_event("shutdown")
async def _remove_token_file() -> None:
    try:
        _token_file().unlink(missing_ok=True)
    except Exception:
        pass


class Msg(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    model: Optional[str] = None
    messages: List[Msg] = Field(default_factory=list)
    quick_action: Optional[str] = None
    project: Optional[str] = "all"
    file_ids: List[str] = Field(default_factory=list)
    voice_input: bool = False
    confirmed_voice_tools: List[str] = Field(default_factory=list)
    confirmed_tools: List[str] = Field(default_factory=list)


class WakeRequest(BaseModel):
    enabled: bool


class VoiceSpeakRequest(BaseModel):
    text: str = Field(min_length=1, max_length=1800)


class OllamaError(Exception):
    pass


# ----------------------------------------------------------------------------
# deterministic Markdown formatting of tool results
# ----------------------------------------------------------------------------
def _c(v: Any) -> str:
    return str(v).replace("\\", "/").replace("|", "\\|").replace("\n", " ")[:220]


def _table(headers: List[str], rows: List[List[Any]]) -> str:
    out = ["| " + " | ".join(headers) + " |", "|" + "|".join("---" for _ in headers) + "|"]
    out += ["| " + " | ".join(_c(c) for c in r) + " |" for r in rows]
    return "\n".join(out)


def fmt_status(res: Dict[str, Any]) -> str:
    if res.get("error") and not res.get("infrastructure"):
        return f"**Status check failed.** {res['error']}"
    head = f"**Repository** - branch `{res.get('branch') or 'unknown'}`, {res.get('uncommitted_files', 0)} uncommitted file(s)"
    rows = [[k.replace("_", " ").title(), v] for k, v in (res.get("infrastructure") or {}).items()]
    return head + "\n\n" + _table(["Check", "State"], rows)


def fmt_dashboard(res: Dict[str, Any]) -> str:
    url = res.get("url", "")
    if res.get("ok") is False:
        return f"**Could not start the dashboard.** {res.get('error', '')}"
    status = res.get("status")
    if status == "running":
        return f"**Dashboard is already running:** [{url}]({url})"
    if status == "started":
        return f"**Dashboard started:** [{url}]({url})"
    return f"**Dashboard is starting** at [{url}]({url}). {res.get('note', '')}"


def fmt_run(res: Dict[str, Any]) -> str:
    if res.get("refused") or (res.get("ok") is False and "suite" not in res):
        extra = ""
        if res.get("mobile_mcp"):
            extra = f"\n\nmobile_mcp check: {res['mobile_mcp'].get('reason', 'unknown')}"
        return f"**Run refused.** {res.get('error', 'Unknown reason')}{extra}"
    verdict = "**PASSED**" if res.get("all_tests_passed") else "**FAILED**"
    if res.get("timed_out"):
        verdict = "**TIMED OUT**"
    rows = [
        ["Suite", f"`{res.get('suite')}`"],
        ["Branch", f"`{res.get('branch')}`"],
        ["Result", f"{verdict} (exit code {res.get('exit_code')})"],
        ["Duration", f"{res.get('seconds')} s"],
        ["Dashboard ingest", res.get("dashboard_ingest")],
    ]
    tail = res.get("output_tail")
    text = _table(["", ""], rows)
    if tail:
        text += "\n\n```text\n" + str(tail) + "\n```"
    return text + "\n\nUse **Summarize Last Run** for pass/fail details."


def fmt_report(res: Dict[str, Any]) -> str:
    if not res.get("ok"):
        allowed = f" Allowed: {', '.join(res['allowed'])}." if res.get("allowed") else ""
        return f"**No report summary.** {res.get('error', '')}{allowed}"
    t = res["totals"]
    out = [
        f"**Last run** - project `{res.get('project')}`, report file saved {res.get('report_file_modified')}",
        "",
        _table(
            ["Total", "Passed", "Failed", "Flaky", "Skipped"],
            [[f"**{t['total']}**", t["passed"], f"**{t['failed']}**" if t["failed"] else 0, t["flaky"], t["skipped"]]],
        ),
    ]
    if res.get("by_runner"):
        out += ["", _table(["Runner", "Passed", "Failed", "Flaky", "Skipped"],
                           [[r, v["passed"], v["failed"], v["flaky"], v["skipped"]] for r, v in res["by_runner"].items()])]
    fails = res.get("failures") or []
    if fails:
        out += ["", "**Failures**"]
        for f in fails:
            out.append(f"- `{f['test']}` on {', '.join(f['runners'])}\n  `{f['assertion']}`")
        if res.get("failures_omitted"):
            out.append(f"- ... and {res['failures_omitted']} more")
    else:
        out += ["", "No failures in this report."]
    return "\n".join(out)


def fmt_triage(res: Dict[str, Any]) -> str:
    """Read-only AI triage screen (rendered as Markdown in the chat UI)."""
    if not res.get("ok"):
        return f"**AI Triage unavailable.** {res.get('error', '')}"
    cases = res.get("failedCases") or []
    lines = [f"**AI Triage** — project `{res.get('project')}`, model `{res.get('model')}` "
             f"(read-only, template {res.get('templateVersion')})", ""]
    if not cases:
        lines.append("No failed cases in this scope. Nothing to triage.")
        return "\n".join(lines)
    # Group identical fingerprints (same failure repeated across runs) into one entry.
    groups: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []
    for c in cases:
        key = c.get("fingerprint") or f"{c.get('caseId')}|{c.get('classification')}"
        if key not in groups:
            groups[key] = {**c, "runs": [], "count": 0}
            order.append(key)
        groups[key]["runs"].append(c.get("runId"))
        groups[key]["count"] += 1
    lines.append(f"{len(cases)} failed case(s) in {len(order)} distinct failure(s):")
    lines.append("")
    for key in order:
        c = groups[key]
        runs_txt = ", ".join(str(r) for r in dict.fromkeys(c["runs"]) if r)
        mult = f" · ×{c['count']} runs" if c["count"] > 1 else ""
        lines.append(f"- **{c.get('classification')}** ({c.get('confidence')}) · `{c.get('caseId')}`"
                     f"{mult} in {runs_txt}" + (" · from cache" if c.get("fromCache") else ""))
        if c.get("summary"):
            lines.append(f"  {c['summary']}")
        for ev in (c.get("evidence") or [])[:2]:
            lines.append(f"  - evidence: {ev}")
        for cause in (c.get("likelyCauses") or [])[:3]:
            lines.append(f"  - likely: {cause}")
        for nxt in (c.get("nextChecks") or [])[:3]:
            lines.append(f"  - next: {nxt}")
        if c.get("classification") == "script":
            lines.append("  Script issue suspected. Shall I **inspect the script** for issues?")
            lines.append("  If issues are confirmed, I will ask again before applying any healing patch.")
        elif c.get("classification") == "runtime":
            lines.append("  Runtime issue suspected; no test code will be changed.")
        elif c.get("classification") == "unknown":
            lines.append("  Investigation incomplete — retry **AI Triage** when Ollama responds; "
                         "transient results are not cached.")
    return "\n".join(lines)


FORMATTERS = {
    "run_check_status": fmt_status,
    "start_dashboard": fmt_dashboard,
    "run_test_suite": fmt_run,
    "parse_latest_report": fmt_report,
    "triage_failures": fmt_triage,
}

# Mutating tools always need explicit confirmation (text, voice, quick action).
# apply_healing_patch additionally requires permitted=true (enforced in
# triage.apply_healing_patch); the server injects it ONLY after confirmation.
MUTATING_TOOLS = {"run_test_suite", "append_note", "apply_healing_patch"}

# Tools gated behind an explicit confirmation prompt in the chat UI.
CONFIRM_TOOLS = MUTATING_TOOLS | {"search_web"}


def _confirmed_tools(req: ChatRequest) -> set:
    return set(req.confirmed_voice_tools or []) | set(req.confirmed_tools or [])


def confirmation_needed(name: str, confirmed) -> bool:
    """True when a tool call must wait for the UI confirmation prompt."""
    return name in CONFIRM_TOOLS and name not in set(confirmed or [])


def with_confirmed_args(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    """Copy args, injecting the permission flags only after UI confirmation.

    The model must never be able to grant itself permission: any
    model-supplied permitted/opt_in value is overwritten here, and this is
    only called when the tool is in the confirmed set.
    """
    out = dict(args or {})
    if name == "apply_healing_patch":
        out["permitted"] = True
    elif name == "search_web":
        out["opt_in"] = True
    return out


# ----------------------------------------------------------------------------
# helpers
# ----------------------------------------------------------------------------
def _sanitize(messages: List[Msg]) -> List[Dict[str, str]]:
    return [
        {"role": m.role, "content": m.content[:4000]}
        for m in messages
        if m.role in ("user", "assistant") and m.content.strip()
    ]


def _trim(history: List[Dict[str, Any]], reserved_chars: int) -> List[Dict[str, Any]]:
    """Drop oldest messages so the prompt stays inside the context window."""
    budget = PROMPT_BUDGET_CHARS - reserved_chars
    kept: List[Dict[str, Any]] = []
    used = 0
    for msg in reversed(history):
        size = len(str(msg.get("content", ""))) + 20
        if used + size > budget and kept:
            break
        kept.append(msg)
        used += size
    return list(reversed(kept))


def _catalog_projects() -> List[Dict[str, str]]:
    try:
        cfg = tools.load_config()
        path = tools.ROOT / cfg["reports"]["catalog"]
        data = json.loads(path.read_text(encoding="utf-8"))
        return [{"id": p["id"], "name": p.get("name", p["id"]), "description": p.get("description", "")} for p in data.get("projects", [])]
    except Exception:
        return []


async def _stream_ollama(
    client: httpx.AsyncClient,
    model: str,
    messages: List[Dict[str, Any]],
    tool_defs: Optional[List[Dict[str, Any]]],
    think: Optional[bool],
) -> AsyncIterator[Dict[str, Any]]:
    payload: Dict[str, Any] = {
        "model": model,
        "messages": messages,
        "stream": True,
        "keep_alive": "10m",
        # num_predict cap (p6.17): this Ollama+qwen3 build leaks reasoning into
        # content; uncapped generation took 180-200s for one-line answers.
        # 1024 bounds the worst case while leaving room for reasoning + answer.
        # num_gpu=999 (p6.26 measured): forces full GPU offload on the 4 GB GTX
        # 1650 Ti — baseline was a 38%CPU/62%GPU split at 13 tok/s; full GPU = 47 tok/s.
        # Cap must leave room for reasoning + answer/tool-call when thinking is on
        # (1024 was fully consumed by thinking on tool prompts -> empty replies, p6.30).
        "options": {"num_ctx": NUM_CTX, "temperature": 0.3,
                    "num_predict": 2048 if think else 1024, "num_gpu": 999},
    }
    if think is not None:
        payload["think"] = think  # qwen3: false skips the thinking phase (faster, no reasoning dump)
    if tool_defs:
        payload["tools"] = tool_defs
    async with client.stream("POST", f"{OLLAMA_URL}/api/chat", json=payload) as resp:
        if resp.status_code != 200:
            body = (await resp.aread()).decode("utf-8", "replace")
            try:
                body = json.loads(body).get("error", body)
            except Exception:
                pass
            raise OllamaError(f"Ollama returned {resp.status_code}: {body[:300]}")
        async for line in resp.aiter_lines():
            if line.strip():
                chunk = json.loads(line)
                if chunk.get("error"):
                    raise OllamaError(str(chunk["error"])[:300])
                yield chunk


def _parse_args(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            val = json.loads(raw)
            return val if isinstance(val, dict) else {}
        except Exception:
            return {}
    return {}


async def _exec_tool(call_id: str, name: str, args: Dict[str, Any]) -> AsyncIterator[Dict[str, Any]]:
    """Run a whitelisted tool in a worker thread, sending a heartbeat every 4 s so the stream never looks dead."""
    yield {"type": "tool", "id": call_id, "name": name, "args": args}
    task = asyncio.create_task(asyncio.to_thread(tools.call_tool, name, args))
    while True:
        done, _ = await asyncio.wait({task}, timeout=4)
        if done:
            break
        yield {"type": "ping"}
    yield {"type": "tool_result", "id": call_id, "name": name, "result": task.result()}


async def _chat_events(req: ChatRequest) -> AsyncIterator[Dict[str, Any]]:
    # ---- quick actions: tool + deterministic Markdown, no model involved -------------------------
    if req.quick_action:
        qa = QUICK_ACTIONS.get(req.quick_action)
        if not qa:
            yield {"type": "error", "message": f"Unknown quick action '{req.quick_action}'"}
            return
        args = dict(qa["args"])
        if confirmation_needed(qa["tool"], _confirmed_tools(req)):
            yield {"type": "confirmation_required", "name": qa["tool"], "args": args}
            yield {"type": "done"}
            return
        args = with_confirmed_args(qa["tool"], args)
        if req.quick_action == "summarize_last_run":
            ids = {p["id"] for p in _catalog_projects()}
            args["project"] = req.project if req.project in ids else "all"
        if req.quick_action == "ai_triage":
            import triage as _triage
            args["project"] = req.project if req.project in _triage.ALLOWED_PROJECTS else "local-sandbox"
        result: Dict[str, Any] = {}
        try:
            async for ev in _exec_tool("qa-" + req.quick_action, qa["tool"], args):
                yield ev
                if ev["type"] == "tool_result":
                    result = ev["result"]
            yield {"type": "token", "text": FORMATTERS[qa["tool"]](result)}
        except Exception as exc:
            yield {"type": "error", "message": f"{type(exc).__name__}: {exc}"}
        yield {"type": "done"}
        return

    # ---- free chat -----------------------------------------------------------------------------
    model = req.model or DEFAULT_MODEL
    history = _sanitize(req.messages)
    entries = [FILES[i] for i in req.file_ids if i in FILES]
    missing_ids = [file_id for file_id in req.file_ids if file_id not in FILES]
    if missing_ids:
        message = f"Attached file context expired or is unavailable ({len(missing_ids)} file(s)); reattach the file and try again."
        print(f"[api/chat] {message}", flush=True)
        yield {"type": "error", "message": message}
        return
    last_user = next((msg["content"] for msg in reversed(history) if msg["role"] == "user"), "")
    needs_tools = bool(TOOL_INTENT_RE.search(last_user))
    needs_grounding = bool(GROUNDING_RE.search(last_user))
    context_budget = min(
        PROMPT_BUDGET_CHARS,
        int(PROMPT_BUDGET_CHARS * (0.72 if entries and not needs_tools else FILE_CTX_SHARE)),
    )
    ctx, report = file_parser.build_context(entries, context_budget) if entries else ("", [])
    if report:
        yield {"type": "context", "files": report}

    system = SYSTEM_PROMPT
    if "search_web" in _confirmed_tools(req):
        # UI GenAI toggle (p6.28/p6.30): user pre-consented to realtime search.
        system += ("\nWeb search is ENABLED for this request (user toggle on): for realtime or "
                   "public-information questions (weather, news, current time/events), call "
                   "search_web with a concise query instead of saying you have no access.")
    proj = next((p for p in _catalog_projects() if p["id"] == req.project), None)
    if proj:
        system += f" Selected project: {proj['name']} ({proj['id']})."
    if ctx:
        system += "\n\n" + ctx
    messages: List[Dict[str, Any]] = [{"role": "system", "content": system}] + _trim(history, len(ctx))

    if needs_grounding:
        grounding_result: Dict[str, Any] = {}
        async for event in _exec_tool("grounding", "read_handoff_and_status", {}):
            yield event
            if event["type"] == "tool_result":
                grounding_result = event["result"]
        authoritative_text = grounding_result.get("text") if isinstance(grounding_result, dict) else None
        if not authoritative_text:
            authoritative_text = json.dumps(grounding_result, ensure_ascii=False)
        messages.insert(
            1,
            {
                "role": "system",
                "content": "Authoritative repository grounding from read_handoff_and_status; answer only from this data:\n" + authoritative_text,
            },
        )

    tool_defs: Optional[List[Dict[str, Any]]] = tools.tool_specs() if needs_tools else None
    print(
        f"[api/chat] request model={model} num_ctx={NUM_CTX} messages={len(messages)} "
        f"user_messages={len(req.messages)} file_ids={len(req.file_ids)} tools={len(tool_defs or [])}",
        flush=True,
    )
    send_think: Optional[bool] = THINK
    timeout = httpx.Timeout(connect=5.0, read=300.0, write=30.0, pool=5.0)
    reply_text = ""
    confirmation_waiting = False
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            for round_no in range(MAX_TOOL_ROUNDS + 2):
                text_parts: List[str] = []
                calls: List[Dict[str, Any]] = []
                defer_qwen_content = "qwen3" in model.lower() and not send_think
                qwen_content: List[str] = []
                qwen_flushed = 0  # chars of post-</think> answer already streamed (p6.17 live flush)
                try:
                    async for chunk in _stream_ollama(client, model, messages, tool_defs, send_think):
                        msg = chunk.get("message") or {}
                        if msg.get("thinking"):
                            yield {"type": "thinking", "text": msg["thinking"]}
                        if msg.get("content"):
                            if defer_qwen_content:
                                qwen_content.append(msg["content"])
                                # p6.17 live flush: once the reasoning tag closes,
                                # stream the answer immediately instead of waiting
                                # for end-of-generation.
                                joined = "".join(qwen_content)
                                if "</think>" in joined:
                                    answer = joined.rsplit("</think>", 1)[-1]
                                    if len(answer) > qwen_flushed:
                                        delta = answer[qwen_flushed:]
                                        qwen_flushed = len(answer)
                                        text_parts.append(delta)
                                        reply_text += delta
                                        yield {"type": "token", "text": delta}
                            else:
                                text_parts.append(msg["content"])
                                reply_text += msg["content"]
                                yield {"type": "token", "text": msg["content"]}
                        calls.extend(msg.get("tool_calls") or [])
                    if defer_qwen_content and not qwen_flushed:
                        content = "".join(qwen_content)
                        # Some Ollama/Qwen builds put reasoning in `content` and only
                        # terminate it with </think>, even when think=false was sent.
                        if "</think>" in content:
                            content = content.rsplit("</think>", 1)[-1]
                        content = content.strip()
                        if content:
                            text_parts.append(content)
                            reply_text += content
                            yield {"type": "token", "text": content}
                except OllamaError as exc:
                    low = str(exc).lower()
                    if send_think is not None and "think" in low and not text_parts:
                        send_think = None  # model has no thinking switch: retry without the parameter
                        continue
                    if tool_defs and "tool" in low and not text_parts:
                        tool_defs = None  # model without tool support: continue as plain chat
                        yield {"type": "notice", "message": f"{model} has no tool support; chatting without tools. Use the quick-action cards."}
                        continue
                    raise

                if not calls or not tool_defs or round_no >= MAX_TOOL_ROUNDS:
                    break

                messages.append({"role": "assistant", "content": "".join(text_parts), "tool_calls": calls})
                confirmation_pending = False
                for i, call in enumerate(calls[:2]):
                    fn = call.get("function") or {}
                    name = str(fn.get("name", ""))
                    args = _parse_args(fn.get("arguments"))
                    if confirmation_needed(name, _confirmed_tools(req)):
                        yield {"type": "confirmation_required", "name": name, "args": args}
                        confirmation_pending = True
                        confirmation_waiting = True
                        break
                    args = with_confirmed_args(name, args)
                    tool_result: Dict[str, Any] = {}
                    async for ev in _exec_tool(f"t{round_no}-{i}", name, args):
                        yield ev
                        if ev["type"] == "tool_result":
                            tool_result = ev["result"]
                    messages.append(
                        {"role": "tool", "tool_name": name, "content": json.dumps(tool_result, ensure_ascii=False)}
                    )
                if confirmation_pending:
                    break
        if not reply_text.strip() and not confirmation_waiting:
            message = "Ollama returned an empty response. Check the model and request summary in the PowerShell console, then try again."
            print(f"[api/chat] empty response model={model} num_ctx={NUM_CTX} messages={len(messages)} file_ids={len(req.file_ids)} tools={len(tool_defs or [])}", flush=True)
            yield {"type": "error", "message": message}
        yield {"type": "done"}
    except httpx.ConnectError:
        LOGGER.exception("Ollama connection failed during chat")
        yield {"type": "error", "message": f"Cannot reach Ollama at {OLLAMA_URL}. Is `ollama serve` running?"}
    except httpx.ReadTimeout:
        LOGGER.exception("Ollama response timed out during chat")
        yield {"type": "error", "message": "Ollama timed out (model may be loading or VRAM is exhausted)."}
    except OllamaError as exc:
        print(f"[api/chat] Ollama error model={model} num_ctx={NUM_CTX} messages={len(messages)} file_ids={len(req.file_ids)} tools={len(tool_defs or [])}: {exc}", flush=True)
        LOGGER.exception("Ollama chat failed: %s", exc)
        yield {"type": "error", "message": str(exc)}
    except Exception as exc:  # never let the stream die silently
        print(f"[api/chat] backend error model={model} num_ctx={NUM_CTX} messages={len(messages)} file_ids={len(req.file_ids)} tools={len(tool_defs or [])}: {type(exc).__name__}: {exc}", flush=True)
        LOGGER.exception("Unexpected /api/chat failure")
        yield {"type": "error", "message": f"{type(exc).__name__}: {exc}"}


def _public(entry: Dict[str, Any]) -> Dict[str, Any]:
    chars = len(entry["text"])
    return {
        "id": entry["id"],
        "name": entry["name"],
        "kind": entry["kind"],
        "size_bytes": entry["size_bytes"],
        "chars": chars,
        "tokens_est": int(chars / CHARS_PER_TOKEN),
        "will_shorten": chars > FILE_BUDGET_CHARS,
        "notes": entry["notes"],
    }


def _safe_name(raw: str) -> str:
    name = Path(raw.replace("\\", "/")).name
    name = re.sub(r"[\x00-\x1f<>:\"|?*]", "_", name).strip(" .")[:120]
    return name or "upload"


# ----------------------------------------------------------------------------
# routes
# ----------------------------------------------------------------------------
@app.get("/")
async def index() -> FileResponse:
    return FileResponse(INDEX_HTML)


@app.get("/api/health")
async def health() -> Dict[str, Any]:
    ollama_ok = False
    try:
        async with httpx.AsyncClient(timeout=2.0) as client:
            ollama_ok = (await client.get(f"{OLLAMA_URL}/api/tags")).status_code == 200
    except Exception:
        pass
    branch = await asyncio.to_thread(tools.current_branch)
    devices = await asyncio.to_thread(tools.device_snapshot)
    return {
        "ok": True,
        "ollama": ollama_ok,
        "ollama_url": OLLAMA_URL,
        "branch": branch,
        "default_model": DEFAULT_MODEL,
        "num_ctx": NUM_CTX,
        "think": THINK,
        "file_budget_tokens": int(FILE_BUDGET_CHARS / CHARS_PER_TOKEN),
        **devices,
        "voice": voice.status(),
        "wake_listener": voice_listener.listener.snapshot(),
    }


@app.get("/api/projects")
async def projects() -> Dict[str, Any]:
    return {"projects": [{"id": "all", "name": "All projects", "description": ""}] + _catalog_projects()}


@app.get("/api/models")
async def models() -> JSONResponse:
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(f"{OLLAMA_URL}/api/tags")
            resp.raise_for_status()
        items = []
        for m in resp.json().get("models", []):
            size_gb = round(m.get("size", 0) / 1024**3, 1)
            items.append({"name": m.get("name"), "size_gb": size_gb, "fits_4gb": size_gb <= FITS_4GB_MAX_GB})
        items.sort(key=lambda x: (x["name"] != DEFAULT_MODEL, x["name"] or ""))
        return JSONResponse({"models": items, "default": DEFAULT_MODEL})
    except Exception as exc:
        return JSONResponse(
            {"models": [], "default": DEFAULT_MODEL, "error": f"Cannot read models from Ollama: {exc}"},
            status_code=502,
        )


class RollbackRequest(BaseModel):
    patch_id: str
    confirmed: bool = False


ENV_PATH = Path(__file__).resolve().parent.parent / "shared-state" / "assistant-env.json"


@app.get("/api/env")
async def get_env() -> Dict[str, Any]:
    import triage as _triage
    _triage.ENV_PATH = ENV_PATH
    return {"ok": True, "env": _triage.current_env(), "allowed": list(_triage.ENVS)}


@app.put("/api/env")
async def put_env(req: Request) -> Dict[str, Any]:
    import triage as _triage
    _triage.ENV_PATH = ENV_PATH
    try:
        env = (await req.json()).get("env")
    except Exception:
        return {"ok": False, "error": "Invalid JSON."}
    return _triage.set_env(str(env or ""))


CHAT_HISTORY_PATH = Path(__file__).resolve().parent.parent / "shared-state" / "chat-history.json"
CHAT_HISTORY_MAX_CHATS = 50
CHAT_HISTORY_MAX_BYTES = 2 * 1024 * 1024


@app.get("/api/chat-history")
async def get_chat_history() -> Dict[str, Any]:
    """Server-side chat history (p6.18) — token-authenticated via middleware."""
    if not CHAT_HISTORY_PATH.exists():
        return {"chats": []}
    try:
        data = json.loads(CHAT_HISTORY_PATH.read_text(encoding="utf-8"))
        return {"chats": data if isinstance(data, list) else []}
    except Exception:
        return {"chats": []}


@app.put("/api/chat-history")
async def put_chat_history(req: Request) -> Dict[str, Any]:
    body = await req.body()
    if len(body) > CHAT_HISTORY_MAX_BYTES:
        return {"ok": False, "error": "Chat history payload too large."}
    try:
        data = json.loads(body.decode("utf-8"))
    except Exception:
        return {"ok": False, "error": "Invalid JSON."}
    chats = data.get("chats") if isinstance(data, dict) else None
    if not isinstance(chats, list):
        return {"ok": False, "error": "Expected {\"chats\": [...]}."}
    CHAT_HISTORY_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = CHAT_HISTORY_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(chats[:CHAT_HISTORY_MAX_CHATS], ensure_ascii=False), encoding="utf-8")
    tmp.replace(CHAT_HISTORY_PATH)
    return {"ok": True, "count": len(chats[:CHAT_HISTORY_MAX_CHATS])}


EVIDENCE_IMG_DIRS = ("test-results", "reports", "dashboard")
EVIDENCE_IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


@app.get("/api/evidence/file")
async def evidence_file(path: str = Query(..., min_length=1, max_length=500)) -> FileResponse:
    """Serve a failure screenshot for the triage evidence card (p6.13).

    Contained to image files under test-results/, reports/, or dashboard/
    inside the repo — everything else is refused."""
    root = Path(__file__).resolve().parent.parent
    target = (root / path.replace("\\", "/")).resolve()
    allowed_roots = [(root / d).resolve() for d in EVIDENCE_IMG_DIRS]
    if target.suffix.lower() not in EVIDENCE_IMG_EXTS or not target.exists() \
            or not any(str(target).startswith(str(r) + "\\") or str(target).startswith(str(r) + "/")
                       for r in allowed_roots):
        raise HTTPException(404, "Evidence image not found.")
    return FileResponse(target, headers={"Cache-Control": "private, max-age=300"})


@app.get("/api/triage/context")
async def triage_context(project: str = Query("local-sandbox"), case: Optional[str] = None,
                         run: Optional[str] = None) -> Dict[str, Any]:
    """Structured run context for the Home context bar / full inspector (read-only)."""
    import triage as _triage
    proj = project if project in _triage.ALLOWED_PROJECTS else "local-sandbox"
    res = await asyncio.to_thread(_triage.triage_failures, proj)
    if not res.get("ok"):
        return {"ok": False, "error": res.get("error"), "project": proj}
    cases = res.get("failedCases") or []
    focused = None
    if case:
        focused = next((c for c in cases if c.get("caseId") == case), None)
    if focused is None and run:
        focused = next((c for c in cases if str(c.get("runId")) == str(run)), None)
    if focused is None and cases:
        focused = cases[0]
    return {"ok": True, "project": proj, "model": res.get("model"),
            "failedCases": cases, "focused": focused,
            "counts": {"failed": len(cases),
                       "script": sum(1 for c in cases if c.get("classification") == "script"),
                       "runtime": sum(1 for c in cases if c.get("classification") == "runtime")}}


@app.post("/api/healer/rollback")
async def healer_rollback(req: RollbackRequest, request: Request) -> Dict[str, Any]:
    """Undo an applied healing patch (git apply -R). Confirmation-gated server-side."""
    # Same-origin guard (p6.11 security review): the UI always sends Origin on
    # fetch POSTs; cross-site simple requests carry a foreign Origin -> refuse.
    origin = request.headers.get("origin") or request.headers.get("referer") or ""
    host = request.headers.get("host") or ""
    if not origin or (urlparse(origin).netloc or "") != host:
        return {"ok": False, "error": "Rollback refused: request did not originate from the assistant UI."}
    if not req.confirmed:
        return {"ok": False, "confirmation_required": True,
                "error": "Rollback requires explicit user confirmation first."}
    import triage as _triage
    return await asyncio.to_thread(_triage.rollback_patch, req.patch_id)


class VerifyRequest(BaseModel):
    patch_id: str
    confirmed: bool = False


@app.post("/api/healer/verify")
async def healer_verify(req: VerifyRequest, request: Request) -> Dict[str, Any]:
    """Re-run the single patched spec (p6.12). Same-origin + confirmation gated."""
    origin = request.headers.get("origin") or request.headers.get("referer") or ""
    host = request.headers.get("host") or ""
    if not origin or (urlparse(origin).netloc or "") != host:
        return {"ok": False, "error": "Verify refused: request did not originate from the assistant UI."}
    if not req.confirmed:
        return {"ok": False, "confirmation_required": True,
                "error": "Verification run requires explicit user confirmation first."}
    import triage as _triage
    return await asyncio.to_thread(_triage.verify_patch, req.patch_id)


@app.post("/api/chat")
async def chat(req: ChatRequest) -> StreamingResponse:
    async def gen() -> AsyncIterator[str]:
        try:
            async for event in _chat_events(req):
                yield json.dumps(event, ensure_ascii=False) + "\n"
        except Exception as exc:
            LOGGER.exception("Failed to prepare /api/chat stream")
            print(f"[api/chat] stream setup error: {type(exc).__name__}: {exc}", flush=True)
            yield json.dumps({"type": "error", "message": f"Chat request failed: {type(exc).__name__}: {exc}"}, ensure_ascii=False) + "\n"

    return StreamingResponse(gen(), media_type="application/x-ndjson", headers={"Cache-Control": "no-cache"})


@app.get("/upload")
async def list_uploads() -> Dict[str, Any]:
    return {"files": [_public(e) for e in FILES.values()], "max_files": MAX_FILES}


@app.post("/upload")
async def upload(request: Request, filename: str = Query(..., min_length=1, max_length=260)) -> Dict[str, Any]:
    """Attach one file. The raw file bytes are the request body; the name comes from ?filename=.

    (Raw body instead of multipart so no extra 'python-multipart' dependency is needed.)
    """
    name = _safe_name(filename)
    ext = file_parser.extension(name)
    if ext not in file_parser.ALLOWED_EXTS:
        raise HTTPException(415, f"Unsupported file type '{ext or name}'. Allowed: {', '.join(sorted(file_parser.ALLOWED_EXTS))}")
    if len(FILES) >= MAX_FILES:
        raise HTTPException(409, f"Limit of {MAX_FILES} attached files reached. Remove one first.")
    limit = file_parser.MAX_UPLOAD_BYTES
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise HTTPException(413, f"File is larger than {limit // (1024 * 1024)} MB.")
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > limit:
            raise HTTPException(413, f"File is larger than {limit // (1024 * 1024)} MB.")
    try:
        parsed = await asyncio.to_thread(file_parser.extract, name, bytes(buf))
    except file_parser.ParseError as exc:
        raise HTTPException(422, str(exc))
    except Exception as exc:
        raise HTTPException(422, f"Could not read this file ({type(exc).__name__}).")
    entry = {
        "id": uuid.uuid4().hex[:12],
        "name": name,
        "kind": parsed["kind"],
        "size_bytes": len(buf),
        "text": parsed["text"],
        "notes": parsed["notes"],
    }
    FILES[entry["id"]] = entry
    return _public(entry)


@app.delete("/upload/{file_id}")
async def delete_upload(file_id: str) -> Dict[str, Any]:
    if FILES.pop(file_id, None) is None:
        raise HTTPException(404, "No such attached file.")
    return {"ok": True, "id": file_id}


@app.post("/voice/transcribe")
async def transcribe_voice(request: Request, filename: str = Query("voice.webm", max_length=100)) -> Dict[str, Any]:
    """Transcribe a raw browser MediaRecorder body; the model is lazy-loaded on CPU int8."""
    limit = 20 * 1024 * 1024
    audio = bytearray()
    async for chunk in request.stream():
        audio.extend(chunk)
        if len(audio) > limit:
            raise HTTPException(413, "Voice recording exceeds the 20 MB limit.")
    try:
        return await asyncio.to_thread(voice.transcribe_bytes, bytes(audio), filename)
    except voice.VoiceUnavailable as exc:
        LOGGER.exception("Voice transcription unavailable for %s: %s", filename, exc)
        raise HTTPException(503, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception as exc:
        LOGGER.exception("Voice transcription failed for %s: %s", filename, exc)
        raise HTTPException(503, f"Speech recognition failed: {type(exc).__name__}: {exc}") from exc


@app.post("/voice/speak")
async def speak_voice(req: VoiceSpeakRequest) -> Response:
    try:
        audio = await asyncio.to_thread(voice.synthesize, req.text)
    except voice.VoiceUnavailable as exc:
        raise HTTPException(503, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return Response(audio, media_type="audio/wav", headers={"Cache-Control": "no-store"})


@app.post("/voice/wake")
async def control_wake_word(req: WakeRequest) -> Dict[str, Any]:
    if req.enabled:
        state = voice_listener.listener.start()
    else:
        state = voice_listener.listener.stop()
    return {"wake_listener": state, "voice": voice.status()}


@app.websocket("/ws/voice")
async def voice_status_socket(websocket: WebSocket) -> None:
    # Browser WS cannot set headers; the UI passes the token as the subprotocol.
    protos = [p.strip() for p in (websocket.headers.get("sec-websocket-protocol") or "").split(",")]
    candidate = next((p for p in protos if _token_ok(p)), "")
    if not NO_AUTH and not candidate:
        await websocket.close(code=4401)
        return
    try:
        await websocket.accept(subprotocol=candidate or None)
        last_payload = None
        while True:
            payload = {"type": "voice_status", "voice": voice.status(), "wake_listener": voice_listener.listener.snapshot()}
            signature = json.dumps(payload, sort_keys=True, ensure_ascii=False)
            if signature != last_payload:
                await websocket.send_json(payload)
                last_payload = signature
            await asyncio.sleep(1)
    except (WebSocketDisconnect, ConnectionResetError, BrokenPipeError, OSError):
        return
    except RuntimeError:
        # A client can close between the status poll and the next websocket send.
        return


if __name__ == "__main__":
    if HOST not in ("127.0.0.1", "localhost", "::1") and not (os.environ.get("ASSISTANT_ALLOW_LAN") == "1" and TOKEN_FROM_ENV and not NO_AUTH):
        raise SystemExit(
            f"Refusing to bind ASSISTANT_HOST={HOST!r}: LAN binds require ASSISTANT_ALLOW_LAN=1 AND an explicit ASSISTANT_TOKEN. "
            "Use 127.0.0.1 (default). Note: token transits LAN in cleartext HTTP - trusted networks only.")
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
