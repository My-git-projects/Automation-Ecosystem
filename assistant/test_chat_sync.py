"""Phase 6.18: server-side chat history sync endpoints (token-authenticated)."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("ASSISTANT_TOKEN", "test-token-phase614")

import server  # noqa: E402

H = {"X-Assistant-Token": server.AUTH_TOKEN}


class ChatHistorySyncTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        cls._tmp = tempfile.TemporaryDirectory()
        cls._path = Path(cls._tmp.name) / "chat-history.json"
        cls._patcher = patch.object(server, "CHAT_HISTORY_PATH", cls._path)
        cls._patcher.start()
        cls.client = TestClient(server.app, raise_server_exceptions=False)

    @classmethod
    def tearDownClass(cls):
        cls._patcher.stop()
        cls._tmp.cleanup()

    def test_empty_by_default(self):
        r = self.client.get("/api/chat-history", headers=H)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["chats"], [])

    def test_requires_token(self):
        self.assertEqual(self.client.get("/api/chat-history").status_code, 401)
        self.assertEqual(self.client.put("/api/chat-history", json={"chats": []}).status_code, 401)

    def test_put_then_get_roundtrip(self):
        chats = [{"id": "c1", "title": "T", "messages": [{"role": "user", "content": "hi"}]}]
        r = self.client.put("/api/chat-history", json={"chats": chats}, headers=H)
        self.assertEqual(r.json(), {"ok": True, "count": 1})
        r = self.client.get("/api/chat-history", headers=H)
        self.assertEqual(r.json()["chats"][0]["title"], "T")

    def test_put_rejects_bad_shape(self):
        r = self.client.put("/api/chat-history", json={"nope": 1}, headers=H)
        self.assertFalse(r.json()["ok"])


if __name__ == "__main__":
    unittest.main()
