"""Optional CPU-only speech services for the local assistant.

Models are loaded only when the matching feature is first used. This keeps the
text assistant usable without a microphone, cached Whisper model, or Piper voice.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import wave
from pathlib import Path
from typing import Any, Dict, Optional

# Voice inference must not claim the GPU reserved for Ollama.
os.environ.setdefault("CUDA_VISIBLE_DEVICES", "-1")

ASSISTANT_DIR = Path(__file__).resolve().parent
PROJECTS_FILE = ASSISTANT_DIR / "projects.json"
_whisper_lock = threading.Lock()
_whisper_model: Any = None


class VoiceUnavailable(RuntimeError):
    """A voice feature is not installed or configured yet."""


def settings() -> Dict[str, str]:
    try:
        config = json.loads(PROJECTS_FILE.read_text(encoding="utf-8"))
        configured = config.get("voice", {})
    except Exception:
        configured = {}
    return {
        "wake_word": os.environ.get("ASSISTANT_WAKE_WORD", configured.get("wake_word", "hey_jarvis")),
        "wake_model": os.environ.get("ASSISTANT_WAKE_MODEL", configured.get("wake_model", "")),
        "piper_model": os.environ.get("PIPER_MODEL", configured.get("piper_model", "")),
        "piper_executable": os.environ.get("PIPER_EXECUTABLE", configured.get("piper_executable", "")),
    }


def _has_module(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def microphone_status() -> Dict[str, Any]:
    if not _has_module("sounddevice"):
        return {"available": False, "message": "sounddevice is not installed"}
    try:
        import sounddevice as sd

        device = sd.query_devices(kind="input")
        return {"available": True, "message": f"Microphone ready: {device.get('name', 'default input')}"}
    except Exception as exc:
        return {"available": False, "message": f"No microphone available ({type(exc).__name__})"}


def status() -> Dict[str, Any]:
    config = settings()
    mic = microphone_status()
    whisper_installed = _has_module("faster_whisper")
    wake_installed = _has_module("openwakeword")
    piper_installed = _has_module("piper") or bool(shutil.which(config["piper_executable"] or "piper"))
    piper_model = Path(config["piper_model"]).expanduser() if config["piper_model"] else None
    piper_ready = bool(piper_installed and piper_model and piper_model.is_file())
    custom_wake = Path(config["wake_model"]).expanduser() if config["wake_model"] else None
    return {
        "stt": "ready" if whisper_installed else "not installed",
        "stt_model": "base · CPU int8" if whisper_installed else "faster-whisper missing",
        "microphone": mic,
        "wake_word": config["wake_word"],
        "wake_model_custom": str(custom_wake) if custom_wake else None,
        "wake_word_ready": bool(wake_installed and whisper_installed and mic["available"]),
        "wake_word_installed": wake_installed,
        "piper": "ready" if piper_ready else ("voice model not configured" if piper_installed else "not installed"),
        "piper_ready": piper_ready,
        "piper_model": str(piper_model) if piper_model else None,
        "inference_device": "CPU (int8 for faster-whisper)",
    }


def _model() -> Any:
    global _whisper_model
    if _whisper_model is not None:
        return _whisper_model
    if not _has_module("faster_whisper"):
        raise VoiceUnavailable("Speech recognition is unavailable: install assistant/requirements.txt first.")
    with _whisper_lock:
        if _whisper_model is None:
            from faster_whisper import WhisperModel

            cpu_count = os.cpu_count() or 4
            _whisper_model = WhisperModel(
                os.environ.get("ASSISTANT_WHISPER_MODEL", "base"),
                device="cpu",
                compute_type="int8",
                cpu_threads=max(1, min(6, cpu_count - 1)),
                num_workers=1,
            )
    return _whisper_model


def initialize_whisper() -> bool:
    """Load the CPU int8 model in the background before the first recording."""
    try:
        _model()
        return True
    except Exception:
        import logging

        logging.getLogger("automation_assistant.voice").exception("Could not initialize faster-whisper (base, CPU int8)")
        return False


def _transcribe(source: Any) -> Dict[str, Any]:
    model = _model()
    segments, info = model.transcribe(source, beam_size=1, vad_filter=True, condition_on_previous_text=False)
    text = " ".join(segment.text.strip() for segment in segments).strip()
    return {
        "text": text,
        "language": getattr(info, "language", None),
        "duration": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
        "model": os.environ.get("ASSISTANT_WHISPER_MODEL", "base"),
        "device": "cpu",
        "compute_type": "int8",
    }


def transcribe_bytes(data: bytes, filename: str = "voice.webm") -> Dict[str, Any]:
    if not data:
        raise ValueError("No audio data was received.")
    suffix = Path(filename).suffix.lower()
    if suffix == ".wav":
        # Browser capture is normalized to mono PCM WAV at 16 kHz. Decode this
        # format with the standard library, avoiding PyAV API differences.
        import numpy as np

        try:
            with wave.open(io.BytesIO(data), "rb") as wav:
                channels, width, rate, frames = wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.readframes(wav.getnframes())
                if wav.getcomptype() != "NONE" or channels < 1 or rate < 1:
                    raise ValueError("Audio must be an uncompressed PCM WAV file.")
        except (wave.Error, EOFError) as exc:
            raise ValueError(f"Could not read WAV audio: {exc}") from exc
        if width == 1:
            audio = (np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
        elif width == 2:
            audio = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
        elif width == 3:
            raw = np.frombuffer(frames, dtype=np.uint8).reshape(-1, 3)
            values = raw[:, 0].astype(np.int32) | (raw[:, 1].astype(np.int32) << 8) | (raw[:, 2].astype(np.int32) << 16)
            values = (values ^ 0x800000) - 0x800000
            audio = values.astype(np.float32) / 8388608.0
        elif width == 4:
            audio = np.frombuffer(frames, dtype="<i4").astype(np.float32) / 2147483648.0
        else:
            raise ValueError(f"Unsupported WAV sample width: {width * 8} bits.")
        if channels > 1:
            audio = audio[: (audio.size // channels) * channels].reshape(-1, channels).mean(axis=1)
        if rate != 16000 and audio.size:
            output_size = max(1, round(audio.size * 16000 / rate))
            audio = np.interp(np.arange(output_size) * rate / 16000, np.arange(audio.size), audio).astype(np.float32)
        if audio.size == 0:
            raise ValueError("The WAV recording contains no audio samples.")
        return _transcribe(audio)
    if suffix not in {".wav", ".webm", ".ogg", ".mp3", ".m4a", ".mp4", ".flac"}:
        suffix = ".webm"
    with tempfile.NamedTemporaryFile(prefix="assistant-voice-", suffix=suffix, delete=False) as audio_file:
        path = Path(audio_file.name)
        audio_file.write(data)
    try:
        return _transcribe(str(path))
    finally:
        path.unlink(missing_ok=True)


def transcribe_samples(samples: Any) -> Dict[str, Any]:
    """Transcribe mono 16 kHz int16 microphone samples in memory."""
    import numpy as np

    audio = np.asarray(samples, dtype=np.int16).reshape(-1).astype(np.float32) / 32768.0
    if audio.size == 0:
        raise ValueError("No speech was recorded.")
    return _transcribe(audio)


def synthesize(text: str) -> bytes:
    text = " ".join(text.split())[:1800]
    if not text:
        raise ValueError("There is no text to speak.")
    config = settings()
    model = Path(config["piper_model"]).expanduser() if config["piper_model"] else None
    if not model or not model.is_file():
        raise VoiceUnavailable("Voice reply is unavailable: set PIPER_MODEL to a downloaded Piper .onnx voice model.")
    if not (_has_module("piper") or shutil.which(config["piper_executable"] or "piper")):
        raise VoiceUnavailable("Piper TTS is not installed. Install assistant/requirements.txt first.")
    with tempfile.TemporaryDirectory(prefix="assistant-piper-") as tmp:
        output = Path(tmp) / "reply.wav"
        executable = config["piper_executable"] or shutil.which("piper")
        command = [executable] if executable else [sys.executable, "-m", "piper"]
        command += ["--model", str(model), "--output_file", str(output)]
        try:
            subprocess.run(command, input=text, text=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=45, check=True)
        except (OSError, subprocess.SubprocessError) as exc:
            raise VoiceUnavailable(f"Piper could not synthesize speech ({type(exc).__name__}).") from exc
        if not output.is_file():
            raise VoiceUnavailable("Piper did not produce an audio file. Check the configured voice model.")
        return output.read_bytes()
