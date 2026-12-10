"""Slice-5 voice-command coverage audit tests (no LLM/network).

Covers: MUTATING_TOOLS completeness, registry/schemas consistency,
apply_healing_patch permission gate, search_web opt-in gate, and the
inspect_script tests/ scope guard.
"""
import unittest

import server
import tools
import triage
import websearch


class GatingTest(unittest.TestCase):
    def test_mutating_tools_set(self):
        self.assertEqual(
            server.MUTATING_TOOLS, {"run_test_suite", "append_note", "apply_healing_patch"}
        )

    def test_mutating_tools_subset_of_tool_names(self):
        for name in server.MUTATING_TOOLS:
            self.assertIn(name, tools.TOOL_NAMES)

    def test_tool_names_match_specs(self):
        names = [s["function"]["name"] for s in tools.tool_specs()]
        self.assertEqual(sorted(names), sorted(tools.TOOL_NAMES))

    def test_apply_healing_patch_requires_permitted(self):
        r = triage.apply_healing_patch("tests/x.spec.ts", "a", "b")
        self.assertTrue(r.get("confirmation_required"))
        self.assertFalse(r.get("ok"))

    def test_search_web_requires_opt_in(self):
        r = websearch.search_web("latest news")
        self.assertTrue(r.get("confirmation_required"))
        self.assertIn("preview", r)

    def test_inspect_script_scope_guard(self):
        r = triage.inspect_script("../HANDOFF.md")
        self.assertFalse(r.get("ok"))
        self.assertIn("tests/", str(r))


if __name__ == "__main__":
    unittest.main()
