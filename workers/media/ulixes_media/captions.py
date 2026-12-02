"""Caption cues on the edited output clock, and ASS / SRT / VTT writers.

Cues are built from transcript words: each word is intersected with the kept spans and remapped piece by
piece (spec §9), so cues never cross a cut. A cue breaks on sentence punctuation, pauses, a maximum
duration, or when its text no longer fits in two lines measured with the real font (fonts.measure).
A single word wider than a line is shrunk to fit rather than clipped.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Mapping, Sequence

from . import fonts

MAX_LINES = 2
MAX_CUE_US = 3_200_000
PAUSE_BREAK_US = 450_000
MIN_CUE_US = 300_000
SENTENCE_END = re.compile(r"[.?!।॥]['\"”)]?$")


@dataclass
class Cue:
    start_us: int  # output clock
    end_us: int
    lines: list[str]
    words: list[tuple[str, int, int]] = field(default_factory=list)  # (word_id, out_start, out_end) for later emphasis
    scale: float = 1.0  # < 1 when a single word had to be shrunk to fit the safe area

    @property
    def text(self) -> str:
        return "\n".join(self.lines)


def _display(w: Mapping[str, Any], overrides: Mapping[str, str]) -> str:
    t = overrides.get(w["id"]) or w.get("text_corrected") or w["text_original"]
    return " ".join(str(t).split())


def max_line_px(style: Mapping[str, Any], canvas_w: int) -> float:
    outline = _outline_px(style)
    return canvas_w - 2 * style["safe_margin_x_px"] - 2 * outline


def _outline_px(style: Mapping[str, Any]) -> float:
    return round(style["font_size_px"] * 0.07, 1)


def wrap(tokens: Sequence[str], size: float, limit: float, font_id: str) -> list[str] | None:
    """Greedy line fill by measured width. Returns None if it needs more than MAX_LINES."""
    lines: list[str] = []
    cur = ""
    for tok in tokens:
        cand = f"{cur} {tok}" if cur else tok
        if cur and fonts.measure(cand, size, font_id) > limit:
            lines.append(cur)
            cur = tok
        else:
            cur = cand
    if cur:
        lines.append(cur)
    return lines if len(lines) <= MAX_LINES else None


def build_cues(words: Sequence[Mapping[str, Any]], composition: Mapping[str, Any]) -> list[Cue]:
    cap = composition["captions"]
    if not cap["enabled"]:
        return []
    style = cap["style"]
    overrides = cap.get("overrides") or {}
    spans = composition["spans"]
    size = style["font_size_px"]
    font_id = style["font_asset_id"]
    limit = max_line_px(style, composition["canvas"]["width"])

    # Output-clock pieces of every word, in output order (a repeated span yields the word again).
    pieces: list[tuple[int, int, str, str, int]] = []  # (out_start, out_end, text, word_id, span_index)
    for w in words:
        text = _display(w, overrides)
        if not text:
            continue
        offset = 0
        for si, sp in enumerate(spans):
            a, b = sp["source_start_us"], sp["source_end_us"]
            s, e = max(a, w["source_start_us"]), min(b, w["source_end_us"])
            if e > s:
                pieces.append((offset + s - a, offset + e - a, text, w["id"], si))
            offset += b - a
    pieces.sort(key=lambda p: (p[0], p[1]))

    cues: list[Cue] = []
    cur: list[tuple[int, int, str, str, int]] = []

    def flush() -> None:
        if not cur:
            return
        toks = [p[2] for p in cur]
        lines = wrap(toks, size, limit, font_id)
        scale = 1.0
        if lines is None:  # cannot happen for cues grown by `fits`, kept for safety
            lines = [" ".join(toks)]
        widest = max(fonts.measure(l, size, font_id) for l in lines)
        if widest > limit:
            scale = max(0.3, limit / widest)
        cues.append(Cue(cur[0][0], cur[-1][1], lines, [(p[3], p[0], p[1]) for p in cur], scale))
        cur.clear()

    for p in pieces:
        if cur:
            prev = cur[-1]
            gap = p[0] - prev[1]
            new_span = p[4] != prev[4] or gap < 0
            too_long = p[1] - cur[0][0] > MAX_CUE_US
            overflow = wrap([x[2] for x in cur] + [p[2]], size, limit, font_id) is None
            if new_span or gap >= PAUSE_BREAK_US or too_long or overflow or SENTENCE_END.search(prev[2]):
                flush()
        cur.append(p)
    flush()

    # Keep short cues readable without overlapping the next one.
    for i, c in enumerate(cues):
        nxt = cues[i + 1].start_us if i + 1 < len(cues) else None
        if c.end_us - c.start_us < MIN_CUE_US:
            c.end_us = c.start_us + MIN_CUE_US if nxt is None else min(c.start_us + MIN_CUE_US, max(c.end_us, nxt))
    total = sum(s["source_end_us"] - s["source_start_us"] for s in spans)
    for c in cues:
        c.end_us = min(c.end_us, total)
    return [c for c in cues if c.end_us > c.start_us]


# ---------------------------------------------------------------- writers

def _ts_srt(us: int, sep: str) -> str:
    ms = (us + 500) // 1000
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{ms:03d}"


def to_srt(cues: Sequence[Cue]) -> str:
    return "".join(f"{i}\n{_ts_srt(c.start_us, ',')} --> {_ts_srt(c.end_us, ',')}\n{c.text}\n\n" for i, c in enumerate(cues, 1))


def _vtt_escape(t: str) -> str:
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def to_vtt(cues: Sequence[Cue]) -> str:
    body = "".join(f"{_ts_srt(c.start_us, '.')} --> {_ts_srt(c.end_us, '.')}\n{_vtt_escape(c.text)}\n\n" for c in cues)
    return "WEBVTT\n\n" + body


def _ts_ass(us: int) -> str:
    cs = (us + 5000) // 10_000
    h, cs = divmod(cs, 360_000)
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def ass_escape(text: str) -> str:
    """Transcript text is data: neutralise every character libass would treat as markup.
    `{`/`}` would open override blocks and `\\` starts escapes like \\N, so they are replaced by
    look-alike characters (documented in DECISIONS D-016)."""
    return (text.replace("\\", "⧵").replace("{", "｛").replace("}", "｝")
            .replace("\r", " ").replace("\n", " "))


def _ass_colour(hex_rgb: str, alpha: int = 0) -> str:
    h = hex_rgb.lstrip("#")
    r, g, b = h[0:2], h[2:4], h[4:6]
    return f"&H{alpha:02X}{b}{g}{r}".upper()


def _ass_line(line: str, faces: Mapping[str, fonts.Face]) -> str:
    return "".join(f"{{\\fn{faces[script].family}}}{ass_escape(part)}" for script, part in fonts.runs(line))


def to_ass(cues: Sequence[Cue], composition: Mapping[str, Any]) -> str:
    """ASS document in canvas coordinates. libass scales it to the actual frame size, so a half-size
    preview shows exactly the export's layout."""
    canvas = composition["canvas"]
    st = composition["captions"]["style"]
    faces = fonts.bundle(st["font_asset_id"])
    head = (
        "[Script Info]\nScriptType: v4.00+\n"
        f"PlayResX: {canvas['width']}\nPlayResY: {canvas['height']}\n"
        "WrapStyle: 2\nScaledBorderAndShadow: yes\nYCbCr Matrix: TV.709\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, "
        "Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Default,{faces['latin'].family},{st['font_size_px']},{_ass_colour(st['fill'])},{_ass_colour(st['fill'])},"
        f"{_ass_colour(st['outline'])},&H64000000,-1,0,0,0,100,100,0,0,1,{_outline_px(st)},0,2,"
        f"{st['safe_margin_x_px']},{st['safe_margin_x_px']},{st['safe_margin_y_px']},1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    events = []
    for c in cues:
        prefix = f"{{\\fscx{c.scale * 100:.0f}\\fscy{c.scale * 100:.0f}}}" if c.scale < 1 else ""
        text = "\\N".join(_ass_line(l, faces) for l in c.lines)
        events.append(f"Dialogue: 0,{_ts_ass(c.start_us)},{_ts_ass(c.end_us)},Default,,0,0,0,,{prefix}{text}\n")
    return head + "".join(events)
