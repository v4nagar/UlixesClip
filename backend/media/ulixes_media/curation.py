"""Clip candidate generation.

baseline-v1 (local, no model): sentence segmentation from punctuation and pauses, every run of whole
sentences that fits the requested duration range, rule-based features, diversity-aware selection.
Explanations describe only what the rules measured; no semantic judgments are claimed.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Sequence

METHOD = "baseline-v1"
PAUSE_SPLIT_US = 700_000
FILLERS = {"um", "uh", "erm", "hmm", "uhm"}
STOPWORDS = set(
    "a an and are as at be but by for from has have how i if in into is it its me my of on or our so than that the their them "
    "then there these they this to was we were what when where which who why will with you your about just do does not can".split()
)
OPENING_CUES = ("first", "second", "third", "here is", "here's", "the trick", "the secret", "to sum up", "the key", "the problem",
                "the reason", "let me", "imagine", "what if")

# Unvalidated product defaults (spec §8); renormalised over the features that are available.
WEIGHTS = {"boundaries": 0.30, "speech_coverage": 0.25, "duration_fit": 0.15, "opening_cue": 0.10, "focus_match": 0.20}


@dataclass
class Sentence:
    first: int  # word index
    last: int
    start_us: int
    end_us: int
    text: str


@dataclass
class Candidate:
    first_word: int
    last_word: int
    start_us: int
    end_us: int
    title: str
    score: float
    features: dict[str, float]
    explanation: str
    method: str = METHOD
    text: str = ""
    evidence: dict[str, Any] = field(default_factory=dict)

    @property
    def duration_us(self) -> int:
        return self.end_us - self.start_us


def word_text(w: dict[str, Any]) -> str:
    return w["text_corrected"] if w.get("text_corrected") else w["text_original"]


def sentences(words: Sequence[dict[str, Any]]) -> list[Sentence]:
    out: list[Sentence] = []
    start = 0
    for i, w in enumerate(words):
        nxt = words[i + 1] if i + 1 < len(words) else None
        ends_punct = bool(re.search(r"[.?!।]['\"”)]?$", word_text(w)))
        long_pause = nxt is not None and nxt["source_start_us"] - w["source_end_us"] >= PAUSE_SPLIT_US
        if nxt is None or ends_punct or long_pause:
            seg = words[start : i + 1]
            out.append(Sentence(start, i, seg[0]["source_start_us"], seg[-1]["source_end_us"], " ".join(word_text(x) for x in seg)))
            start = i + 1
    return out


def keywords(text: str) -> list[str]:
    seen: list[str] = []
    for t in re.findall(r"[\w']+", text.lower()):
        if len(t) >= 3 and t not in STOPWORDS and t not in seen:
            seen.append(t)
    return seen


def _stem_match(kw: str, tokens: set[str]) -> bool:
    k = kw[:5] if len(kw) > 5 else kw
    return any(t.startswith(k) for t in tokens)


def _iou(a: Candidate, b: Candidate) -> float:
    inter = max(0, min(a.end_us, b.end_us) - max(a.start_us, b.start_us))
    union = max(a.end_us, b.end_us) - min(a.start_us, b.start_us)
    return inter / union if union else 0.0


def _overlap_of_shorter(a: Candidate, b: Candidate) -> float:
    inter = max(0, min(a.end_us, b.end_us) - max(a.start_us, b.start_us))
    return inter / max(1, min(a.duration_us, b.duration_us))


# Suggestions must be distinct: little shared time, measured both overall and against the shorter clip.
MAX_IOU = 0.2
MAX_OVERLAP_OF_SHORTER = 0.25


def distinct(a: Candidate, b: Candidate) -> bool:
    return _iou(a, b) < MAX_IOU and _overlap_of_shorter(a, b) < MAX_OVERLAP_OF_SHORTER


def _fmt_s(us: int) -> str:
    return f"{us / 1e6:.0f} s"


def score(features: dict[str, float]) -> float:
    avail = {k: w for k, w in WEIGHTS.items() if k in features}
    total = sum(avail.values())
    return round(100 * sum(features[k] * w for k, w in avail.items()) / total, 1)


def generate(
    words: Sequence[dict[str, Any]],
    *,
    min_us: int,
    max_us: int,
    interval: tuple[int, int],
    prompt: str | None = None,
    max_clips: int = 10,
) -> tuple[list[Candidate], str | None]:
    """Returns (candidates ranked best-first, message when none)."""
    if not words:
        return [], "No speech was found in the selected part of the video. You can still clip it manually."
    sents = sentences(words)
    focus = keywords(prompt or "")[:12]
    lo, hi = interval
    mid = (min_us + max_us) / 2
    half = max(1.0, (max_us - min_us) / 2)
    pool: list[Candidate] = []

    for i, s0 in enumerate(sents):
        for j in range(i, len(sents)):
            s1 = sents[j]
            dur = s1.end_us - s0.start_us
            if dur > max_us:
                break
            if dur < min_us:
                continue
            ws = words[s0.first : s1.last + 1]
            pre_gap = s0.start_us - (words[s0.first - 1]["source_end_us"] if s0.first > 0 else lo)
            post_gap = (words[s1.last + 1]["source_start_us"] if s1.last + 1 < len(words) else hi) - s1.end_us
            spoken = sum(w["source_end_us"] - w["source_start_us"] for w in ws)
            tokens = [t.lower().strip(".,!?;:\"'") for t in (word_text(w) for w in ws)]
            fillers = sum(t in FILLERS for t in tokens)
            first_text = s0.text.strip().lower()
            cue = next((c for c in OPENING_CUES if first_text.startswith(c)), None)
            question = s0.text.strip().endswith("?")
            f: dict[str, float] = {
                "boundaries": (min(pre_gap, 800_000) + min(post_gap, 800_000)) / 1_600_000,
                "speech_coverage": max(0.0, min(1.0, spoken / dur) - min(0.3, fillers / max(1, len(tokens)) * 3)),
                "duration_fit": max(0.0, 1 - abs(dur - mid) / half) if max_us > min_us else 1.0,
                "opening_cue": 1.0 if (question or cue) else 0.0,
            }
            tokset = set(tokens)
            matched = [k for k in focus if _stem_match(k, tokset)]
            if focus:
                f["focus_match"] = len(matched) / len(focus)
            reasons = [
                f"spans {j - i + 1} complete sentence{'s' if j > i else ''} ({_fmt_s(dur)}, within your {_fmt_s(min_us)}–{_fmt_s(max_us)} range)",
                f"pause of {pre_gap / 1e6:.1f} s before and {post_gap / 1e6:.1f} s after",
                f"speech covers {min(1.0, spoken / dur):.0%} of the clip" + (f", {fillers} filler word(s)" if fillers else ""),
            ]
            if question:
                reasons.append("opens with a question")
            elif cue:
                reasons.append(f'opens with "{cue}"')
            if focus:
                reasons.append(f"mentions {len(matched)} of {len(focus)} focus keywords" + (f" ({', '.join(matched[:5])})" if matched else ""))
            title = s0.text.strip()
            if len(title) > 80:
                title = title[:77].rsplit(" ", 1)[0] + "…"
            pool.append(Candidate(
                first_word=s0.first, last_word=s1.last, start_us=s0.start_us, end_us=s1.end_us,
                title=title, score=score(f), features={k: round(v, 3) for k, v in f.items()},
                explanation="Baseline rules: " + "; ".join(reasons) + ".",
                text=" ".join(word_text(w) for w in ws),
                evidence={"start_word_id": words[s0.first]["id"], "end_word_id": words[s1.last]["id"], "sentences": j - i + 1},
            ))

    if not pool:
        total = words[-1]["source_end_us"] - words[0]["source_start_us"]
        if total < min_us:
            return [], f"The speech in this range lasts {_fmt_s(total)}, shorter than your minimum clip length of {_fmt_s(min_us)}."
        return [], "No run of complete sentences fits your clip length range. Try a wider range."

    picked: list[Candidate] = []
    for c in sorted(pool, key=lambda c: (-c.score, c.start_us)):
        if all(distinct(c, p) for p in picked):
            picked.append(c)
        if len(picked) >= max_clips:
            break
    return picked, None
