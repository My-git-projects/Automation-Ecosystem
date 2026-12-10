"""Skill registry for the assistant (Phase 6.0, slice 1).

Each skill declares its trigger, allowed tools, and whether it is read-only
or mutating. Mutating skills/tools are gated by explicit user confirmation
in the server (confirmed_voice_tools pattern); nothing here auto-applies.
"""
from __future__ import annotations

from typing import Any, Dict, List

# name -> skill definition. Tool names must exist in tools.TOOL_NAMES.
SKILLS: Dict[str, Dict[str, Any]] = {
    "ai-triage": {
        "description": "Classify failed cases as script or runtime issues from redacted run evidence.",
        "trigger": "User asks to triage failures, explain a failed run, or inspect a failing script.",
        "tools": ["triage_failures"],
        "mutating": False,
        "model": "qwen-debug:latest",  # investigation only; qwen-coder is fix-diff only
    },
    "healer": {
        "description": "Apply a permitted healing patch to test code only (wraps qa-self-heal-patcher).",
        "trigger": "Triage found a script issue AND the user explicitly permitted the patch.",
        "tools": ["apply_healing_patch"],  # added in a later slice; gated by confirmation
        "mutating": True,
        "model": "qwen-coder:latest",
    },
    "faq-lookup": {
        "description": "Answer FAQs deterministically from versioned templates (no LLM call).",
        "trigger": "User asks a how-to/FAQ question about this ecosystem.",
        "tools": ["lookup_faq"],
        "mutating": False,
        "model": None,
    },
    "home-server-guidance": {
        "description": "Guide on home-server usage from its docs (deterministic).",
        "trigger": "User asks about home-server setup, files, users, or Wi-Fi.",
        "tools": ["home_server_guidance"],
        "mutating": False,
        "model": None,
    },
    "web-search-query": {
        "description": "Answer current-information queries via the opt-in Parallel MCP web search route.",
        "trigger": "User explicitly asks for a web/current-information lookup.",
        "tools": ["search_web"],  # explicit per-query opt-in only (Parallel MCP; off by default)
        "mutating": False,
        "model": None,
    },
}


def list_skills() -> List[Dict[str, Any]]:
    return [{"name": name, **spec} for name, spec in sorted(SKILLS.items())]


def skill_tools(name: str) -> List[str]:
    spec = SKILLS.get(name)
    return list(spec["tools"]) if spec else []
