"""Slice-3 knowledge tests (deterministic, no LLM). Run: python -m unittest test_knowledge"""
import unittest

import knowledge


class KnowledgeTest(unittest.TestCase):
    def test_faq_pulse(self):
        r = knowledge.lookup_faq("How do I run the Pulse Admin tests?")
        self.assertTrue(r["matches"])
        self.assertIn("pulse-admin", r["matches"][0]["answer"])

    def test_faq_miss(self):
        r = knowledge.lookup_faq("zzzqqq unrelated gibberish xyzzy")
        self.assertEqual(r["matches"], [])

    def test_home_server_from_readme(self):
        r = knowledge.home_server_guidance("How do I install on the Centrino Debian?")
        self.assertEqual(r["source"], "home-server/README.md")
        self.assertTrue(r["matches"])
        joined = " ".join(m["answer"] for m in r["matches"]).lower()
        self.assertTrue("debian" in joined or "centrino" in joined or "install" in joined)


if __name__ == "__main__":
    unittest.main()
