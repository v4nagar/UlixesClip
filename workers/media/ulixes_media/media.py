"""ffprobe/ffmpeg wrappers. Always argument arrays (no shell), bounded by timeouts."""
from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from pathlib import Path
from typing import Any, Callable

from .config import Config


class MediaError(Exception):
    """Permanent input problem: retrying will not help. Message is shown to the user."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass
class ProbeResult:
    duration_us: int
    width: int  # display-oriented (after rotation)
    height: int
    rotation: int
    fps_num: int
    fps_den: int
    has_audio: bool
    variable_frame_rate: bool
    summary: dict[str, Any] = field(default_factory=dict)


def _us(seconds: Any) -> int | None:
    try:
        d = Decimal(str(seconds))
    except (InvalidOperation, TypeError):
        return None
    if not d.is_finite():
        return None
    return int((d * 1_000_000).to_integral_value())


def _rate(s: str | None) -> Fraction | None:
    try:
        f = Fraction(s) if s else None
    except (ValueError, ZeroDivisionError):
        return None
    return f if f and f > 0 else None


def _rotation(stream: dict[str, Any]) -> int:
    for sd in stream.get("side_data_list", []) or []:
        if "rotation" in sd:
            # display matrix rotation is counter-clockwise; normalise to clockwise display rotation
            return int(round(-float(sd["rotation"]))) % 360
    tag = (stream.get("tags") or {}).get("rotate")
    return int(tag) % 360 if tag and str(tag).lstrip("-").isdigit() else 0


def probe(cfg: Config, path: Path, timeout: float = 120) -> ProbeResult:
    try:
        r = subprocess.run(
            [cfg.ffprobe, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
            capture_output=True, timeout=timeout, check=False,
        )
    except subprocess.TimeoutExpired:
        raise MediaError("media.probe_timeout", "Reading the video's metadata took too long.")
    if r.returncode != 0:
        raise MediaError("media.unreadable", "This file could not be read as a video. It may be corrupt or in an unsupported format.")
    info = json.loads(r.stdout or b"{}")
    streams = info.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if not video:
        raise MediaError("media.no_video", "No video stream was found in this file.")
    duration = _us((info.get("format") or {}).get("duration")) or _us(video.get("duration"))
    if not duration or duration <= 0:
        raise MediaError("media.no_duration", "The video's duration could not be determined.")
    w, h = int(video.get("width") or 0), int(video.get("height") or 0)
    if w <= 0 or h <= 0:
        raise MediaError("media.no_dimensions", "The video's frame size could not be determined.")
    rot = _rotation(video)
    if rot in (90, 270):
        w, h = h, w
    r_rate, avg_rate = _rate(video.get("r_frame_rate")), _rate(video.get("avg_frame_rate"))
    rate = avg_rate or r_rate
    if not rate or rate > 1000:
        raise MediaError("media.no_frame_rate", "The video's frame rate could not be determined.")
    rate = rate.limit_denominator(10000)
    summary = {
        "format": (info.get("format") or {}).get("format_name"),
        "bit_rate": (info.get("format") or {}).get("bit_rate"),
        "video": {k: video.get(k) for k in ("codec_name", "profile", "pix_fmt", "width", "height", "r_frame_rate", "avg_frame_rate", "time_base", "start_time")},
        "audio": {k: audio.get(k) for k in ("codec_name", "sample_rate", "channels", "time_base", "start_time")} if audio else None,
        "stream_count": len(streams),
    }
    return ProbeResult(
        duration_us=duration, width=w, height=h, rotation=rot,
        fps_num=rate.numerator, fps_den=rate.denominator, has_audio=audio is not None,
        variable_frame_rate=bool(r_rate and avg_rate and r_rate != avg_rate),
        summary=summary,
    )


def decode_check(cfg: Config, path: Path, seconds: int = 10, timeout: float = 300) -> None:
    """Decodes the start of the video to catch files that probe fine but cannot be decoded."""
    try:
        r = subprocess.run(
            [cfg.ffmpeg, "-v", "error", "-xerror", "-t", str(seconds), "-i", str(path), "-map", "0:v:0", "-f", "null", "-"],
            capture_output=True, timeout=timeout, check=False,
        )
    except subprocess.TimeoutExpired:
        raise MediaError("media.decode_timeout", "Decoding the video took too long.")
    if r.returncode != 0:
        raise MediaError("media.corrupt", "The video could not be decoded. It may be corrupt.")


def run_ffmpeg(cfg: Config, args: list[str], *, total_us: int, on_progress: Callable[[int], bool], timeout: float, cwd: Path | None = None) -> None:
    """Runs ffmpeg with -progress, reporting output time; on_progress returning False cancels."""
    import time

    cmd = [cfg.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-y", "-progress", "pipe:1", *args]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf8", errors="replace", cwd=cwd)
    started = time.monotonic()
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            if line.startswith("out_time_us="):
                v = line.split("=", 1)[1].strip()
                if v.isdigit() and not on_progress(min(int(v), total_us)):
                    proc.kill()
                    raise Cancelled()
            if time.monotonic() - started > timeout:
                proc.kill()
                raise TimeoutError("ffmpeg exceeded its deadline")
        proc.wait(timeout=30)
        if proc.returncode != 0:
            err = (proc.stderr.read() if proc.stderr else "")[-2000:]
            raise RuntimeError(f"ffmpeg failed ({proc.returncode}): {err}")
    finally:
        if proc.poll() is None:
            proc.kill()


class Cancelled(Exception):
    pass


def make_proxy(cfg: Config, src: Path, dest: Path, total_us: int, on_progress: Callable[[int], bool]) -> None:
    h = cfg.proxy_height
    run_ffmpeg(
        cfg,
        [
            "-i", str(src),
            "-map", "0:v:0", "-map", "0:a:0?",
            "-vf", f"scale=-2:'trunc(min({h},ih)/2)*2'",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p",
            "-fps_mode", "passthrough",
            "-c:a", "aac", "-b:a", "96k", "-ac", "2",
            "-movflags", "+faststart",
            "-f", "mp4", str(dest),
        ],
        total_us=total_us, on_progress=on_progress, timeout=max(600, total_us / 1_000_000 * 4),
    )


def make_thumbnail(cfg: Config, src: Path, dest: Path, duration_us: int) -> None:
    at = min(1.0, duration_us / 2_000_000)
    r = subprocess.run(
        [cfg.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-y", "-ss", f"{at:.3f}", "-i", str(src),
         "-frames:v", "1", "-vf", "scale=-2:360", "-q:v", "4", "-f", "image2", str(dest)],
        capture_output=True, timeout=120, check=False,
    )
    if r.returncode != 0 or not dest.exists():
        raise RuntimeError(f"thumbnail failed: {r.stderr[-500:]!r}")
