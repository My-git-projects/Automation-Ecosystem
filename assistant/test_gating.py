"""Slice-5 voice-command coverage audit tests (no LLM/network).

Covers: MUTATING_TOOLS completeness, registry/schemas consistency,
apply_healing_patch permission gate, search_web opt-in gate, and the
inspect_script tests/ scope guard.

Phase 6.1 hardening: confirmation gating applies to ALL inputs (text,
voice, quick action), and the server — not the model — injects
permitted/opt_in only for confirmed tools.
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

    # ---- phase 6.1 hardening ----
    def test_confirm_tools_set(self):
        self.assertEqual(
            server.CONFIRM_TOOLS,
            {"run_test_suite", "append_note", "apply_healing_patch", "search_web"},
        )

    def test_confirmation_needed_unconfirmed(self):
        for name in server.CONFIRM_TOOLS:
            self.assertTrue(server.confirmation_needed(name, []), name)
            self.assertTrue(server.confirmation_needed(name, ["other"]), name)

    def test_confirmation_needed_after_confirm(self):
        for name in server.CONFIRM_TOOLS:
            self.assertFalse(server.confirmation_needed(name, [name]), name)

    def test_readonly_tools_never_gated(self):
        for name in ("triage_failures", "lookup_faq", "parse_latest_report"):
            self.assertFalse(server.confirmation_needed(name, []), name)

    def test_server_injects_permitted_only_via_helper(self):
        out = server.with_confirmed_args(
            "apply_healing_patch", {"path": "tests/x.spec.ts", "old": "a", "new": "b", "permitted": False}
        )
        self.assertIs(out["permitted"], True)
        out2 = server.with_confirmed_args("search_web", {"query": "q", "opt_in": False})
        self.assertIs(out2["opt_in"], True)
        # Non-gated tools pass through unchanged.
        out3 = server.with_confirmed_args("lookup_faq", {"query": "q"})
        self.assertEqual(out3, {"query": "q"})

    def test_assistant_never_binds_forbidden_ports(self):
        # Phase 6.9: ports 8765/8766 must never be occupied by the assistant.
        self.assertEqual(server.FORBIDDEN_PORTS, {8765, 8766})
        self.assertNotIn(server.PORT, server.FORBIDDEN_PORTS)

    def test_model_supplied_permission_does_not_bypass_gate(self):
        # A model setting permitted/opt_in itself must still be gated:
        # confirmation_needed depends only on the confirmed set.
        self.assertTrue(server.confirmation_needed("apply_healing_patch", []))
        self.assertTrue(server.confirmation_needed("search_web", []))


if __name__ == "__main__":
    unittest.main()
