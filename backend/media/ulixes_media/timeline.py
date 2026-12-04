"""Source <-> output clock mapping and composition semantic validation.

Mirrors packages/timeline/src/{mapping,validate}.ts. Both are tested against
packages/contracts/fixtures/{timing-vectors.json, compositions/cases.json}.
Times are integer microseconds; spans are half-open [start, end).
"""
from __future__ import annotations

from typing import Any, Iterable, Mapping, Sequence

from .contracts import schema_issues

MAX_SAFE = 2**53 - 1
US = 1_000_000
EPS = 1e-9


class TimelineError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _check_time(v: Any, what: str) -> None:
    if isinstance(v, bool) or not isinstance(v, int) or abs(v) > MAX_SAFE:
        raise TimelineError("time.not_integer", f"{what} must be a safe integer microsecond value")


def _pairs(spans: Iterable[Mapping[str, int]]) -> list[tuple[int, int]]:
    out = []
    for s in spans:
        a, b = s["source_start_us"], s["source_end_us"]
        _check_time(a, "source_start_us")
        _check_time(b, "source_end_us")
        if a < 0 or b <= a:
            raise TimelineError("span.invalid_interval", "span must be a non-empty half-open interval with start >= 0")
        out.append((a, b))
    return out


def duration_us(spans: Sequence[Mapping[str, int]]) -> int:
    return sum(b - a for a, b in _pairs(spans))


def source_to_outputs(t: int, spans: Sequence[Mapping[str, int]]) -> list[int]:
    _check_time(t, "t")
    out, offset = [], 0
    for a, b in _pairs(spans):
        if a <= t < b:
            out.append(offset + t - a)
        offset += b - a
    return out


def output_to_source(t: int, spans: Sequence[Mapping[str, int]]) -> int | None:
    _check_time(t, "t")
    pairs = _pairs(spans)
    if t < 0:
        return None
    offset = 0
    for a, b in pairs:
        if t < offset + (b - a):
            return a + (t - offset)
        offset += b - a
    return None


def remap_interval(start: int, end: int, spans: Sequence[Mapping[str, int]]) -> list[tuple[int, int]]:
    _check_time(start, "start")
    _check_time(end, "end")
    if end <= start:
        raise TimelineError("interval.empty", "interval end must be after start")
    pieces, offset = [], 0
    for a, b in _pairs(spans):
        lo, hi = max(start, a), min(end, b)
        if lo < hi:
            pieces.append((offset + lo - a, offset + hi - a))
        offset += b - a
    return pieces


def frame_index(t_us: int, fps_num: int, fps_den: int) -> int:
    _check_time(t_us, "t")
    if t_us < 0:
        raise TimelineError("time.negative", "time must be >= 0")
    return (t_us * fps_num) // (fps_den * US)


def frame_start_us(i: int, fps_num: int, fps_den: int) -> int:
    if not isinstance(i, int) or i < 0:
        raise TimelineError("frame.invalid", "frame index must be a non-negative integer")
    return -((-i * fps_den * US) // fps_num)


def semantic_issues(c: Mapping[str, Any], asset_duration_us: int) -> list[dict[str, str]]:
    issues: list[dict[str, str]] = []

    def add(code: str, path: str, message: str) -> None:
        issues.append({"code": code, "path": path, "message": message})

    layout = c.get("layout")
    if (c["schema_version"] == 2) != bool(layout):
        add("layout.version", "/schema_version", "version 2 requires a layout; version 1 cannot contain one")
    if layout:
        for i, p in enumerate(layout["panels"]):
            if p["x"] + p["width"] > 1 + EPS or p["y"] + p["height"] > 1 + EPS:
                add("layout.out_of_bounds", f"/layout/panels/{i}", "panel rectangle exceeds the source frame")

    span_by_id: dict[str, Mapping[str, int]] = {}
    total = 0
    for i, s in enumerate(c["spans"]):
        p = f"/spans/{i}"
        if s["source_end_us"] <= s["source_start_us"]:
            add("span.invalid_interval", p, "span end must be after start")
        else:
            total += s["source_end_us"] - s["source_start_us"]
        if s["source_end_us"] > asset_duration_us:
            add("span.out_of_bounds", p, "span extends past the end of the source asset")
        if s["id"] in span_by_id:
            add("span.duplicate_id", f"{p}/id", f"duplicate span id {s['id']}")
        else:
            span_by_id[s["id"]] = s

    seen: set[str] = set()
    for i, track in enumerate(c["crop_tracks"]):
        p = f"/crop_tracks/{i}"
        span = span_by_id.get(track["span_id"])
        if span is None:
            add("crop.unknown_span", f"{p}/span_id", f"crop track references unknown span {track['span_id']}")
            continue
        if track["span_id"] in seen:
            add("crop.duplicate_track", f"{p}/span_id", "only one crop track per span")
        seen.add(track["span_id"])
        prev = -1
        for j, k in enumerate(track["keyframes"]):
            kp = f"{p}/keyframes/{j}"
            if not (span["source_start_us"] <= k["source_time_us"] < span["source_end_us"]):
                add("crop.keyframe_outside_span", kp, "keyframe time must lie within its span")
            if k["source_time_us"] <= prev:
                add("crop.keyframes_unordered", kp, "keyframes must be strictly increasing in time")
            prev = k["source_time_us"]
            if k["x"] + k["width"] > 1 + EPS or k["y"] + k["height"] > 1 + EPS:
                add("crop.out_of_bounds", kp, "crop rectangle exceeds the source frame")

    if not any(x["code"] == "span.invalid_interval" for x in issues) and total != c["expected_output_duration_us"]:
        add("duration.mismatch", "/expected_output_duration_us", f"expected {total}, got {c['expected_output_duration_us']}")
    return issues


def validate_composition(doc: Any, asset_duration_us: int) -> list[dict[str, str]]:
    """Returns [] when valid; otherwise schema issues, or semantic issues if the schema passed."""
    issues = schema_issues("composition", doc)
    return issues if issues else semantic_issues(doc, asset_duration_us)
