"""Speech recognition adapters. Every provider returns transcript.schema.json documents whose word
timestamps are on the SOURCE clock (absolute microseconds in the original file)."""
from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any, Callable, Protocol

from .config import Config
from .media import MediaError
from .models import model_path

US = 1_000_000


class AsrProvider(Protocol):
    provider: str
    model: str

    def transcribe(self, audio: Path, *, language: str | None, offset_us: int, duration_us: int,
                   on_progress: Callable[[int], bool] | None = None) -> dict[str, Any]: ...


def extract_audio(cfg: Config, src: Path, dest: Path, start_us: int, end_us: int, timeout: float = 1800) -> None:
    """Mono 16 kHz PCM of [start, end) of the first audio stream. Output time 0 == source time start_us."""
    r = subprocess.run(
        [cfg.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-y",
         "-ss", f"{start_us / US:.6f}", "-i", str(src), "-t", f"{(end_us - start_us) / US:.6f}",
         "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", str(dest)],
        capture_output=True, timeout=timeout, check=False,
    )
    if r.returncode != 0:
        stderr = r.stderr.decode("utf8", "replace")
        if "matches no streams" in stderr or "Stream map" in stderr:
            raise MediaError("media.no_audio", "This video has no audio track.")
        raise RuntimeError(f"audio extraction failed: {stderr[-500:]}")


def normalise_words(raw: list[tuple[float, float, str, float | None]], *, offset_us: int, duration_us: int,
                    language: str | None) -> list[dict[str, Any]]:
    """Seconds relative to the extracted audio -> source-clock microseconds; enforce order and bounds."""
    out: list[dict[str, Any]] = []
    end_bound = offset_us + duration_us
    prev_start = offset_us
    for start_s, end_s, text, prob in raw:
        text = text.strip()
        if not text:
            continue
        s = offset_us + int(round(start_s * US))
        e = offset_us + int(round(end_s * US))
        s = min(max(s, prev_start, offset_us), end_bound - 1)
        e = min(max(e, s + 1), end_bound)
        out.append({
            "id": f"w{len(out) + 1:06d}",
            "source_start_us": s,
            "source_end_us": e,
            "text_original": text[:200],
            "text_corrected": None,
            "language": language,
            "speaker_id": None,
            "confidence": None if prob is None else max(0.0, min(1.0, float(prob))),
        })
        prev_start = s
    return out


def load_wav_16k(path: Path):
    """Reads the mono 16 kHz s16 WAV produced by extract_audio as float32 samples.

    Passing samples directly avoids faster-whisper's PyAV decoding path (PyAV API changes broke it)
    and guarantees the decoder input is exactly what FFmpeg extracted."""
    import wave

    import numpy as np

    with wave.open(str(path), "rb") as w:
        if w.getnchannels() != 1 or w.getframerate() != 16000 or w.getsampwidth() != 2:
            raise ValueError("expected mono 16 kHz 16-bit WAV")
        data = w.readframes(w.getnframes())
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0


_MODEL_CACHE: dict[tuple[str, str, str], Any] = {}


class FasterWhisper:
    provider = "faster-whisper"

    def __init__(self, model: str, device: str = "cpu", compute_type: str = "int8", beam_size: int = 1, threads: int = 0):
        self.model = model
        self.device, self.compute_type, self.beam_size, self.threads = device, compute_type, beam_size, threads

    def _load(self):
        key = (self.model, self.device, self.compute_type)
        if key not in _MODEL_CACHE:
            from faster_whisper import WhisperModel

            _MODEL_CACHE[key] = WhisperModel(str(model_path(self.model)), device=self.device, compute_type=self.compute_type, cpu_threads=self.threads)
        return _MODEL_CACHE[key]

    def transcribe(self, audio: Path, *, language: str | None, offset_us: int, duration_us: int,
                   on_progress: Callable[[int], bool] | None = None) -> dict[str, Any]:
        from .media import Cancelled

        m = self._load()
        segments, info = m.transcribe(
            load_wav_16k(audio), language=language, word_timestamps=True, beam_size=self.beam_size,
            vad_filter=True, condition_on_previous_text=False,
        )
        raw: list[tuple[float, float, str, float | None]] = []
        for seg in segments:  # generator: transcription happens while iterating
            for w in seg.words or []:
                raw.append((w.start, w.end, w.word, w.probability))
            if on_progress is not None and not on_progress(min(duration_us, int(seg.end * US))):
                raise Cancelled()
        lang = language or info.language
        return {
            "schema_version": 1,
            "language": lang,
            "provider": self.provider,
            "model": self.model,
            "words": normalise_words(raw, offset_us=offset_us, duration_us=duration_us, language=lang),
        }


def provider_from_env() -> AsrProvider:
    import os

    name = os.environ.get("ASR_PROVIDER", "faster-whisper")
    if name != "faster-whisper":
        raise ValueError(f"unsupported ASR_PROVIDER {name}")
    return FasterWhisper(
        model=os.environ.get("ASR_MODEL", "small"),
        device=os.environ.get("ASR_DEVICE", "cpu"),
        compute_type=os.environ.get("ASR_COMPUTE_TYPE", "int8"),
        beam_size=int(os.environ.get("ASR_BEAM_SIZE", "1")),
    )
