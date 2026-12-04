"""Framing: crop geometry, keyframe resolution for rendering, and automatic face framing.

Geometry (spec §10): for a W×H display-oriented source and target ratio r, the crop is
min(W, H·r) wide and width/r high, positioned around the subject and clamped to the frame.

Crop keyframes hold their value until the next keyframe (step interpolation). Automatic framing
emits one keyframe per detected shot, so the frame never pans inside a shot and resets at cuts.

Automatic framing follows the largest detected face. Face detection does not tell us who is speaking, so
the result is described as "largest face", never as the active speaker. A span where no shot has a
reliably detected face gets no crop track, which means the documented fit/letterbox fallback.
"""
from __future__ import annotations

import subprocess
from dataclasses import dataclass
from statistics import median
from typing import Any, Mapping, Sequence

from .config import REPO_ROOT, Config

YUNET = REPO_ROOT / "assets" / "models" / "face_detection_yunet_2023mar.onnx"
FRAMING_METHOD = "yunet-largest-face-v1"
SAMPLE_FPS = 2
ANALYSIS_WIDTH = 480
SCORE_THRESHOLD = 0.75
MIN_FACE_COVERAGE = 0.5  # share of a shot's samples that must contain a face
SHOT_CUT_DIFF = 0.35  # normalised histogram distance between samples that counts as a cut
DEAD_ZONE = 0.04  # ignore subject moves smaller than this share of frame width between shots


def even(v: float) -> int:
    return max(2, int(round(v / 2)) * 2)


def crop_size(src_w: int, src_h: int, out_w: int, out_h: int) -> tuple[float, float]:
    """Normalised (width, height) of the largest crop with the output's aspect ratio."""
    r = out_w / out_h
    cw = min(src_w, src_h * r)
    ch = cw / r
    return cw / src_w, ch / src_h


def needs_crop(src_w: int, src_h: int, out_w: int, out_h: int) -> bool:
    return abs((src_w / src_h) / (out_w / out_h) - 1) > 0.01


def to_pixels(kf: Mapping[str, float], src_w: int, src_h: int) -> tuple[int, int, int, int]:
    """Normalised keyframe -> even pixel crop (w, h, x, y) inside the frame."""
    w = min(even(kf["width"] * src_w), src_w - src_w % 2)
    h = min(even(kf["height"] * src_h), src_h - src_h % 2)
    x = min(max(0, round(kf["x"] * src_w)), src_w - w)
    y = min(max(0, round(kf["y"] * src_h)), src_h - h)
    return w, h, x - x % 2, y - y % 2


def span_crop(track: Mapping[str, Any] | None, span: Mapping[str, int], src_w: int, src_h: int):
    """Resolves a span's crop track to (w, h, [(span_local_seconds, x, y), ...]) or None for fit.

    The crop size is fixed per span (FFmpeg's crop size cannot change mid-stream); keyframes may move
    the position. Keyframes before the span start set the initial position; later ones step in."""
    if not track or not track["keyframes"]:
        return None
    kfs = sorted(track["keyframes"], key=lambda k: k["source_time_us"])
    w, h, _, _ = to_pixels(kfs[0], src_w, src_h)
    a, b = span["source_start_us"], span["source_end_us"]
    active = [k for k in kfs if k["source_time_us"] <= a]
    steps: list[tuple[float, int, int]] = []
    first = active[-1] if active else kfs[0]
    _, _, x0, y0 = to_pixels({**first, "width": w / src_w, "height": h / src_h}, src_w, src_h)
    steps.append((0.0, x0, y0))
    for k in kfs:
        if a < k["source_time_us"] < b:
            _, _, x, y = to_pixels({**k, "width": w / src_w, "height": h / src_h}, src_w, src_h)
            steps.append(((k["source_time_us"] - a) / 1e6, x, y))
    return w, h, steps


def step_expr(steps: Sequence[tuple[float, int, int]], idx: int) -> str:
    """FFmpeg expression for the held value at time t (idx 1 = x, 2 = y). Numbers only, no user text."""
    expr = str(steps[-1][idx])
    for i in range(len(steps) - 2, -1, -1):
        expr = f"if(lt(t,{steps[i + 1][0]:.6f}),{steps[i][idx]},{expr})"
    return expr


# ---------------------------------------------------------------- automatic framing

@dataclass
class Shot:
    start_us: int
    centers: list[tuple[float, float] | None]  # normalised face centre per sample, None = no face


def _sample_frames(cfg: Config, src, start_us: int, end_us: int, src_w: int, src_h: int):
    import numpy as np

    aw = ANALYSIS_WIDTH
    ah = even(src_h * aw / src_w)
    cmd = [cfg.ffmpeg, "-v", "error", "-nostdin", "-ss", f"{start_us / 1e6:.6f}", "-t", f"{(end_us - start_us) / 1e6:.6f}",
           "-i", str(src), "-map", "0:v:0", "-vf", f"fps={SAMPLE_FPS},scale={aw}:{ah}", "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"]
    r = subprocess.run(cmd, capture_output=True, timeout=600, check=False)
    if r.returncode != 0:
        raise RuntimeError(f"frame sampling failed: {r.stderr[-500:]!r}")
    n = len(r.stdout) // (aw * ah * 3)
    frames = np.frombuffer(r.stdout[: n * aw * ah * 3], dtype=np.uint8).reshape(n, ah, aw, 3)
    return frames, aw, ah


def _hist(frame) -> Any:
    import cv2

    small = cv2.resize(frame, (64, 36))
    hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
    h = cv2.calcHist([hsv], [0, 1], None, [16, 8], [0, 180, 0, 256]).flatten()
    return h / max(1.0, h.sum())


def analyse(cfg: Config, src, start_us: int, end_us: int, src_w: int, src_h: int) -> list[Shot]:
    import cv2

    try:
        cv2.utils.logging.setLogLevel(cv2.utils.logging.LOG_LEVEL_ERROR)
    except AttributeError:
        pass
    frames, aw, ah = _sample_frames(cfg, src, start_us, end_us, src_w, src_h)
    det = cv2.FaceDetectorYN.create(str(YUNET), "", (aw, ah), SCORE_THRESHOLD, 0.3, 50)
    shots: list[Shot] = []
    prev = None
    step = 1_000_000 // SAMPLE_FPS
    for i, f in enumerate(frames):
        hist = _hist(f)
        if prev is None or 0.5 * float(abs(hist - prev).sum()) > SHOT_CUT_DIFF:
            shots.append(Shot(start_us + i * step, []))
        prev = hist
        _, faces = det.detect(f)
        if faces is None or len(faces) == 0:
            shots[-1].centers.append(None)
            continue
        x, y, w, h = max(faces, key=lambda d: d[2] * d[3])[:4]
        shots[-1].centers.append(((x + w / 2) / aw, (y + h / 2) / ah))
    return shots


def auto_track(shots: Sequence[Shot], span: Mapping[str, int], src_w: int, src_h: int, out_w: int, out_h: int):
    """Turns per-shot face centres into a crop track (or None = fit fallback) plus a summary."""
    cw, ch = crop_size(src_w, src_h, out_w, out_h)
    keyframes: list[dict[str, Any]] = []
    framed = 0
    samples = sum(len(s.centers) for s in shots)
    with_face = sum(1 for s in shots for c in s.centers if c)
    last: tuple[float, float] | None = None
    for s in shots:
        found = [c for c in s.centers if c]
        if s.centers and len(found) / len(s.centers) >= MIN_FACE_COVERAGE:
            cx, cy = float(median(c[0] for c in found)), float(median(c[1] for c in found))
            framed += 1
        elif last is not None:
            cx, cy = last  # no reliable face in this shot: hold the previous framing
        else:
            continue
        if last is not None and abs(cx - last[0]) < DEAD_ZONE and abs(cy - last[1]) < DEAD_ZONE:
            cx, cy = last
        x = min(max(0.0, cx - cw / 2), 1 - cw)
        y = min(max(0.0, cy - ch / 2), 1 - ch)
        t = max(span["source_start_us"], s.start_us) if keyframes else span["source_start_us"]
        if not keyframes or (keyframes[-1]["x"], keyframes[-1]["y"]) != (round(x, 5), round(y, 5)):
            keyframes.append({"source_time_us": t, "x": round(x, 5), "y": round(y, 5), "width": round(cw, 5), "height": round(ch, 5)})
        last = (cx, cy)
    summary = {"method": FRAMING_METHOD, "shots": len(shots), "framed_shots": framed,
               "face_coverage": round(with_face / samples, 3) if samples else 0.0}
    if framed == 0:
        summary["fallback"] = "fit"
        return None, summary
    if keyframes[0]["source_time_us"] != span["source_start_us"]:
        keyframes[0]["source_time_us"] = span["source_start_us"]
    return {"span_id": span["id"], "mode": "auto", "keyframes": keyframes}, summary
