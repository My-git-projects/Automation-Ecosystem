"""Opt-in external web lookup route (slice 4): Parallel MCP server.

Provider: https://search.parallel.ai/mcp (or PARALLEL_MCP_URL override).
The route is disabled by default: a call only proceeds when the user
explicitly opts in for that single query AND the MCP endpoint is reachable.
Only the redacted query text leaves the machine; run evidence and secrets
are never sent.

The Parallel MCP server exposes a `web_search` tool that requires
`objective` (natural-language description) and `search_queries`
(list of concise keyword queries). We adapt the user query into those.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
from typing import Any, Dict

MCP_ENDPOINT = os.environ.get("PARALLEL_MCP_URL", "https://search.parallel.ai/mcp")

_SECRET_RE = re.compile(r"(?i)(password|token|secret|api[_-]?key)\s*[:=]\s*\S+")

MAX_RESULTS = 5
MAX_EXCERPT_CHARS = 300
MAX_TITLE_CHARS = 200


def redact(text: str) -> str:
    """Redact common secret assignments from free text."""
    return _SECRET_RE.sub(lambda m: m.group(1) + "=[REDACTED]", text)


def preview(query: str) -> Dict[str, Any]:
    """What WOULD be sent externally — shown before any opt-in."""
    return {
        "provider": MCP_ENDPOINT,
        "payloadPreview": {"query": redact(query)[:500]},
        "configured": True,
    }


def _parse_answer(content: str) -> Dict[str, Any]:
    """Turn the tool's text content into a structured answer when possible."""
    try:
        data = json.loads(content)
    except Exception:
        return {"ok": True, "provider": "parallel-mcp", "answer": content[:4000]}
    if isinstance(data, dict) and "results" in data:
        results = []
        for r in data.get("results") or []:
            results.append({"url": r.get("url", ""), "title": r.get("title", ""),
                             "excerpts": r.get("excerpts") or []})
        return {"ok": True, "provider": "parallel-mcp", "searchId": data.get("search_id"),
                "results": results}
    return {"ok": True, "provider": "parallel-mcp", "answer": str(data)[:4000]}


def _bound_result(res: Dict[str, Any]) -> Dict[str, Any]:
    """Cap the result so it fits the tool-result size cap."""
    if not isinstance(res, dict) or not res.get("ok"):
        return res
    if "results" in res:
        out = []
        for r in (res.get("results") or [])[:MAX_RESULTS]:
            out.append({
                "url": (r.get("url") or "")[:500],
                "title": (r.get("title") or "")[:MAX_TITLE_CHARS],
                "excerpts": [(e if isinstance(e, str) else str(e))[:MAX_EXCERPT_CHARS]
                             for e in (r.get("excerpts") or [])[:3]],
            })
        res["results"] = out
    if "answer" in res:
        res["answer"] = res["answer"][:4000]
    return res


async def _mcp_search(query: str) -> Dict[str, Any]:
    """Connect to the Parallel MCP server and call web_search."""
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client

    async with streamable_http_client(MCP_ENDPOINT) as streams:
        read, write = streams[0], streams[1]
        async with ClientSession(read, write) as session:
            await session.initialize()
            result = await session.call_tool(
                "web_search", {"objective": query, "search_queries": [query]}
            )
            if getattr(result, "isError", False):
                raise RuntimeError("web_search tool call failed")
            texts = [getattr(c, "text", "") for c in result.content]
            content = "\n".join(t for t in texts if t)
    return _bound_result(_parse_answer(content))


def search_web(query: str, opt_in: bool = False) -> Dict[str, Any]:
    """Opt-in external web lookup via the Parallel MCP server."""
    if not opt_in:
        return {"ok": False, "confirmation_required": True,
                "error": "External lookup requires explicit opt-in for this query.",
                "preview": preview(query)}
    try:
        q = redact(query)[:1000]
        result = asyncio.run(_mcp_search(q))
        return result
    except Exception as exc:
        hint = " Run: pip install mcp (in the assistant venv)." if type(exc).__name__ == "ModuleNotFoundError" else ""
        return {"ok": False, "error": f"External lookup failed ({type(exc).__name__}).{hint}"}
