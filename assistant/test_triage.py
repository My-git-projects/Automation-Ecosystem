"""Slice-1 triage tests (no Ollama, no network). Run: python -m unittest test_triage"""
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import triage


class TriageTest(unittest.TestCase):
    def test_redact(self):
        self.assertNotIn("hunter2", triage.redact("password=hunter2"))
        self.assertNotIn("abc123", triage.redact("Authorization: Bearer abc123"))

    def test_scope_guard(self):
        res = triage.triage_failures("pulse-admin-press2india")
        self.assertFalse(res["ok"])

    def test_bundle_redacts_inputs(self):
        b = triage.evidence_bundle({"runId": "r1", "case": {
            "caseId": "C1", "name": "n", "status": "failed",
            "error": {"message": "password=x"}, "inputs": {"phone": "123", "qty": 2}}})
        self.assertEqual(b["inputs"]["phone"], "[REDACTED]")
        self.assertEqual(b["inputs"]["qty"], 2)
        self.assertNotIn("password=x", b["error"])

    def test_fingerprint_stable(self):
        c = {"caseId": "C1", "error": {"message": "timeout 3000ms"}}
        self.assertEqual(triage.fingerprint(c), triage.fingerprint(dict(c)))

    def test_classify_fallback_without_ollama(self):
        with mock.patch.object(triage.httpx, "post", side_effect=RuntimeError("down")):
            v = triage.classify({"caseId": "C1"})
        self.assertEqual(v["classification"], "unknown")

    def test_cache_roundtrip(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "cache.json"
            with mock.patch.object(triage, "CACHE_PATH", p):
                triage._save_cache({"k": {"classification": "script"}})
                self.assertEqual(triage._cache()["k"]["classification"], "script")


class HealFlowTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        (self.root / "tests").mkdir()
        (self.root / "tests" / "a.spec.ts").write_text("const x = 1;\n", encoding="utf-8")
        self._orig = triage.TESTS_DIR
        triage.TESTS_DIR = self.root / "tests"

    def tearDown(self):
        triage.TESTS_DIR = self._orig
        self._tmp.cleanup()

    def test_inspect_bounds(self):
        self.assertTrue(triage.inspect_script("a.spec.ts")["ok"])
        self.assertFalse(triage.inspect_script("../evil.txt")["ok"])

    def test_apply_requires_permission(self):
        r = triage.apply_healing_patch("a.spec.ts", "const x = 1;", "const x = 2;")
        self.assertTrue(r.get("confirmation_required"))
        self.assertIn("const x = 1;", (self.root / "tests" / "a.spec.ts").read_text())

    def test_apply_exactly_once(self):
        r = triage.apply_healing_patch("a.spec.ts", "const x = 1;", "const x = 2;", permitted=True)
        self.assertTrue(r["applied"])
        self.assertIn("const x = 2;", (self.root / "tests" / "a.spec.ts").read_text())
        r2 = triage.apply_healing_patch("a.spec.ts", "missing", "y", permitted=True)
        self.assertFalse(r2["ok"])


class FormatterTest(unittest.TestCase):
    def test_triage_screen_prompts(self):
        import server
        out = server.fmt_triage({"ok": True, "project": "local-sandbox", "model": "qwen-debug:latest",
                                 "templateVersion": "triage-v1", "failedCases": [
                                     {"classification": "script", "confidence": "high", "caseId": "C1",
                                      "runId": "r1", "summary": "bad locator", "likelyCauses": ["selector"]}]})
        self.assertIn("inspect the script", out)
        self.assertIn("healing patch", out)


if __name__ == "__main__":
    unittest.main()
