"""Unit tests for telegram_bridge (Tatsarbot -> assistant /api/chat).

Transport is faked: no network, no Telegram, no Ollama. Run:
    .venv\\Scripts\\python.exe -m unittest test_telegram_bridge
"""
import json
import tempfile
import unittest
from pathlib import Path

import telegram_bridge as tb

CHAT = 9262652433


class FakeAssistant:
    """Queue of canned results; records every call."""

    def __init__(self, results):
        self.results = list(results)
        self.calls = []

    def __call__(self, messages, confirmed_tools):
        self.calls.append({"messages": list(messages), "confirmed_tools": list(confirmed_tools)})
        return self.results.pop(0) if self.results else {"text": "ok"}


class Recorder:
    def __init__(self):
        self.sent = []    # (chat_id, text) -> message_id
        self.edited = []  # (chat_id, message_id, text)
        self._next = 100

    def send(self, chat_id, text):
        self._next += 1
        self.sent.append((chat_id, text))
        return self._next

    def edit(self, chat_id, message_id, text):
        self.edited.append((chat_id, message_id, text))
        return True


def make_bridge(results, hist_path):
    rec = Recorder()
    fake = FakeAssistant(results)
    return tb.TelegramBridge(rec.send, rec.edit, fake, hist_path), rec, fake


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hist = Path(self.tmp.name) / "history.json"

    def tearDown(self):
        self.tmp.cleanup()

    def test_plain_chat_acks_edits_and_records_history(self):
        bridge, rec, fake = make_bridge([{"text": "hello human"}], self.hist)
        bridge.process(CHAT, "hi there")
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(fake.calls[0]["messages"][-1], {"role": "user", "content": "hi there"})
        self.assertEqual(fake.calls[0]["confirmed_tools"], [])
        # ack sent, ack edited into the final reply
        self.assertEqual(len(rec.sent), 1)
        self.assertIn("thinking", rec.sent[0][1])
        self.assertEqual(rec.edited[0][2], "hello human")
        state = tb.load_state(self.hist)
        msgs = state["histories"][str(CHAT)]
        self.assertEqual(msgs, [
            {"role": "user", "content": "hi there"},
            {"role": "assistant", "content": "hello human"},
        ])

    def test_help_and_new_do_not_call_assistant(self):
        bridge, rec, fake = make_bridge([{"text": "x"}], self.hist)
        bridge.process(CHAT, "/help")
        bridge.process(CHAT, "seed a turn")
        bridge.process(CHAT, "/new")
        self.assertEqual(len(fake.calls), 1)  # only the seed turn
        state = tb.load_state(self.hist)
        self.assertEqual(state["histories"].get(str(CHAT), []), [])
        joined = " ".join(t for _, t in rec.sent)
        self.assertIn("/new", joined)

    def test_unknown_slash_command(self):
        bridge, rec, fake = make_bridge([], self.hist)
        bridge.process(CHAT, "/bogus")
        self.assertEqual(fake.calls, [])
        self.assertIn("Unknown", rec.sent[-1][1])

    def test_confirmation_flow_yes_resends_with_tool(self):
        results = [
            {"confirmation_required": "run_test_suite"},
            {"text": "tests passed"},
        ]
        bridge, rec, fake = make_bridge(results, self.hist)
        bridge.process(CHAT, "run the tests")
        self.assertIn("run_test_suite", rec.edited[-1][2])  # asks for confirmation
        bridge.process(CHAT, "yes")
        self.assertEqual(len(fake.calls), 2)
        self.assertEqual(fake.calls[1]["confirmed_tools"], ["run_test_suite"])
        self.assertEqual(fake.calls[1]["messages"][-1],
                         {"role": "user", "content": "run the tests"})
        self.assertEqual(rec.edited[-1][2], "tests passed")
        state = tb.load_state(self.hist)
        self.assertEqual(state["pending"], {})

    def test_confirmation_flow_no_cancels(self):
        bridge, rec, fake = make_bridge([{"confirmation_required": "search_web"}], self.hist)
        bridge.process(CHAT, "search for cats")
        bridge.process(CHAT, "no")
        self.assertEqual(len(fake.calls), 1)
        self.assertIn("cancel", rec.edited[-1][2].lower())
        self.assertEqual(tb.load_state(self.hist)["pending"], {})

    def test_new_message_clears_pending(self):
        results = [{"confirmation_required": "run_test_suite"}, {"text": "fresh answer"}]
        bridge, rec, fake = make_bridge(results, self.hist)
        bridge.process(CHAT, "run the tests")
        bridge.process(CHAT, "actually, hello")
        self.assertEqual(len(fake.calls), 2)
        self.assertEqual(fake.calls[1]["confirmed_tools"], [])
        self.assertEqual(fake.calls[1]["messages"][-1]["content"], "actually, hello")

    def test_history_cap(self):
        results = [{"text": f"r{i}"} for i in range(30)]
        bridge, rec, fake = make_bridge(results, self.hist)
        for i in range(30):
            bridge.process(CHAT, f"q{i}")
        msgs = tb.load_state(self.hist)["histories"][str(CHAT)]
        self.assertLessEqual(len(msgs), tb.MAX_HISTORY_MESSAGES)
        self.assertEqual(msgs[-1]["content"], "r29")

    def test_error_result_reaches_user(self):
        bridge, rec, fake = make_bridge(
            [{"error": "Cannot reach Ollama. Is `ollama serve` running?"}], self.hist)
        bridge.process(CHAT, "hi")
        self.assertIn("Ollama", rec.edited[-1][2])

    def test_parse_events(self):
        lines = [
            '{"type": "thinking", "text": "hmm"}',
            '{"type": "token", "text": "hel"}',
            '{"type": "token", "text": "lo"}',
            '{"type": "done"}',
            "",
            "not json",
        ]
        out = tb.parse_events(lines)
        self.assertEqual(out, {"text": "hello"})

    def test_parse_events_confirmation_and_error(self):
        out = tb.parse_events(['{"type": "confirmation_required", "name": "search_web"}'])
        self.assertEqual(out, {"confirmation_required": "search_web"})
        out = tb.parse_events(['{"type": "error", "message": "boom"}', '{"type": "done"}'])
        self.assertEqual(out, {"error": "boom"})

    def test_chunking(self):
        text = "a" * 9000
        parts = tb.chunk_message(text)
        self.assertTrue(all(len(p) <= tb.TELEGRAM_MAX_MESSAGE for p in parts))
        self.assertEqual("".join(parts), text)
        self.assertEqual(tb.chunk_message("short"), ["short"])
        self.assertEqual(tb.chunk_message(""), [""])

    def test_state_roundtrip(self):
        state = {"histories": {"1": [{"role": "user", "content": "x"}]}, "pending": {"1": "tool"}}
        tb.save_state(self.hist, state)
        self.assertEqual(tb.load_state(self.hist), state)
        self.assertEqual(tb.load_state(Path(self.tmp.name) / "missing.json"),
                         {"histories": {}, "pending": {}})


if __name__ == "__main__":
    unittest.main(verbosity=2)
