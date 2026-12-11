"""Phase 6.11: healer patch rollback (stored git diff + server confirmation gate)."""
import unittest
from unittest.mock import patch

import server
import triage


class RollbackRequestModelTest(unittest.TestCase):
    def test_rollback_request_defaults_unconfirmed(self):
        req = server.RollbackRequest(patch_id="patch-x")
        self.assertFalse(req.confirmed)


class RollbackPatchTest(unittest.TestCase):
    def test_unknown_patch_refused(self):
        res = triage.rollback_patch("patch-deadbeef")
        self.assertFalse(res["ok"])
        self.assertTrue(any(x in res["error"] for x in ("Unknown patch","Invalid patch id","No healing patch history")))

    def test_record_patch_writes_diff_and_history(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            with patch.object(triage, "HEALER_DIR", d / "healer"), \
                 patch.object(triage, "HEALER_HISTORY", d / "healer-history.json"):
                rec = triage._record_patch("tests/x.spec.ts", "old-line\n", "new-line\n", "patch-abcd1234")
                self.assertTrue((d / "healer" / "patch-abcd1234.patch").exists())
                self.assertIn("patchSha256", rec)
                # already-rolled-back guard: mark then refuse
                import json
                hist = json.loads((d / "healer-history.json").read_text(encoding="utf-8"))
                hist[0]["rolledBack"] = True
                (d / "healer-history.json").write_text(json.dumps(hist), encoding="utf-8")
                res2 = triage.rollback_patch("patch-abcd1234")
                # traversal-style ids are refused before any lookup
                self.assertFalse(triage.rollback_patch("../../etc/passwd")["ok"])
                self.assertFalse(res2["ok"])
                self.assertIn("already rolled back", res2["error"])


class VerifyPatchTest(unittest.TestCase):
    """Phase 6.12: single-spec verification re-run gating (live run covered manually)."""

    def test_invalid_id_refused(self):
        self.assertFalse(triage.verify_patch("../../etc/passwd")["ok"])

    def test_unknown_patch_refused(self):
        res = triage.verify_patch("patch-deadbeef")
        self.assertFalse(res["ok"])
        self.assertTrue(any(x in res["error"] for x in ("Unknown patch","No healing patch history")))

    def test_verify_request_defaults_unconfirmed(self):
        req = server.VerifyRequest(patch_id="patch-deadbeef")
        self.assertFalse(req.confirmed)


if __name__ == "__main__":
    unittest.main()
