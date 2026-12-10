"""Deterministic knowledge skills (slice 3): FAQ lookup + home-server guidance.

No LLM calls: keyword scoring over versioned JSON entries in knowledge/.
When home-server/README.md changes, its matching sections override the
curated entries (README wins) so guidance cannot drift from the docs.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, List

ROOT = Path(__file__).resolve().parent.parent
KNOWLEDGE_DIR = Path(__file__).resolve().parent / "knowledge"
HS_README = ROOT / "home-server" / "README.md"


def _load(name: str) -> List[Dict[str, Any]]:
    p = KNOWLEDGE_DIR / name
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data.get("entries", [])
    except Exception:
        return []


def _score(query: str, entry: Dict[str, Any]) -> int:
    q = query.lower()
    score = sum(2 for kw in entry.get("keywords", []) if kw.lower() in q)
    score += sum(1 for w in re.findall(r"[a-z0-9]+", q) if w in entry.get("question", "").lower())
    return score


def _lookup(query: str, entries: List[Dict[str, Any]], source: str) -> Dict[str, Any]:
    ranked = sorted((( _score(query, e), e) for e in entries), key=lambda t: -t[0])
    hits = [{"question": e["question"], "answer": e["answer"], "score": s}
            for s, e in ranked[:3] if s > 0]
    return {"ok": True, "source": source, "query": query, "matches": hits,
            "note": "" if hits else "No matching entry; try different wording."}


def lookup_faq(query: str) -> Dict[str, Any]:
    return _lookup(query, _load("faqs.json"), "assistant/knowledge/faqs.json")


def _readme_sections() -> List[Dict[str, Any]]:
    try:
        text = HS_README.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return []
    sections, current = [], None
    for line in text.splitlines():
        if re.match(r"^#{1,3} ", line):
            if current:
                sections.append(current)
            current = {"question": line.lstrip("# ").strip(), "keywords": [],
                       "_lines": []}
            words = re.findall(r"[a-z0-9]+", current["question"].lower())
            current["keywords"] = [w for w in words if len(w) > 3]
        elif current is not None:
            current["_lines"].append(line)
    if current:
        sections.append(current)
    out = []
    for s in sections:
        body = "\n".join(s.pop("_lines")).strip()
        if body:
            s["answer"] = body[:2500]
            out.append(s)
    return out


def home_server_guidance(query: str) -> Dict[str, Any]:
    sections = _readme_sections()
    if sections:
        return _lookup(query, sections, "home-server/README.md")
    return _lookup(query, _load("home-server.json"), "assistant/knowledge/home-server.json")
