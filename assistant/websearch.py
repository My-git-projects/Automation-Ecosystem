"""Opt-in external query route (slice 4): freellmapi-style free LLM endpoint.

Disabled by default. A call only proceeds when the user explicitly opts in
for that single query AND FREELLM_URL (OpenAI-compatible base URL, e.g.
https://…/v1) is configured. Only the redacted query text leaves the machine;
run evidence/secrets are never sent by this route.
"""
from __future__ import annotations

import os
import re
from typing import Any, Dict

import httpx

FREELLM_URL = os.environ.get("FREELLM_URL", "").rstrip("/")
FREELLM_KEY = os.environ.get("FREELLM_API_KEY", "")
FREELLM_MODEL = os.environ.get("FREELLM_MODEL", "default")


def preview(query: str) -> Dict[str, Any]:
    """What WOULD be sent externally — shown before any opt-in."""
    return {
        "provider": FREELLM_URL or "(not configured)",
        "model": FREELLM_MODEL,
        "payloadPreview": {"query": re.sub(r"(?i)(password|token|secret)\s*[:=]\s*\S+", r"\1=[REDACTED]", query)[:500]},
        "configured": bool(FREELLM_URL),
    }


def search_web(query: str, opt_in: bool = False) -> Dict[str, Any]:
    if not opt_in:
        return {"ok": False, "confirmation_required": True,
                "error": "External lookup requires explicit opt-in for this query.",
                "preview": preview(query)}
    if not FREELLM_URL:
        return {"ok": False, "error": "FREELLM_URL is not set; external route disabled.",
                "preview": preview(query)}
    headers = {"Content-Type": "application/json"}
    if FREELLM_KEY:
        headers["Authorization"] = f"Bearer {FREELLM_KEY}"
    try:
        resp = httpx.post(
            f"{FREELLM_URL}/chat/completions",
            headers=headers,
            json={"model": FREELLM_MODEL,
                  "messages": [{"role": "user", "content": query[:1000]}]},
            timeout=60,
        )
        resp.raise_for_status()
        data = resp.json()
        answer = (data.get("choices") or [{}])[0].get("message", {}).get("content", "")
        return {"ok": True, "provider": FREELLM_URL, "model": FREELLM_MODEL, "answer": answer[:4000]}
    except Exception as exc:  # network/config errors are reported, never retried silently
        return {"ok": False, "error": f"External lookup failed ({type(exc).__name__})."}
