"""Composition -> FFmpeg render (spec §10 "Rendering stages").

`compile_plan` is pure and deterministic: the same composition, source facts and preset always produce the
same argument list. The filter graph contains only numbers and fixed names: captions are written to a file
(`subs.ass`) and fonts are copied into the work dir (`fonts/`), so no transcript text or path is ever
interpolated into the graph, and no shell is involved.

Timing: every span gets an exact frame count on the output clock (frame boundaries from
timeline.frame_index of the cumulative output time) and a matching exact audio sample count, so the output
duration lands within one frame of the composition and audio cannot drift against video across cuts.
Each span's audio gets 5 ms fades at its edges to avoid clicks, without changing its length.
"""
from __future__ import annotations

import hashlib
import json
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from . import captions, fonts, reframe
from .config import Config
from .media import MediaError, decode_check, run_ffmpeg
from .timeline import frame_index

RENDERER_VERSION = "render-v2-layouts"
AUDIO_RATE = 48_000
FADE_S = 0.005
SYNC_TOLERANCE_US = 80_000

PRESETS: dict[str, dict[str, Any]] = {
    "preview": {"scale": 0.5, "crf": 28, "x264": "veryfast", "audio_kbps": 96},
    "final": {"scale": 1.0, "crf": 20, "x264": "medium", "audio_kbps": 160},
}


@dataclass
class Source:
    path: Path
    width: int  # display-oriented
    height: int
    has_audio: bool
    sha256: str


@dataclass
class Plan:
    args: list[str]
    ass: str | None
    width: int
    height: int
    fps_num: int
    fps_den: int
    frames: int
    audio_samples: int
    cues: list[captions.Cue] = field(default_factory=list)

    @property
    def duration_us(self) -> int:
        return self.frames * self.fps_den * 1_000_000 // self.fps_num


def output_size(canvas: Mapping[str, int], preset: str) -> tuple[int, int]:
    s = PRESETS[preset]["scale"]
    return reframe.even(canvas["width"] * s), reframe.even(canvas["height"] * s)


def _sec(us: int) -> str:
    return f"{us / 1e6:.6f}"


def compile_plan(composition: Mapping[str, Any], src: Source, words: Sequence[Mapping[str, Any]], *,
                 preset: str = "final", burn_captions: bool = True, out_name: str = "out.mp4") -> Plan:
    p = PRESETS[preset]
    canvas = composition["canvas"]
    num, den = canvas["fps_num"], canvas["fps_den"]
    out_w, out_h = output_size(canvas, preset)
    tracks = {t["span_id"]: t for t in composition.get("crop_tracks", [])}

    args: list[str] = []
    chains: list[str] = []
    labels: list[str] = []
    cum = 0
    total_frames = 0
    total_samples = 0
    k = 0
    for sp in composition["spans"]:
        a, b = sp["source_start_us"], sp["source_end_us"]
        f0, f1 = frame_index(cum, num, den), frame_index(cum + b - a, num, den)
        cum += b - a
        n = f1 - f0
        if n <= 0:
            continue  # shorter than one output frame: nothing to show
        s0 = f0 * den * AUDIO_RATE // num
        s1 = f1 * den * AUDIO_RATE // num
        m = s1 - s0
        total_frames += n
        total_samples += m
        # Decode a little past the span end; exact frame/sample trims below decide what is kept.
        args += ["-ss", _sec(a), "-t", _sec(b - a + 250_000), "-i", str(src.path)]

        crop = reframe.span_crop(tracks.get(sp["id"]), sp, src.width, src.height)
        if crop is None:
            frame = (f"scale={out_w}:{out_h}:force_original_aspect_ratio=decrease:flags=lanczos,"
                     f"pad={out_w}:{out_h}:(ow-iw)/2:(oh-ih)/2:color=black")
        else:
            cw, ch, steps = crop
            frame = (f"crop=w={cw}:h={ch}:x='{reframe.step_expr(steps, 1)}':y='{reframe.step_expr(steps, 2)}',"
                     f"scale={out_w}:{out_h}:flags=lanczos")
        layout = composition.get("layout")
        video_input = f"[{k}:v:0]setpts=PTS-STARTPTS,{frame},"
        if layout:
            vertical = layout["mode"] == "stacked"
            # Even dimensions in both panels, including canvases whose halves are odd.
            extent = out_h if vertical else out_w
            first = max(2, (extent // 2) // 2 * 2)
            sizes = [(out_w, first), (out_w, out_h - first)] if vertical else [(first, out_h), (out_w - first, out_h)]
            chains.append(f"[{k}:v:0]setpts=PTS-STARTPTS,split=2[la{k}][lb{k}]")
            for j, (panel, (pw, ph)) in enumerate(zip(layout["panels"], sizes)):
                cw, ch, cx, cy = reframe.to_pixels(panel, src.width, src.height)
                factor = min(pw / cw, ph / ch)
                fw, fh = min(pw, reframe.even(cw * factor)), min(ph, reframe.even(ch * factor))
                label = "la" if j == 0 else "lb"
                chains.append(f"[{label}{k}]crop={cw}:{ch}:{cx}:{cy},"
                              f"scale={fw}:{fh}:flags=lanczos,"
                              f"pad={pw}:{ph}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[lp{k}_{j}]")
            stack = "vstack" if vertical else "hstack"
            video_input = f"[lp{k}_0][lp{k}_1]{stack}=inputs=2,"
        chains.append(f"{video_input}setsar=1,fps={num}/{den},"
                      f"tpad=stop_mode=clone:stop=-1,trim=end_frame={n},setpts=PTS-STARTPTS[v{k}]")
        fade_out = max(0.0, m / AUDIO_RATE - FADE_S)
        audio_src = f"[{k}:a:0]asetpts=PTS-STARTPTS," if src.has_audio else f"anullsrc=r={AUDIO_RATE}:cl=stereo,"
        chains.append(f"{audio_src}aformat=sample_fmts=fltp:sample_rates={AUDIO_RATE}:channel_layouts=stereo,"
                      f"apad,atrim=end_sample={m},asetpts=PTS-STARTPTS,"
                      f"afade=t=in:d={FADE_S},afade=t=out:st={fade_out:.6f}:d={FADE_S}[a{k}]")
        labels.append(f"[v{k}][a{k}]")
        k += 1
    if k == 0:
        raise MediaError("render.empty", "This clip has no content to render.")

    graph = chains + ["".join(labels) + f"concat=n={k}:v=1:a=1[vc][ac]"]
    cues = captions.build_cues(words, composition) if burn_captions else []
    ass = captions.to_ass(cues, composition) if cues else None
    graph.append("[vc]subtitles=filename=subs.ass:fontsdir=fonts[vo]" if ass else "[vc]null[vo]")
    gain = composition.get("audio", {}).get("gain_db", 0)
    graph.append(f"[ac]volume={gain}dB[ao]" if gain else "[ac]anull[ao]")

    args += [
        "-filter_complex", ";".join(graph),
        "-map", "[vo]", "-map", "[ao]",
        "-c:v", "libx264", "-preset", p["x264"], "-crf", str(p["crf"]), "-pix_fmt", "yuv420p", "-profile:v", "high",
        "-g", str(max(1, round(2 * num / den))), "-r", f"{num}/{den}",
        "-c:a", "aac", "-b:a", f"{p['audio_kbps']}k", "-ar", str(AUDIO_RATE), "-ac", "2",
        "-movflags", "+faststart", "-map_metadata", "-1", "-map_chapters", "-1",
        "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact",
        out_name,
    ]
    return Plan(args, ass, out_w, out_h, num, den, total_frames, total_samples, cues)


def cache_key(org: str, composition: Mapping[str, Any], src_sha: str, preset: str, burn: bool) -> str:
    """Tenant, composition content, source checksum, renderer, font bundle and preset (spec §10)."""
    body = json.dumps([org, composition, src_sha, RENDERER_VERSION, fonts.bundle_version(), preset, burn],
                      sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode()).hexdigest()


def execute(cfg: Config, plan: Plan, work: Path, on_progress: Callable[[int], bool], timeout: float = 3600) -> Path:
    work.mkdir(parents=True, exist_ok=True)
    if plan.ass:
        (work / "subs.ass").write_text(plan.ass, "utf8")
        fonts.copy_to(work / "fonts")
    run_ffmpeg(cfg, plan.args, total_us=plan.duration_us, on_progress=on_progress, timeout=timeout, cwd=work)
    return work / plan.args[-1]


def verify(cfg: Config, path: Path, plan: Plan) -> dict[str, Any]:
    """Probe + full decode of the output; checks frames, size, streams, duration and A/V length agreement."""
    r = subprocess.run(
        [cfg.ffprobe, "-v", "error", "-count_packets", "-print_format", "json", "-show_streams", "-show_format", str(path)],
        capture_output=True, timeout=300, check=False,
    )
    if r.returncode != 0:
        raise MediaError("render.unreadable", "The rendered file could not be read.")
    info = json.loads(r.stdout)
    v = next((s for s in info["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    problems = []
    if not v or v.get("codec_name") != "h264" or v.get("pix_fmt") != "yuv420p":
        problems.append("video stream is not H.264 yuv420p")
    if v and (int(v["width"]), int(v["height"])) != (plan.width, plan.height):
        problems.append(f"size {v['width']}x{v['height']} != {plan.width}x{plan.height}")
    frames = int(v.get("nb_read_packets", 0)) if v else 0
    if frames != plan.frames:
        problems.append(f"{frames} frames, expected {plan.frames}")
    if not a or a.get("codec_name") != "aac" or int(a.get("sample_rate", 0)) != AUDIO_RATE:
        problems.append("audio stream is not AAC 48 kHz")
    v_us = frames * plan.fps_den * 1_000_000 // plan.fps_num
    a_us = int(float(a.get("duration", 0)) * 1e6) if a else 0
    if a and abs(a_us - v_us) > SYNC_TOLERANCE_US:
        problems.append(f"audio {a_us} us vs video {v_us} us")
    if problems:
        raise MediaError("render.verification_failed", "The rendered file failed verification: " + "; ".join(problems))
    decode_check(cfg, path, seconds=int(v_us / 1e6) + 2)
    return {"frames": frames, "duration_us": v_us, "audio_duration_us": a_us, "width": plan.width, "height": plan.height,
            "size_bytes": path.stat().st_size}
