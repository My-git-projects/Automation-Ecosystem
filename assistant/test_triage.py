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
        res = triage.triage_failures("not-a-real-project")
        self.assertFalse(res["ok"])
        self.assertIn("local-sandbox", res["allowed"])

    def test_redact_email(self):
        self.assertNotIn("user@example.com", triage.redact("mail user@example.com now"))

    def test_bundle_redacts_sensitive_values(self):
        b = triage.evidence_bundle({"runId": "r1", "case": {
            "caseId": "C1", "name": "n", "status": "failed",
            "error": {"message": "user bob@example.com failed"},
            "inputs": {"contact": "bob@example.com", "note": "password=hunter2", "qty": 3}}})
        self.assertEqual(b["inputs"]["contact"], "[REDACTED]")
        self.assertEqual(b["inputs"]["note"], "[REDACTED]")
        self.assertEqual(b["inputs"]["qty"], 3)
        self.assertNotIn("bob@example.com", b["error"])

    def test_bundle_redacts_inputs(self):
        b = triage.evidence_bundle({"runId": "r1", "case": {
            "caseId": "C1", "name": "n", "status": "failed",
            "error": {"message": "password=x"}, "inputs": {"phone": "123", "qty": 2}}})
        self.assertEqual(b["inputs"]["phone"], "[REDACTED]")
        self.assertEqual(b["inputs"]["qty"], 2)
        self.assertNotIn("password=x", b["error"])

    def test_fingerprint_matches_across_sources(self):
        # Phase 6.8: same failure from phase3 runs and latest-run must collide
        # into one fingerprint despite different caseId shapes.
        msg = "Error: expect(locator).toBeVisible() failed Locator: getByRole('heading') Timeout: 5000ms"
        phase3 = {"caseId": "chromium-web-functional-evidence-check-spec-ts-evidence-check-deliberate-failure-b0019f",
                  "name": "evidence check: deliberate failure captures a screenshot",
                  "error": {"message": msg}}
        latest = {"caseId": "evidence-check-spec-ts-evidence-check-deliberate-failure",
                  "name": "evidence check: deliberate failure captures a screenshot",
                  "error": {"message": msg}}
        self.assertEqual(triage.fingerprint(phase3), triage.fingerprint(latest))

    def test_failure_stats_healed_detection(self):
        # Phase 6.10: case fails in run1, passes in run2 -> healed; B still failing.
        import json as _json
        import tempfile
        from pathlib import Path as _P
        with tempfile.TemporaryDirectory() as d:
            runs = _P(d)
            (runs / "run-1.json").write_text(_json.dumps({
                "runId": "run-1", "projectId": "automation-ecosystem", "startedAt": "2026-01-01T00:00:00Z",
                "summary": {"failed": 2},
                "cases": [{"name": "case A", "status": "failed"}, {"name": "case B", "status": "failed"}]}), encoding="utf-8")
            (runs / "run-2.json").write_text(_json.dumps({
                "runId": "run-2", "projectId": "automation-ecosystem", "startedAt": "2026-01-02T00:00:00Z",
                "summary": {"failed": 1},
                "cases": [{"name": "case A", "status": "passed"}, {"name": "case B", "status": "failed"}]}), encoding="utf-8")
            orig = triage.RUNS_DIR
            triage.RUNS_DIR = runs
            try:
                stats = triage.failure_stats("automation-ecosystem", [
                    {"classification": "script", "fromCache": True},
                    {"classification": "runtime", "fromCache": False}])
            finally:
                triage.RUNS_DIR = orig
        self.assertEqual(stats["classificationCounts"], {"script": 1, "runtime": 1, "unknown": 0})
        self.assertEqual(stats["cacheHits"], 1)
        self.assertEqual(stats["healedCount"], 1)
        self.assertEqual(stats["healed"][0]["name"], "case A")
        self.assertEqual(stats["stillFailing"], ["case B"])
        self.assertEqual(len(stats["trend"]), 2)

    def test_fingerprint_ignores_ansi_escapes(self):
        # Phase 6.10: latest-run messages carry ANSI codes; phase3 ingest
        # strips them. Same failure must still collide.
        plain = {"caseId": "a", "name": "t", "error": {"message": "Error: expect(locator).toBeVisible() failed"}}
        ansi = {"caseId": "b", "name": "t", "error": {"message": "Error: \x1b[2mexpect(\x1b[22mlocator\x1b[39m).toBeVisible() failed"}}
        self.assertEqual(triage.fingerprint(plain), triage.fingerprint(ansi))

    def test_fingerprint_differs_for_different_titles(self):
        msg = "element(s) not found"
        a = {"caseId": "x1", "name": "first check", "error": {"message": msg}}
        b = {"caseId": "x2", "name": "second check", "error": {"message": msg}}
        self.assertNotEqual(triage.fingerprint(a), triage.fingerprint(b))

    def test_fingerprint_stable(self):
        c = {"caseId": "C1", "error": {"message": "timeout 3000ms"}}
        self.assertEqual(triage.fingerprint(c), triage.fingerprint(dict(c)))

    def test_classify_fallback_without_ollama(self):
        with mock.patch.object(triage.httpx, "post", side_effect=RuntimeError("down")):
            v = triage.classify({"caseId": "C1"})
        self.assertEqual(v["classification"], "unknown")

    def test_classify_sends_think_false_and_cap(self):
        fake = mock.Mock()
        fake.raise_for_status = lambda: None
        fake.json = lambda: {"message": {"content": '{"classification":"runtime","confidence":"high","summary":"s"}'}}
        with mock.patch.object(triage.httpx, "post", return_value=fake) as post:
            v = triage.classify({"caseId": "C1"})
        self.assertEqual(v["classification"], "runtime")
        payload = post.call_args.kwargs["json"]
        self.assertIs(payload["think"], False)
        self.assertEqual(payload["options"]["num_predict"], 768)

    def test_salvage_malformed_verdict(self):
        # Real malformed reply shape seen live in phase 6.6 (unclosed likelyCauses array).
        bad = ('{"classification":"script","confidence":"medium","summary":"locator not found",'
               '"evidence":["element(s) not found","Timeout: 5000ms"],'
               '"likelyCauses":["wrong accessible name","Incorrect locator strategy",'
               '"nextChecks":["Verify actual DOM elements"]}')
        v = triage._salvage_verdict(bad)
        self.assertEqual(v["classification"], "script")
        self.assertEqual(v["summary"], "locator not found")
        self.assertIn("Timeout: 5000ms", v["evidence"])
        self.assertIn("wrong accessible name", v["likelyCauses"])
        self.assertIn("Verify actual DOM elements", v["nextChecks"])
        self.assertEqual(triage._salvage_verdict("nothing here"), {})

    def test_classify_recovers_malformed_json(self):
        fake = mock.Mock()
        fake.raise_for_status = lambda: None
        fake.json = lambda: {"message": {"content":
            '{"classification":"runtime","confidence":"high","summary":"app down",'
            '"evidence":["500"],"likelyCauses":["deploy","nextChecks":["check logs"]}'}}
        with mock.patch.object(triage.httpx, "post", return_value=fake):
            v = triage.classify({"caseId": "C1"})
        self.assertEqual(v["classification"], "runtime")
        self.assertNotIn("_transient", v)

    def test_extract_json_object_tolerates_prose(self):
        out = triage._extract_json_object('Here is the verdict: {"classification":"script"} hope that helps')
        self.assertEqual(out["classification"], "script")
        self.assertEqual(triage._extract_json_object("no json here"), {})
        self.assertEqual(triage._extract_json_object('{"broken": '), {})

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
        self._orig_healer = (triage.HEALER_DIR, triage.HEALER_HISTORY)
        triage.TESTS_DIR = self.root / "tests"
        triage.HEALER_DIR = self.root / "healer"
        triage.HEALER_HISTORY = self.root / "healer-history.json"

    def tearDown(self):
        triage.TESTS_DIR = self._orig
        triage.HEALER_DIR, triage.HEALER_HISTORY = self._orig_healer
        self._tmp.cleanup()

    def test_inspect_bounds(self):
        self.assertTrue(triage.inspect_script("a.spec.ts")["ok"])
        self.assertFalse(triage.inspect_script("../evil.txt")["ok"])

    def test_apply_requires_permission(self):
        r = triage.apply_healing_patch("a.spec.ts", "const x = 1;", "const x = 2;")
        self.assertTrue(r.get("confirmation_required"))
        self.assertIn("const x = 1;", (self.root / "tests" / "a.spec.ts").read_text())

    def test_apply_rejects_noop(self):
        r = triage.apply_healing_patch("a.spec.ts", "const x = 1;", "const x = 1;", permitted=True)
        self.assertFalse(r["ok"])
        self.assertIn("identical", r["error"])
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

    def test_triage_screen_groups_and_details(self):
        import server
        case = {"classification": "runtime", "confidence": "high", "caseId": "ORD-09",
                "runId": "r1", "fingerprint": "fp1", "summary": "shift still open",
                "evidence": ["error mentions Shift Closure", "second evidence"],
                "likelyCauses": ["previous day not closed"],
                "nextChecks": ["close shift in UI", "rerun"]}
        dup = {**case, "runId": "r2"}
        unknown = {"classification": "unknown", "confidence": "low", "caseId": "X1",
                   "runId": "r3", "fingerprint": "fp2",
                   "summary": "Investigation unavailable (ReadTimeout)."}
        out = server.fmt_triage({"ok": True, "project": "pulse-admin-press2india",
                                 "model": "qwen-debug:latest", "templateVersion": "triage-v1",
                                 "failedCases": [case, dup, unknown]})
        self.assertIn("3 failed case(s) in 2 distinct failure(s)", out)
        self.assertIn("×2 runs", out)
        self.assertIn("evidence: error mentions Shift Closure", out)
        self.assertIn("next: close shift in UI", out)
        self.assertIn("retry **AI Triage**", out)
        # Duplicate case rendered once.
        self.assertEqual(out.count("`ORD-09`"), 1)


class ScopeWideningTest(unittest.TestCase):
    """Phase 6.2: triage scope widened beyond local-sandbox."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self._orig_runs, self._orig_cache = triage.RUNS_DIR, triage.CACHE_PATH
        triage.RUNS_DIR = root / "runs"
        triage.RUNS_DIR.mkdir()
        triage.CACHE_PATH = root / "cache.json"
        run = {"runId": "run-1", "projectId": "pulse-admin-press2india", "cases": [
            {"caseId": "ORD-09", "name": "order flow", "status": "failed",
             "error": {"message": "shift still open for bob@example.com"},
             "inputs": {"email": "bob@example.com", "qty": 1}},
            {"caseId": "ORD-10", "name": "ok case", "status": "passed",
             "error": {"message": ""}, "inputs": {}},
        ]}
        (triage.RUNS_DIR / "run-1.json").write_text(__import__("json").dumps(run), encoding="utf-8")

    def tearDown(self):
        triage.RUNS_DIR, triage.CACHE_PATH = self._orig_runs, self._orig_cache
        self._tmp.cleanup()

    def test_allowed_projects_include_pulse(self):
        self.assertIn("pulse-admin-press2india", triage.ALLOWED_PROJECTS)
        self.assertIn("automation-ecosystem", triage.ALLOWED_PROJECTS)
        self.assertIn("local-sandbox", triage.ALLOWED_PROJECTS)

    def test_load_failed_cases_pulse(self):
        cases = triage.load_failed_cases("pulse-admin-press2india")
        self.assertEqual(len(cases), 1)
        self.assertEqual(cases[0]["case"]["caseId"], "ORD-09")

    def test_bundle_string_attachments(self):
        b = triage.evidence_bundle({"runId": "r1", "case": {
            "caseId": "C9", "name": "n", "status": "failed",
            "error": {"message": "boom"}, "inputs": {},
            "attachments": ["shot.png", {"name": "log.txt"}]}})
        self.assertEqual([a["name"] for a in b["attachments"]], ["shot.png", "log.txt"])

    def test_transient_verdict_not_cached_and_stale_evicted(self):
        transient = {"classification": "unknown", "confidence": "low", "_transient": True,
                     "summary": "Investigation unavailable (ReadTimeout).",
                     "evidence": [], "likelyCauses": [], "nextChecks": []}
        with mock.patch.object(triage, "classify", return_value=dict(transient)):
            res = triage.triage_failures("pulse-admin-press2india")
        self.assertTrue(res["ok"])
        fp = res["failedCases"][0]["fingerprint"]
        self.assertNotIn("_transient", res["failedCases"][0])
        self.assertNotIn(fp, triage._cache())
        # Pre-seeded stale transient entry must be evicted and reclassified.
        triage._save_cache({fp: {"classification": "unknown", "confidence": "low",
                                 "summary": "Investigation unavailable (ReadTimeout).",
                                 "evidence": [], "likelyCauses": [], "nextChecks": []}})
        good = {"classification": "runtime", "confidence": "high", "summary": "env",
                "evidence": [], "likelyCauses": [], "nextChecks": []}
        with mock.patch.object(triage, "classify", return_value=good):
            res2 = triage.triage_failures("pulse-admin-press2india")
        self.assertEqual(res2["failedCases"][0]["classification"], "runtime")
        self.assertFalse(res2["failedCases"][0]["fromCache"])

    def test_triage_pulse_with_mocked_classify(self):
        verdict = {"classification": "runtime", "confidence": "medium",
                   "summary": "shift open", "evidence": [], "likelyCauses": [], "nextChecks": []}
        with mock.patch.object(triage, "classify", return_value=verdict) as cls:
            res = triage.triage_failures("pulse-admin-press2india")
        self.assertTrue(res["ok"])
        self.assertEqual(res["failedCases"][0]["classification"], "runtime")
        # The bundle handed to the model must be redacted.
        bundle = cls.call_args.args[0]
        self.assertNotIn("bob@example.com", str(bundle))
        self.assertEqual(bundle["inputs"]["email"], "[REDACTED]")


class LatestRunTest(unittest.TestCase):
    """Phase 6.7: ad-hoc failures from reports/latest-run.json reach triage."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self._orig_latest = triage.LATEST_RUN_PATH
        self._orig_runs, self._orig_cache = triage.RUNS_DIR, triage.CACHE_PATH
        triage.LATEST_RUN_PATH = root / "latest-run.json"
        triage.RUNS_DIR = root / "runs"
        triage.RUNS_DIR.mkdir()
        triage.CACHE_PATH = root / "cache.json"
        report = {"stats": {"startTime": "2026-12-11T00:00:00.000Z"}, "suites": [
            {"file": "tests/web-functional/tmp-fail.spec.ts", "specs": [
                {"title": "broken heading check", "tests": [
                    {"status": "unexpected", "results": [
                        {"status": "failed",
                         "error": {"message": "Locator not found for bob@example.com"}}]},
                    {"status": "expected", "results": [{"status": "passed"}]},
                ]},
            ]},
        ]}
        triage.LATEST_RUN_PATH.write_text(__import__("json").dumps(report), encoding="utf-8")

    def tearDown(self):
        triage.LATEST_RUN_PATH = self._orig_latest
        triage.RUNS_DIR, triage.CACHE_PATH = self._orig_runs, self._orig_cache
        self._tmp.cleanup()

    def test_loads_failed_from_latest(self):
        cases = triage.load_latest_failed_cases()
        self.assertEqual(len(cases), 1)
        self.assertEqual(cases[0]["case"]["status"], "failed")
        self.assertIn("not found", cases[0]["case"]["error"]["message"])
        self.assertTrue(cases[0]["runId"].startswith("latest:"))

    def test_latest_only_for_generic_project(self):
        self.assertEqual(triage.load_latest_failed_cases("pulse-admin-press2india"), [])

    def test_triage_includes_latest_with_redaction(self):
        verdict = {"classification": "script", "confidence": "high", "summary": "bad locator",
                   "evidence": [], "likelyCauses": [], "nextChecks": []}
        with mock.patch.object(triage, "classify", return_value=verdict) as cls:
            res = triage.triage_failures("automation-ecosystem")
        self.assertTrue(res["ok"])
        self.assertEqual(len(res["failedCases"]), 1)
        bundle = cls.call_args.args[0]
        self.assertNotIn("bob@example.com", bundle["error"])


if __name__ == "__main__":
    unittest.main()
