"""Transcript quality measurement (word error rate) and an ASR benchmark CLI.

    python -m ulixes_media.quality <media> <reference.txt> [--model small] [--language en]
"""
from __future__ import annotations

import argparse
import re
import tempfile
import time
import unicodedata
from pathlib import Path


def normalise(text: str) -> list[str]:
    text = unicodedata.normalize("NFKC", text).lower().replace("’", "'")
    return re.findall(r"[\w']+", text)


def wer(reference: str, hypothesis: str) -> float:
    r, h = normalise(reference), normalise(hypothesis)
    if not r:
        return 0.0 if not h else 1.0
    prev = list(range(len(h) + 1))
    for i, rw in enumerate(r, 1):
        cur = [i] + [0] * len(h)
        for j, hw in enumerate(h, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rw != hw))
        prev = cur
    return prev[-1] / len(r)


def main() -> None:
    from .asr import FasterWhisper, extract_audio
    from .config import Config
    from .media import probe

    ap = argparse.ArgumentParser()
    ap.add_argument("media")
    ap.add_argument("reference")
    ap.add_argument("--model", default="small")
    ap.add_argument("--language", default="en")
    ap.add_argument("--beam", type=int, default=1)
    a = ap.parse_args()
    cfg = Config.from_env()
    src = Path(a.media)
    info = probe(cfg, src)
    with tempfile.TemporaryDirectory() as d:
        wav = Path(d) / "a.wav"
        extract_audio(cfg, src, wav, 0, info.duration_us)
        t = time.monotonic()
        tr = FasterWhisper(a.model, beam_size=a.beam).transcribe(wav, language=a.language or None, offset_us=0, duration_us=info.duration_us, on_progress=lambda _: True)
        elapsed = time.monotonic() - t
    hyp = " ".join(w["text_original"] for w in tr["words"])
    print(f"model={a.model} beam={a.beam} audio={info.duration_us / 1e6:.1f}s transcribe={elapsed:.1f}s "
          f"rtf={elapsed / (info.duration_us / 1e6):.2f} words={len(tr['words'])} "
          f"WER={wer(Path(a.reference).read_text('utf8'), hyp):.3f}")


if __name__ == "__main__":
    main()
