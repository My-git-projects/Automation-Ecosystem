"""Tatsarbot bridge: Telegram <-> Automation-Ecosystem assistant (Phase 6.x).

Polls the @Tatsarbot Telegram bot (separate token from the @Crazyamdbot
status plugin, so the two getUpdates streams never conflict), forwards
allowlisted messages to the assistant's POST /api/chat, and replies in chat.

Run (from repo root, token inherited from the User environment):
    assistant\\.venv\\Scripts\\python.exe assistant\\telegram_bridge.py
Checks only (no polling, no values printed):
    assistant\\.venv\\Scripts\\python.exe assistant\\telegram_bridge.py --check

Env (process env wins, then the HKCU User environment):
  TELEGRAM_CHATBOT_TOKEN  bot token from @BotFather (set via setx by the user)
  ASSISTANT_TOKEN         optional; else read %LOCALAPPDATA%\\AutomationAssistant\\token.txt
  ASSISTANT_PORT          optional; else scan 8770..8819 for a healthy assistant
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ALLOW_CHAT = 9262652433
TELEGRAM_API = "https://api.telegram.org/bot{token}/{method}"
TELEGRAM_MAX_MESSAGE = 4000  # Telegram caps at 4096; stay under.
MAX_HISTORY_MESSAGES = 20
STALE_SECONDS = 300

HELP_TEXT = (
    "🤖 Tatsarbot (your assistant on Telegram)\n"
    "Just send plain text to chat — replies can take 30s-2min (local model).\n"
    "/new — start a fresh conversation\n"
    "/status — is the assistant server up?\n"
    "/help — this message\n"
    "Tools needing confirmation (test runs, web search, healing) ask first: reply 'yes' or 'no'."
)


def env_token(name):
    """Process env first, then the Windows HKCU User environment."""
    value = os.environ.get(name)
    if value:
        return value
    if sys.platform.startswith("win"):
        try:
            import winreg

            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
                value, _ = winreg.QueryValueEx(key, name)
                return value or None
        except OSError:
            return None
    return None


def default_history_path():
    override = os.environ.get("TELEGRAM_HISTORY_PATH")
    if override:
        return Path(override)
    return Path(__file__).resolve().parent.parent / "shared-state" / "telegram-history.json"


def load_state(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        if isinstance(data, dict) and "histories" in data and "pending" in data:
            return data
    except (OSError, ValueError):
        pass
    return {"histories": {}, "pending": {}}


def save_state(path, state):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(path)


def chunk_message(text, limit=TELEGRAM_MAX_MESSAGE):
    if len(text) <= limit:
        return [text]
    parts, rest = [], text
    while len(rest) > limit:
        cut = rest.rfind("\n", 0, limit)
        end = cut + 1 if cut >= limit // 2 else limit
        parts.append(rest[:end])
        rest = rest[end:]
    parts.append(rest)
    return parts


def parse_events(lines):
    """Fold /api/chat NDJSON events into one result dict."""
    text_parts, notices = [], []
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        kind = event.get("type")
        if kind == "token":
            text_parts.append(event.get("text", ""))
        elif kind == "notice":
            notices.append(event.get("message", ""))
        elif kind == "confirmation_required":
            return {"confirmation_required": event.get("name", "")}
        elif kind == "error":
            return {"error": event.get("message", "unknown error")}
    text = "".join(text_parts)
    if notices:
        text = "\n".join(notices) + ("\n" + text if text else "")
    return {"text": text}


class TelegramBridge:
    """One chat at a time (sequential polling): send/edit/assistant are injected."""

    def __init__(self, send_msg, edit_msg, assistant_chat, history_path, health_fn=None):
        self.send_msg = send_msg
        self.edit_msg = edit_msg
        self.assistant_chat = assistant_chat
        self.health_fn = health_fn
        self.history_path = Path(history_path)
        self.state = load_state(self.history_path)

    def _history(self, key):
        return self.state["histories"].setdefault(key, [])

    def _trim(self, key):
        msgs = self._history(key)
        if len(msgs) > MAX_HISTORY_MESSAGES:
            del msgs[: len(msgs) - MAX_HISTORY_MESSAGES]

    def _reply(self, chat_id, ack_id, text):
        parts = chunk_message(text or "(empty reply)")
        if ack_id is not None and self.edit_msg(chat_id, ack_id, parts[0]):
            for part in parts[1:]:
                self.send_msg(chat_id, part)
        else:
            for part in parts:
                self.send_msg(chat_id, part)

    def process(self, chat_id, raw_text):
        text = (raw_text or "").strip()
        if not text:
            return
        key = str(chat_id)
        lower = text.lower()
        pending_tool = self.state["pending"].get(key)

        if lower in ("/start", "/help", "/menu"):
            self.send_msg(chat_id, HELP_TEXT)
            return
        if lower == "/new":
            self.state["histories"][key] = []
            self.state["pending"].pop(key, None)
            save_state(self.history_path, self.state)
            self.send_msg(chat_id, "🆕 New conversation started. History cleared.")
            return
        if lower == "/status":
            reply = self.health_fn() if self.health_fn else "Assistant status check unavailable."
            self.send_msg(chat_id, reply)
            return
        if lower.startswith("/"):
            self.send_msg(chat_id, "Unknown command. Try /help")
            return

        confirmed_tools = []
        ack_id = self.send_msg(chat_id, "🤔 thinking… (local assistant is slow: ~30s-2min)")

        if pending_tool and lower in ("no", "n", "cancel", "deny"):
            self.state["pending"].pop(key, None)
            save_state(self.history_path, self.state)
            self._reply(chat_id, ack_id, "Cancelled — nothing was confirmed or run.")
            return
        if pending_tool and lower in ("yes", "y", "confirm", "approve"):
            confirmed_tools = [pending_tool]
            self.state["pending"].pop(key, None)
            save_state(self.history_path, self.state)
        else:
            if pending_tool:  # any other message abandons the pending confirmation
                self.state["pending"].pop(key, None)
            self._history(key).append({"role": "user", "content": text})
            self._trim(key)
            save_state(self.history_path, self.state)

        result = self.assistant_chat(list(self._history(key)), confirmed_tools)

        if result.get("confirmation_required"):
            name = result["confirmation_required"]
            self.state["pending"][key] = name
            save_state(self.history_path, self.state)
            self._reply(
                chat_id, ack_id,
                f"⚠️ This needs your confirmation before I run: {name}\n"
                "Reply 'yes' to confirm, or 'no' to cancel.",
            )
            return
        if result.get("error"):
            self._reply(chat_id, ack_id, f"Something went wrong: {result['error']}")
            return
        answer = (result.get("text") or "").strip()
        if not answer:
            self._reply(chat_id, ack_id, "⚠️ The assistant returned an empty reply. Try again.")
            return
        self._history(key).append({"role": "assistant", "content": answer})
        self._trim(key)
        save_state(self.history_path, self.state)
        self._reply(chat_id, ack_id, answer)


# --- assistant HTTP -------------------------------------------------------

def assistant_token():
    token = env_token("ASSISTANT_TOKEN")
    if token:
        return token
    base = os.environ.get("LOCALAPPDATA") or str(Path.home())
    token_file = Path(base) / "AutomationAssistant" / "token.txt"
    try:
        return token_file.read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


def _get_json(url, timeout=1.0):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def discover_assistant_port():
    pinned = env_token("ASSISTANT_PORT")
    candidates = [int(pinned)] if pinned else range(8770, 8820)
    for port in candidates:
        if port in (8765, 8766):
            continue
        try:
            if _get_json(f"http://127.0.0.1:{port}/api/health").get("ok"):
                return port
        except Exception:
            continue
    return None


def health_text():
    port = discover_assistant_port()
    if not port:
        return ("Assistant: offline — no healthy instance on 127.0.0.1:8770-8819.\n"
                "Start it with assistant\\launch-assistant.bat, then retry.")
    return f"Assistant: online at 127.0.0.1:{port}."


def assistant_chat(messages, confirmed_tools):
    port = discover_assistant_port()
    if not port:
        return {"error": "Assistant server not found. Start it with "
                           "assistant\\launch-assistant.bat, then try again."}
    body = json.dumps({
        "messages": messages,
        "confirmed_tools": confirmed_tools,
        "project": "all",
    }).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    token = assistant_token()
    if token:
        headers["X-Assistant-Token"] = token
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/chat", data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=600) as resp:
            lines = (line.decode("utf-8", "replace") for line in resp)
            return parse_events(lines)
    except urllib.error.HTTPError as exc:
        return {"error": f"Assistant HTTP {exc.code} (token mismatch? restart the "
                          "assistant so token.txt is fresh, then retry)."}
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return {"error": f"Assistant unreachable at 127.0.0.1:{port} ({exc}). "
                          "Is launch-assistant.bat running?"}


# --- Telegram HTTP ----------------------------------------------------------

def telegram_post(token, method, payload=None, timeout=30):
    body = json.dumps(payload or {}).encode("utf-8")
    request = urllib.request.Request(
        TELEGRAM_API.format(token=token, method=method), data=body,
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def make_telegram_client(token):
    def send_msg(chat_id, text):
        try:
            result = telegram_post(token, "sendMessage",
                                   {"chat_id": chat_id, "text": text}).get("result") or {}
            return result.get("message_id")
        except Exception:
            return None

    def edit_msg(chat_id, message_id, text):
        try:
            return bool(telegram_post(token, "editMessageText", {
                "chat_id": chat_id, "message_id": message_id,
                "text": text}).get("ok"))
        except Exception:
            return False

    return send_msg, edit_msg


def run_loop(token, bridge):
    offset = None
    print("[tatsarbot] polling started (allowlisted chat only). Ctrl+C to stop.", flush=True)
    while True:
        params = {"timeout": 20, "limit": 100,
                  "allowed_updates": json.dumps(["message"])}
        if offset is not None:
            params["offset"] = offset
        try:
            import urllib.parse

            query = urllib.parse.urlencode(params)
            with urllib.request.urlopen(
                    TELEGRAM_API.format(token=token, method="getUpdates") + "?" + query,
                    timeout=30) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            print(f"[tatsarbot] getUpdates failed: {exc}", flush=True)
            time.sleep(5)
            continue
        if not data.get("ok"):
            print(f"[tatsarbot] getUpdates failed: {data.get('description')}", flush=True)
            time.sleep(5)
            continue
        now_sec = int(time.time())
        for update in data.get("result") or []:
            offset = update["update_id"] + 1
            message = update.get("message") or {}
            chat = message.get("chat") or {}
            sender = message.get("from") or {}
            if chat.get("id") != ALLOW_CHAT or sender.get("id") != ALLOW_CHAT:
                continue
            text = message.get("text")
            if not isinstance(text, str) or not text.strip():
                continue
            if message.get("date") and now_sec - message["date"] > STALE_SECONDS:
                continue
            bridge.process(chat["id"], text)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Tatsarbot bridge (@Tatsarbot <-> assistant)")
    parser.add_argument("--check", action="store_true",
                        help="print readiness booleans only (no token values, no polling)")
    args = parser.parse_args(argv)

    bot_token = env_token("TELEGRAM_CHATBOT_TOKEN")
    if args.check:
        print(f"TELEGRAM_CHATBOT_TOKEN set: {bool(bot_token)}")
        print(f"assistant port found: {discover_assistant_port()}")
        print(f"assistant token available: {bool(assistant_token())}")
        print(f"allowlisted chat: {ALLOW_CHAT}")
        print(f"history file: {default_history_path()}")
        return 0 if bot_token else 2
    if not bot_token:
        print("ERROR: TELEGRAM_CHATBOT_TOKEN is not set. In your own terminal run:\n"
              '  setx TELEGRAM_CHATBOT_TOKEN "<token from @BotFather>"\n'
              "then start a new terminal and run this again.")
        return 2
    send_msg, edit_msg = make_telegram_client(bot_token)
    bridge = TelegramBridge(send_msg, edit_msg, assistant_chat,
                            default_history_path(), health_fn=health_text)
    try:
        run_loop(bot_token, bridge)
    except KeyboardInterrupt:
        print("\n[tatsarbot] stopped.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
