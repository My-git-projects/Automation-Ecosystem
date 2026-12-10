"""Slice-4 opt-in external route tests (no network). Run: python -m unittest test_websearch"""
import unittest
from unittest import mock

import websearch


class WebSearchTest(unittest.TestCase):
    def setUp(self):
        self._orig = (websearch.FREELLM_URL, websearch.FREELLM_KEY)

    def tearDown(self):
        websearch.FREELLM_URL, websearch.FREELLM_KEY = self._orig

    def test_refused_without_opt_in_even_when_configured(self):
        websearch.FREELLM_URL = "https://example.invalid/v1"
        r = websearch.search_web("latest news", opt_in=False)
        self.assertTrue(r.get("confirmation_required"))
        self.assertIn("preview", r)

    def test_refused_when_unconfigured(self):
        websearch.FREELLM_URL = ""
        r = websearch.search_web("latest news", opt_in=True)
        self.assertFalse(r["ok"])
        self.assertIn("not set", r["error"])

    def test_preview_redacts(self):
        p = websearch.preview("password=hunter2 hi")
        self.assertNotIn("hunter2", p["payloadPreview"]["query"])

    def test_happy_path(self):
        websearch.FREELLM_URL = "https://example.invalid/v1"
        fake = mock.Mock()
        fake.raise_for_status = lambda: None
        fake.json = lambda: {"choices": [{"message": {"content": "answer text"}}]}
        with mock.patch.object(websearch.httpx, "post", return_value=fake) as post:
            r = websearch.search_web("q?", opt_in=True)
        self.assertTrue(r["ok"])
        self.assertEqual(r["answer"], "answer text")
        sent = post.call_args.kwargs["json"]
        self.assertEqual(sent["messages"][0]["content"], "q?")


if __name__ == "__main__":
    unittest.main()
