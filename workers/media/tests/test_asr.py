"""Real ASR (faster-whisper tiny, CPU) on the generated speech fixture.

Needs .data/fixtures/three-habits.mp4 (scripts/make-speech-fixture.ps1) and the tiny model
(pnpm models:download tiny); skipped, and reported as skipped, otherwise.
"""
import pytest

from ulixes_media.asr import FasterWhisper, extract_audio
from ulixes_media.config import REPO_ROOT
from ulixes_media.models import ModelMissing, model_path
from ulixes_media.quality import wer

FIXTURE = REPO_ROOT / ".data" / "fixtures" / "three-habits.mp4"
REFERENCE = REPO_ROOT / "fixtures" / "speech" / "three-habits.txt"
S = 1_000_000


def _ready():
    if not FIXTURE.exists():
        return "speech fixture missing (run scripts/make-speech-fixture.ps1)"
    try:
        model_path("tiny")
    except ModelMissing:
        return "tiny model missing (pnpm models:download tiny)"
    return None


pytestmark = pytest.mark.skipif(_ready() is not None, reason=_ready() or "")


def test_transcript_is_accurate_and_on_the_source_clock(cfg, tmp_path):
    start, end = 20 * S, 50 * S  # nonzero offset: times must come back on the source clock
    wav = tmp_path / "a.wav"
    extract_audio(cfg, FIXTURE, wav, start, end)
    t = FasterWhisper("tiny").transcribe(wav, language="en", offset_us=start, duration_us=end - start)
    words = t["words"]
    assert len(words) > 40
    assert all(start <= w["source_start_us"] < w["source_end_us"] <= end for w in words)
    assert all(a["source_start_us"] <= b["source_start_us"] for a, b in zip(words, words[1:]))
    assert len({w["id"] for w in words}) == len(words)

    full = tmp_path / "full.wav"
    extract_audio(cfg, FIXTURE, full, 0, 94 * S)
    ref = REFERENCE.read_text("utf8")
    hyp = " ".join(w["text_original"] for w in FasterWhisper("tiny").transcribe(full, language="en", offset_us=0, duration_us=94 * S)["words"])
    assert wer(ref, hyp) < 0.10


def test_window_words_match_full_transcript_times(cfg, tmp_path):
    """The same spoken word must land at (nearly) the same source time whether or not we cut a window."""
    whole, part = tmp_path / "w.wav", tmp_path / "p.wav"
    extract_audio(cfg, FIXTURE, whole, 0, 94 * S)
    extract_audio(cfg, FIXTURE, part, 30 * S, 60 * S)
    m = FasterWhisper("tiny")
    a = m.transcribe(whole, language="en", offset_us=0, duration_us=94 * S)["words"]
    b = m.transcribe(part, language="en", offset_us=30 * S, duration_us=30 * S)["words"]
    norm = lambda w: w["text_original"].lower().strip(".,!?")
    probe = next(w for w in b[5:] if len(norm(w)) >= 6)
    match = min((w for w in a if norm(w) == norm(probe)), key=lambda w: abs(w["source_start_us"] - probe["source_start_us"]))
    assert abs(match["source_start_us"] - probe["source_start_us"]) < 300_000
