"""Slice-4 opt-in external route tests (no network). Run: python -m unittest test_websearch"""
import unittest
from unittest import mock

import websearch


class WebSearchTest(unittest.TestCase):
    def test_refused_without_opt_in(self):
        r = websearch.search_web("latest news", opt_in=False)
        self.assertTrue(r.get("confirmation_required"))
        self.assertIn("preview", r)
        self.assertIn("latest news", r["preview"]["payloadPreview"]["query"])

    def test_preview_redacts(self):
        p = websearch.preview("password=hunter2 hi")
        self.assertNotIn("hunter2", p["payloadPreview"]["query"])
        self.assertIn("password=[REDACTED]", p["payloadPreview"]["query"])

    def test_redact(self):
        self.assertEqual(websearch.redact("token=abc x"), "token=[REDACTED] x")

    def test_happy_path(self):
        captured = []

        async def fake_search(q):
            captured.append(q)
            return {"ok": True, "provider": "parallel-mcp", "answer": "web answer"}

        with mock.patch.object(websearch, "_mcp_search", fake_search):
            r = websearch.search_web("latest news", opt_in=True)
        self.assertTrue(r["ok"])
        self.assertEqual(r["answer"], "web answer")
        self.assertEqual(captured, ["latest news"])

    def test_redaction_before_send(self):
        captured = []

        async def fake_search(q):
            captured.append(q)
            return {"ok": True, "provider": "parallel-mcp", "answer": "x"}

        with mock.patch.object(websearch, "_mcp_search", fake_search):
            websearch.search_web("password=hunter2 latest news", opt_in=True)
        self.assertNotIn("hunter2", captured[0])
        self.assertIn("password=[REDACTED]", captured[0])

    def test_failure(self):
        async def boom(q):
            raise RuntimeError("boom")

        with mock.patch.object(websearch, "_mcp_search", boom):
            r = websearch.search_web("q", opt_in=True)
        self.assertFalse(r["ok"])
        self.assertIn("External lookup failed", r["error"])

    def test_parse_answer_structured(self):
        payload = '{"search_id": "s1", "results": [{"url": "https://x", "title": "T", "excerpts": ["e"]}]}'
        r = websearch._parse_answer(payload)
        self.assertEqual(r["searchId"], "s1")
        self.assertEqual(r["results"][0]["url"], "https://x")

    def test_parse_answer_text(self):
        r = websearch._parse_answer("plain text")
        self.assertEqual(r["answer"], "plain text")

    def test_bound_result_caps(self):
        payload = ('{"search_id": "s1", "results": ['
                    '{"url": "' + "u" * 600 + '", "title": "' + "t" * 300 + '", '
                    '"excerpts": ["' + "e" * 500 + '"]}]}')
        r = websearch._parse_answer(payload)
        r = websearch._bound_result(r)
        self.assertEqual(r["results"][0]["url"], "u" * 500)
        self.assertEqual(r["results"][0]["title"], "t" * 200)
        self.assertEqual(len(r["results"][0]["excerpts"][0]), 300)


if __name__ == "__main__":
    unittest.main()
