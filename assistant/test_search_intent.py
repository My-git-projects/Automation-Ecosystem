"""Phase 6.30: realtime/general queries must trigger tool intent (web search)."""
import unittest

import server


class SearchIntentTest(unittest.TestCase):
    def test_weather_query_matches_tool_intent(self):
        self.assertTrue(server.TOOL_INTENT_RE.search("how is the weather today in mira road mumbai?"))

    def test_current_time_and_news_match(self):
        self.assertTrue(server.TOOL_INTENT_RE.search("what is the current time in tokyo?"))
        self.assertTrue(server.TOOL_INTENT_RE.search("who won the match today?"))

    def test_plain_local_chat_not_forced(self):
        self.assertFalse(server.TOOL_INTENT_RE.search("write a haiku about autumn leaves"))


if __name__ == "__main__":
    unittest.main()
