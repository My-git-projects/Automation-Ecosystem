"""Phase 6.14: per-launch token auth (bughunter+QA reviewed design).

Transports: X-Assistant-Token header (HTTP), Sec-WebSocket-Protocol (WS).
Public: GET / and minimal GET /api/health. Everything else: 401 without valid token.
"""
import os
import unittest
from unittest.mock import patch

os.environ.setdefault("ASSISTANT_TOKEN", "test-token-phase614")

import server  # noqa: E402
import triage  # noqa: E402

H = {"X-Assistant-Token": server.AUTH_TOKEN}
BAD = {"X-Assistant-Token": "wrong-token"}


classp = None


class PublicPathsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        cls.client = TestClient(server.app, raise_server_exceptions=False)

    def test_root_public(self):
        self.assertEqual(self.client.get("/").status_code, 200)

    def test_health_minimal_public_no_secrets(self):
        r = self.client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertTrue(body["ok"])
        self.assertIn("token_id", body)
        self.assertNotIn("branch", body)  # detail behind auth
        self.assertNotIn(server.AUTH_TOKEN, r.text)

    def test_health_full_with_token(self):
        r = self.client.get("/api/health", headers=H)
        self.assertEqual(r.status_code, 200)
        self.assertIn("branch", r.json())

    def test_foreign_host_refused_421(self):
        r = self.client.get("/api/health", headers={**H, "Host": "evil.example.com"})
        self.assertEqual(r.status_code, 421)


class ReadEndpointsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        cls.client = TestClient(server.app, raise_server_exceptions=False)

    def test_reads_require_token(self):
        for path in ("/api/models", "/api/projects", "/api/triage/context", "/upload"):
            self.assertEqual(self.client.get(path).status_code, 401, path)
            self.assertEqual(self.client.get(path, headers=BAD).status_code, 401, path)

    def test_reads_accept_valid(self):
        self.assertEqual(self.client.get("/api/projects", headers=H).status_code, 200)
        r = self.client.get("/api/models", headers=H)
        self.assertIn(r.status_code, (200, 502))  # domain result, not 401

    def test_query_token_not_accepted(self):
        r = self.client.get("/api/projects", params={"token": server.AUTH_TOKEN})
        self.assertEqual(r.status_code, 401)


class MutatingEndpointsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        cls.client = TestClient(server.app, raise_server_exceptions=False)

    def test_chat_unauthenticated_401_no_stream(self):
        body = {"messages": [{"role": "user", "content": "hi"}]}
        r = self.client.post("/api/chat", json=body)
        self.assertEqual(r.status_code, 401)
        self.assertNotIn('"type": "token"', r.text)

    def test_chat_wrong_token_401(self):
        body = {"messages": [{"role": "user", "content": "hi"}]}
        self.assertEqual(self.client.post("/api/chat", json=body, headers=BAD).status_code, 401)

    def test_upload_delete_side_effect_free_when_unauthenticated(self):
        r = self.client.post("/upload?filename=evil.txt", content=b"hello")
        self.assertEqual(r.status_code, 401)
        self.assertNotIn("evil.txt", {e["name"] for e in server.FILES.values()})
        server.FILES["seed1"] = {"id": "seed1", "name": "seed.txt", "kind": "text",
                                 "size_bytes": 1, "text": "x", "notes": ""}
        try:
            self.assertEqual(self.client.delete("/upload/seed1").status_code, 401)
            self.assertIn("seed1", server.FILES)
            self.assertEqual(self.client.delete("/upload/seed1", headers=H).status_code, 200)
            self.assertNotIn("seed1", server.FILES)
        finally:
            server.FILES.pop("seed1", None)

    def test_voice_endpoints_require_token_and_no_side_effects(self):
        with patch.object(server.voice_listener.listener, "start") as start:
            self.assertEqual(self.client.post("/voice/wake", json={"enabled": True}).status_code, 401)
            start.assert_not_called()
        with patch.object(server.voice, "transcribe_bytes") as tr:
            self.assertEqual(self.client.post("/voice/transcribe", content=b"x").status_code, 401)
            tr.assert_not_called()


class HealerEndpointsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        cls.client = TestClient(server.app, raise_server_exceptions=False)

    def test_token_precedes_origin_and_confirm(self):
        with patch.object(triage, "rollback_patch") as rb, patch.object(triage, "verify_patch") as vf:
            r = self.client.post("/api/healer/rollback",
                                 json={"patch_id": "patch-deadbeef", "confirmed": True},
                                 headers={**BAD, "Origin": "http://testserver"})
            self.assertEqual(r.status_code, 401)
            rb.assert_not_called()
            r = self.client.post("/api/healer/verify",
                                 json={"patch_id": "patch-deadbeef", "confirmed": True},
                                 headers={**BAD, "Origin": "http://testserver"})
            self.assertEqual(r.status_code, 401)
            vf.assert_not_called()

    def test_valid_token_foreign_origin_refused(self):
        r = self.client.post("/api/healer/rollback",
                             json={"patch_id": "patch-deadbeef", "confirmed": True},
                             headers={**H, "Origin": "http://evil.example.com"})
        self.assertEqual(r.status_code, 200)
        self.assertFalse(r.json()["ok"])

    def test_valid_token_unconfirmed_gated(self):
        r = self.client.post("/api/healer/rollback",
                             json={"patch_id": "patch-deadbeef", "confirmed": False},
                             headers={**H, "Origin": "http://testserver"})
        self.assertTrue(r.json().get("confirmation_required"))


class WebSocketAuthTest(unittest.TestCase):
    def test_voice_ws_requires_subprotocol_token(self):
        from fastapi.testclient import TestClient
        client = TestClient(server.app, raise_server_exceptions=False)
        with self.assertRaises(Exception):
            with client.websocket_connect("/ws/voice") as ws:
                ws.receive_json()
        with client.websocket_connect("/ws/voice", subprotocols=[server.AUTH_TOKEN]) as ws:
            msg = ws.receive_json()
            self.assertEqual(msg["type"], "voice_status")


class Generic401Test(unittest.TestCase):
    def test_401_body_leaks_no_token(self):
        from fastapi.testclient import TestClient
        client = TestClient(server.app, raise_server_exceptions=False)
        r = client.get("/api/projects", headers=BAD)
        self.assertEqual(r.status_code, 401)
        self.assertNotIn(server.AUTH_TOKEN, r.text)
        self.assertNotIn("wrong-token", r.text)


if __name__ == "__main__":
    unittest.main()
