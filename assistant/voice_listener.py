"""Optional CPU wake-word listener; starts only after an explicit UI request."""
from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional

import voice

SAMPLE_RATE = 16_000
FRAME_SAMPLES = 1280  # 80 ms at 16 kHz, the openWakeWord streaming frame size
SILENCE_SECONDS = 1.15
MAX_UTTERANCE_SECONDS = 12.0
ENERGY_THRESHOLD = 420
WAKE_THRESHOLD = 0.55


class WakeWordListener:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._state: Dict[str, Any] = {
            "enabled": False,
            "state": "off",
            "message": "Wake word is off",
            "transcript": "",
            "transcript_id": 0,
            "wake_word": voice.settings()["wake_word"],
        }

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            return dict(self._state)

    def _update(self, **values: Any) -> None:
        with self._lock:
            self._state.update(values)

    def start(self) -> Dict[str, Any]:
        with self._lock:
            if self._thread and self._thread.is_alive():
                return dict(self._state)
            self._stop.clear()
            self._state.update(enabled=True, state="starting", message="Starting CPU wake-word listener")
            self._thread = threading.Thread(target=self._run, name="assistant-wake-word", daemon=True)
            self._thread.start()
            return dict(self._state)

    def stop(self) -> Dict[str, Any]:
        self._stop.set()
        self._update(enabled=False, state="off", message="Wake word is off")
        return self.snapshot()

    def _run(self) -> None:
        try:
            config = voice.settings()
            custom_path = Path(config["wake_model"]).expanduser() if config["wake_model"] else None
            if custom_path and (not custom_path.is_file() or custom_path.suffix.lower() != ".onnx"):
                self._update(
                    wake_word="hey_jarvis",
                    message=f"Custom wake-word model not found at {custom_path}; using 'hey_jarvis'.",
                )
                config["wake_word"] = "hey_jarvis"
                custom_path = None
            model_name = str(custom_path) if custom_path else (config["wake_word"] or "hey_jarvis")

            import numpy as np
            import sounddevice as sd
            from openwakeword.model import Model

            mic = voice.microphone_status()
            if not mic["available"]:
                raise voice.VoiceUnavailable(mic["message"])
            if not custom_path:
                import openwakeword
                from openwakeword.utils import download_models

                builtin_path = next(
                    (Path(p) for p in openwakeword.get_pretrained_model_paths("onnx") if "hey_jarvis" in p),
                    None,
                )
                if builtin_path and not builtin_path.is_file():
                    self._update(state="downloading", message="Downloading the built-in hey_jarvis wake model")
                    download_models(model_names=["hey_jarvis_v0.1"])
                if not builtin_path or not builtin_path.is_file():
                    raise voice.VoiceUnavailable("Built-in hey_jarvis model is unavailable; check network access and retry.")
            model = Model(wakeword_models=[model_name], inference_framework="onnx")
            self._update(state="listening", message=f"Listening for '{config['wake_word']}' on CPU")
            with sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype="int16", blocksize=FRAME_SAMPLES) as stream:
                while not self._stop.is_set():
                    frame, _ = stream.read(FRAME_SAMPLES)
                    samples = np.asarray(frame, dtype=np.int16).reshape(-1)
                    scores = model.predict(samples)
                    if max((float(v) for v in scores.values()), default=0.0) >= WAKE_THRESHOLD:
                        self._update(state="listening", message="Wake word heard · listening for your request")
                        utterance = self._record_utterance(stream, np)
                        if utterance.size:
                            self._update(state="transcribing", message="Transcribing on CPU")
                            result = voice.transcribe_samples(utterance)
                            transcript = result["text"].strip()
                            if transcript:
                                with self._lock:
                                    self._state.update(
                                        transcript=transcript,
                                        transcript_id=int(self._state.get("transcript_id", 0)) + 1,
                                    )
                            if not self._stop.is_set():
                                self._update(state="listening", message=f"Listening for '{config['wake_word']}' on CPU")
        except Exception as exc:
            self._update(enabled=False, state="unavailable", message=f"Wake word unavailable: {exc}")

    def _record_utterance(self, stream: Any, np: Any) -> Any:
        frames = []
        started = time.monotonic()
        last_voice: Optional[float] = None
        heard_speech = False
        while not self._stop.is_set() and time.monotonic() - started < MAX_UTTERANCE_SECONDS:
            frame, _ = stream.read(FRAME_SAMPLES)
            samples = np.asarray(frame, dtype=np.int16).reshape(-1)
            frames.append(samples.copy())
            energy = float(np.sqrt(np.mean(samples.astype(np.float32) ** 2))) if samples.size else 0.0
            now = time.monotonic()
            if energy >= ENERGY_THRESHOLD:
                last_voice = now
                heard_speech = True
            elif not heard_speech and now - started >= SILENCE_SECONDS * 1.5:
                break
            elif last_voice is not None and now - last_voice >= SILENCE_SECONDS:
                break
        return np.concatenate(frames) if heard_speech else np.array([], dtype=np.int16)


listener = WakeWordListener()
