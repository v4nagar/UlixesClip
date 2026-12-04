"""Initial composition for a suggested clip (composition.schema.json v1)."""
from __future__ import annotations

from typing import Any, Sequence

from .timeline import validate_composition

CANVAS = {"9:16": (1080, 1920), "1:1": (1080, 1080), "16:9": (1920, 1080)}
PAD_BEFORE_US = 120_000
PAD_AFTER_US = 250_000
DEFAULT_STYLE = {
    "font_asset_id": "default-sans",
    "font_size_px": 60,
    "fill": "#FFFFFF",
    "outline": "#000000",
    "safe_margin_x_px": 80,
    "safe_margin_y_px": 160,
}


def padded_bounds(words: Sequence[dict[str, Any]], first: int, last: int, interval: tuple[int, int]) -> tuple[int, int]:
    """Pad a little around speech without reaching into neighbouring words or outside the interval."""
    lo, hi = interval
    start = words[first]["source_start_us"]
    end = words[last]["source_end_us"]
    prev_end = words[first - 1]["source_end_us"] if first > 0 else lo
    next_start = words[last + 1]["source_start_us"] if last + 1 < len(words) else hi
    start = max(lo, prev_end + (start - prev_end) // 2, start - PAD_BEFORE_US)
    end = min(hi, next_start - (next_start - end) // 2, end + PAD_AFTER_US)
    return start, max(end, start + 1)


def initial_composition(
    *, asset_id: str, transcript_version_id: str, aspect: str, fps_num: int, fps_den: int,
    start_us: int, end_us: int, asset_duration_us: int, crop_tracks: list[dict[str, Any]] | None = None,
    brand: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """`brand` is the project's Brand Kit snapshot ({style: {captions_enabled, caption}}); without one the defaults apply."""
    w, h = CANVAS[aspect]
    kit = (brand or {}).get("style") or {}
    style = {**DEFAULT_STYLE, **(kit.get("caption") or {})}
    captions_on = kit.get("captions_enabled", True)
    doc = {
        "schema_version": 1,
        "revision": 1,
        "source_asset_id": asset_id,
        "transcript_version_id": transcript_version_id,
        "canvas": {"width": w, "height": h, "fps_num": fps_num, "fps_den": fps_den},
        "spans": [{"id": "span-1", "source_start_us": start_us, "source_end_us": end_us}],
        "captions": {"enabled": bool(captions_on), "overrides": {}, "style": style},
        # No crop track = documented fit/letterbox fallback (reframe.py).
        "crop_tracks": crop_tracks or [],
        "overlays": [],
        "audio": {"gain_db": 0},
        "expected_output_duration_us": end_us - start_us,
    }
    issues = validate_composition(doc, asset_duration_us)
    if issues:
        raise ValueError(f"generated composition is invalid: {issues}")
    return doc
