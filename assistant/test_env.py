"""Phase 6.19: Staging/Production env toggle (Production locks healing mutations)."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("ASSISTANT_TOKEN", "test-token-phase614")

import server  # noqa: E402
import triage  # noqa: E402

H = {"X-Assistant-Token": server.AUTH_TOKEN}


class EnvEndpointsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        cls._tmp = tempfile.TemporaryDirectory()
        cls._path = Path(cls._tmp.name) / "assistant-env.json"
        cls._p1 = patch.object(server, "ENV_PATH", cls._path)
        cls._p2 = patch.object(triage, "ENV_PATH", cls._path)
        cls._p1.start(); cls._p2.start()
        cls.client = TestClient(server.app, raise_server_exceptions=False)

    @classmethod
    def tearDownClass(cls):
        cls._p2.stop(); cls._p1.stop(); cls._tmp.cleanup()

    def setUp(self):
        self._path.unlink(missing_ok=True)

    def test_default_is_staging(self):
        r = self.client.get("/api/env", headers=H)
        self.assertEqual(r.json()["env"], "staging")

    def test_env_requires_token(self):
        self.assertEqual(self.client.get("/api/env").status_code, 401)
        self.assertEqual(self.client.put("/api/env", json={"env": "production"}).status_code, 401)

    def test_switch_to_production_persists(self):
        r = self.client.put("/api/env", json={"env": "production"}, headers=H)
        self.assertEqual(r.json()["env"], "production")
        self.assertEqual(self.client.get("/api/env", headers=H).json()["env"], "production")

    def test_invalid_env_rejected(self):
        r = self.client.put("/api/env", json={"env": "qa"}, headers=H)
        self.assertFalse(r.json()["ok"])
        self.assertEqual(self.client.get("/api/env", headers=H).json()["env"], "staging")


class ProductionLockTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls._path = Path(cls._tmp.name) / "assistant-env.json"
        cls._p = patch.object(triage, "ENV_PATH", cls._path)
        cls._p.start()

    @classmethod
    def tearDownClass(cls):
        cls._p.stop(); cls._tmp.cleanup()

    def setUp(self):
        self._path.unlink(missing_ok=True)

    def test_apply_refused_in_production(self):
        triage.set_env("production")
        r = triage.apply_healing_patch("tests/x.spec.ts", "a", "b", permitted=True)
        self.assertFalse(r["ok"])
        self.assertIn("Production", r["error"])

    def test_rollback_refused_in_production(self):
        triage.set_env("production")
        r = triage.rollback_patch("patch-deadbeef")
        self.assertFalse(r["ok"])
        self.assertIn("Production", r["error"])

    def test_verify_refused_in_production(self):
        triage.set_env("production")
        r = triage.verify_patch("patch-deadbeef")
        self.assertFalse(r["ok"])
        self.assertIn("Production", r["error"])

    def test_staging_allows_gates_to_proceed(self):
        triage.set_env("staging")
        # permission gate reached (not env-locked)
        r = triage.apply_healing_patch("tests/x.spec.ts", "a", "b", permitted=False)
        self.assertTrue(r.get("confirmation_required"))


if __name__ == "__main__":
    unittest.main()
