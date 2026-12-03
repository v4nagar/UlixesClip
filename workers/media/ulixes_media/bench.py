"""ASR benchmark on the declared corpus (spec §16 M8: quality, cost and capacity).

    python -m ulixes_media.bench --media .data/fixtures/three-habits.mp4 --ref fixtures/speech/three-habits.txt \
        --models tiny small --out docs/evidence/m8/bench-asr.json

Measures, per model: load time, transcription wall time, real-time factor (wall / audio duration) and word error rate
against the reference text after normalisation (lower case, punctuation removed, contractions kept as written).
The corpus is synthetic TTS speech: WER here is a floor, not a prediction for real speakers.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import re
import tempfile
import time
import wave
from pathlib import Path

from .asr import FasterWhisper, extract_audio
from .config import Config

US = 1_000_000


def normalise(text: str) -> list[str]:
    text = text.lower().replace("’", "'")
    text = re.sub(r"[^a-z0-9' ]+", " ", text)
    return [w.strip("'") for w in text.split() if w.strip("'")]


def wer(ref: list[str], hyp: list[str]) -> dict:
    """Levenshtein alignment over words; returns substitutions, deletions, insertions and the rate."""
    n, m = len(ref), len(hyp)
    d = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(n + 1):
        d[i][0] = i
    for j in range(m + 1):
        d[0][j] = j
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            d[i][j] = min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (ref[i - 1] != hyp[j - 1]))
    i, j, s, dl, ins = n, m, 0, 0, 0
    while i > 0 or j > 0:
        if i > 0 and j > 0 and d[i][j] == d[i - 1][j - 1] + (ref[i - 1] != hyp[j - 1]):
            s += ref[i - 1] != hyp[j - 1]
            i, j = i - 1, j - 1
        elif i > 0 and d[i][j] == d[i - 1][j] + 1:
            dl, i = dl + 1, i - 1
        else:
            ins, j = ins + 1, j - 1
    return {"ref_words": n, "hyp_words": m, "substitutions": s, "deletions": dl, "insertions": ins,
            "wer": round(d[n][m] / n, 4) if n else None}


def wav_duration_us(path: Path) -> int:
    with wave.open(str(path), "rb") as w:
        return int(w.getnframes() * US / w.getframerate())


def run(wav: Path, ref_text: str, model: str, threads: int) -> dict:
    duration_us = wav_duration_us(wav)
    t0 = time.perf_counter()
    asr = FasterWhisper(model, threads=threads)
    asr._load()
    load_s = time.perf_counter() - t0
    t1 = time.perf_counter()
    doc = asr.transcribe(wav, language="en", offset_us=0, duration_us=duration_us)
    wall_s = time.perf_counter() - t1
    hyp = " ".join(w["text_original"] for w in doc["words"])
    return {
        "model": model,
        "audio_seconds": round(duration_us / US, 2),
        "load_seconds": round(load_s, 2),
        "transcribe_seconds": round(wall_s, 2),
        "real_time_factor": round(wall_s / (duration_us / US), 3),
        **wer(normalise(ref_text), normalise(hyp)),
    }


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--media", type=Path, required=True, help="any audio/video file; its first audio stream is used")
    p.add_argument("--ref", type=Path, required=True)
    p.add_argument("--models", nargs="+", default=["tiny", "small"])
    p.add_argument("--threads", type=int, default=0)
    p.add_argument("--out", type=Path)
    a = p.parse_args()
    ref = a.ref.read_text(encoding="utf8")
    results = []
    with tempfile.TemporaryDirectory() as tmp:
        # Same extraction the worker performs (mono 16 kHz PCM), so the measurement covers what production runs.
        wav = Path(tmp) / "audio.wav"
        t0 = time.perf_counter()
        extract_audio(Config.from_env(), a.media, wav, 0, 10**12)
        extract_s = round(time.perf_counter() - t0, 2)
        for m in a.models:
            r = run(wav, ref, m, a.threads)
            print(json.dumps(r), flush=True)
            results.append(r)
    report = {
        "measured_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "corpus": {"media": a.media.name, "audio_extract_seconds": extract_s, "reference": a.ref.as_posix(), "kind": "synthetic TTS, English, one speaker"},
        "hardware": {"cpu": platform.processor(), "logical_cpus": os.cpu_count(), "os": platform.platform(), "gpu": None},
        "settings": {"device": "cpu", "compute_type": "int8", "beam_size": 1, "threads": a.threads or "auto"},
        "results": results,
    }
    if a.out:
        a.out.parent.mkdir(parents=True, exist_ok=True)
        a.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")


if __name__ == "__main__":
    main()
