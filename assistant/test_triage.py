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


if __name__ == "__main__":
    unittest.main()
