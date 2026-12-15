"""Phase 6.13: failure-screenshot plumbing (bundle paths + contained file endpoint)."""
import unittest

import triage


class EvidenceBundleAttachmentsTest(unittest.TestCase):
    def test_dict_attachment_path_preserved(self):
        entry = {"runId": "r1", "case": {"caseId": "c1", "inputs": {}, "error": {"message": "x"},
                                         "attachments": [{"name": "screenshot", "path": "test-results/a/shot.png",
                                                          "contentType": "image/png"},
                                                         "trace.zip"]}}
        atts = triage.evidence_bundle(entry)["attachments"]
        self.assertEqual(atts[0]["path"], "test-results/a/shot.png")
        self.assertEqual(atts[0]["contentType"], "image/png")
        self.assertEqual(atts[1]["name"], "trace.zip")
        self.assertIsNone(atts[1]["path"])


class EvidenceFileEndpointTest(unittest.TestCase):
    def test_outside_allowed_dirs_refused(self):
        from fastapi.testclient import TestClient
        import server
        client = TestClient(server.app)
        h = {"X-Assistant-Token": server.AUTH_TOKEN}
        for bad in ("assistant/server.py", "../HANDOFF.md", "shared-state/session.json",
                    "test-results/../../secret.png"):
            r = client.get("/api/evidence/file", params={"path": bad}, headers=h)
            self.assertEqual(r.status_code, 404, bad)

    def test_missing_image_404(self):
        from fastapi.testclient import TestClient
        import server
        client = TestClient(server.app)
        h = {"X-Assistant-Token": server.AUTH_TOKEN}
        r = client.get("/api/evidence/file", params={"path": "test-results/nope/missing.png"}, headers=h)
        self.assertEqual(r.status_code, 404)


if __name__ == "__main__":
    unittest.main()
