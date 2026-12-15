"""Rendering: caption cues, ASS escaping, crop geometry, deterministic compilation, and real FFmpeg renders
checked frame by frame (TIME-01 at render level, RENDER-01 caption layout incl. Devanagari, RENDER-02 sync)."""
import copy
import subprocess
from pathlib import Path

import numpy as np
import pytest

from ulixes_media import captions, fonts, reframe, render
from ulixes_media.compose import DEFAULT_STYLE
from ulixes_media.config import REPO_ROOT
from ulixes_media.media import MediaError

S = 1_000_000
PORTRAIT = REPO_ROOT / "fixtures" / "images" / "portrait-nasa-pd.jpg"


def test_export_quality_is_part_of_cache_key(monkeypatch):
    before = render.cache_key("org", {}, "source", "final", True)
    monkeypatch.setitem(render.PRESETS["final"], "crf", 20)
    assert before != render.cache_key("org", {}, "source", "final", True)


def comp(spans, *, canvas=(1080, 1920), fps=(30, 1), captions_on=True, tracks=None, style=None):
    return {
        "schema_version": 1, "revision": 1, "source_asset_id": "a", "transcript_version_id": "t",
        "canvas": {"width": canvas[0], "height": canvas[1], "fps_num": fps[0], "fps_den": fps[1]},
        "spans": [{"id": f"span-{i}", "source_start_us": a, "source_end_us": b} for i, (a, b) in enumerate(spans)],
        "captions": {"enabled": captions_on, "overrides": {}, "style": {**DEFAULT_STYLE, **(style or {})}},
        "crop_tracks": tracks or [], "overlays": [], "audio": {"gain_db": 0},
        "expected_output_duration_us": sum(b - a for a, b in spans),
    }


def word(i, a, b, text):
    return {"id": f"w{i:06d}", "source_start_us": a, "source_end_us": b, "text_original": text, "text_corrected": None,
            "language": "en", "speaker_id": None, "confidence": 0.9}


def steady_words(start_s, end_s, step=0.5):
    out, t, i = [], start_s * S, 0
    while t + int(step * S) <= end_s * S:
        i += 1
        out.append(word(i, t, t + int(step * 0.8 * S), f"w{i}" + ("." if i % 6 == 0 else "")))
        t += int(step * S)
    return out


# ---------------------------------------------------------------- captions (pure)

def test_cues_follow_output_clock_and_never_cross_cuts():
    words = steady_words(9, 41)
    c = comp([(10 * S, 20 * S), (30 * S, 40 * S)])
    cues = captions.build_cues(words, c)
    assert cues and cues[0].start_us >= 0 and cues[-1].end_us <= 20 * S
    for q in cues:
        assert not (q.start_us < 10 * S < q.end_us), "a cue spans the cut at output 10 s"
        assert len(q.lines) <= 2
    # source 32 s -> output 12 s (spec TIME-01 sample)
    w32 = next(w for w in words if w["source_start_us"] == 32 * S)
    owner = next(q for q in cues if any(wid == w32["id"] for wid, _, _ in q.words))
    assert next(s for wid, s, _ in owner.words if wid == w32["id"]) == 12 * S
    assert all(q.end_us <= n.start_us for q, n in zip(cues, cues[1:]))


def test_repeated_span_repeats_captions_and_overrides_apply():
    words = [word(1, 1 * S, 2 * S, "hello"), word(2, 2 * S, 3 * S, "world.")]
    c = comp([(0, 4 * S), (0, 4 * S)])
    c["captions"]["overrides"] = {"w000002": "there."}
    cues = captions.build_cues(words, c)
    texts = [q.text for q in cues]
    assert texts == ["hello there.", "hello there."]
    assert [q.start_us for q in cues] == [1 * S, 5 * S]


def test_lines_fit_measured_width_and_long_words_shrink():
    style = {**DEFAULT_STYLE, "font_size_px": 90}
    limit = captions.max_line_px(style, 1080)
    long_words = ["Supercalifragilisticexpialidociousness-Incorporated"] + ["and", "more", "words", "here."]
    words = [word(i + 1, i * 300_000, i * 300_000 + 250_000, t) for i, t in enumerate(long_words)]
    cues = captions.build_cues(words, comp([(0, 5 * S)], style=style))
    for q in cues:
        for line in q.lines:
            assert fonts.measure(line, 90 * q.scale) <= limit + 1
    assert cues[0].scale < 1


def test_devanagari_is_measured_with_its_own_font():
    assert fonts.runs("नमस्ते world") == [("devanagari", "नमस्ते "), ("latin", "world")]
    assert fonts.measure("नमस्ते", 60) > 60  # shaped with real glyphs, not zero-width
    ass = captions.to_ass([captions.Cue(0, S, ["नमस्ते दुनिया hello"])], comp([(0, S)]))
    assert "{\\fnNoto Sans Devanagari}नमस्ते दुनिया " in ass and "{\\fnNoto Sans}hello" in ass


def test_transcript_text_cannot_inject_ass_markup():
    evil = "{\\an8\\fs200}pwned \\N line"
    ass = captions.to_ass([captions.Cue(0, S, [evil])], comp([(0, S)]))
    dialogue = ass.splitlines()[-1]
    text = dialogue.split(",,", 1)[1]
    assert "\\an8" not in text and "\\fs200" not in text and "\\N" not in text
    assert text.count("{") == text.count("}") == 1  # only our own font tag


def test_srt_and_vtt_use_output_clock():
    cues = [captions.Cue(1_234_000, 3_500_000, ["a < b", "c"])]
    assert captions.to_srt(cues) == "1\n00:00:01,234 --> 00:00:03,500\na < b\nc\n\n"
    assert captions.to_vtt(cues) == "WEBVTT\n\n00:00:01.234 --> 00:00:03.500\na &lt; b\nc\n\n"


# ---------------------------------------------------------------- geometry and compilation (pure)

def test_crop_geometry_matches_spec_formula():
    w, h = reframe.crop_size(1920, 1080, 1080, 1920)
    assert (round(w * 1920), round(h * 1080)) == (608, 1080)  # 1080 * 9/16 = 607.5
    assert reframe.crop_size(1080, 1920, 1920, 1080) == (1.0, pytest.approx(1080 * 1080 / 1920 / 1920))
    assert not reframe.needs_crop(1920, 1080, 1920, 1080)
    px = reframe.to_pixels({"x": 0.99, "y": 0, "width": 0.31640625, "height": 1}, 1920, 1080)
    assert px[0] % 2 == 0 and px[2] + px[0] <= 1920 and px[2] % 2 == 0


def test_step_expression_holds_values():
    expr = reframe.step_expr([(0.0, 10, 0), (2.5, 300, 0), (4.0, 50, 0)], 1)
    assert expr == "if(lt(t,2.500000),10,if(lt(t,4.000000),300,50))"


def test_compilation_is_deterministic_and_free_of_user_text(tmp_path):
    src = render.Source(tmp_path / "in.mp4", 1920, 1080, True, "x")
    words = [word(1, 11 * S, 12 * S, "it's: [a,b];'quoted'"), word(2, 12 * S, 13 * S, "{\\an8}")]
    c = comp([(10 * S, 20 * S), (30 * S, 40 * S)],
             tracks=[{"span_id": "span-1", "mode": "manual", "keyframes": [{"source_time_us": 30 * S, "x": 0.34, "y": 0, "width": 0.31640625, "height": 1}]}])
    a = render.compile_plan(c, src, words)
    b = render.compile_plan(copy.deepcopy(c), src, copy.deepcopy(words))
    assert a.args == b.args and a.ass == b.ass
    graph = a.args[a.args.index("-filter_complex") + 1]
    assert "quoted" not in graph and "an8" not in graph and "subtitles=filename=subs.ass:fontsdir=fonts" in graph
    assert a.frames == 600 and a.audio_samples == 20 * 48_000
    assert a.duration_us == 20 * S


def test_rational_fps_frame_counts_cover_duration_within_one_frame(tmp_path):
    src = render.Source(tmp_path / "in.mp4", 1280, 720, True, "x")
    spans = [(0, 7_123_457), (20 * S, 31_000_001), (50 * S, 50_020_000)]
    plan = render.compile_plan(comp(spans, canvas=(1280, 720), fps=(30000, 1001), captions_on=False), src, [])
    total = sum(b - a for a, b in spans)
    assert 0 <= total - plan.duration_us < 1001 * S // 30000 + 1


# ---------------------------------------------------------------- real renders

@pytest.fixture(scope="session")
def sync_source(media_dir, ff):
    """4 min, 320x180, 30000/1001 fps: a white flash and a 1 kHz beep start together every 2 s."""
    out = media_dir / "sync.mp4"
    if not out.exists():
        subprocess.run([ff[0], "-v", "error", "-y",
                        "-f", "lavfi", "-i", "color=c=black:s=320x180:r=30000/1001:d=240,drawbox=c=white:t=fill:enable='lt(mod(t\\,2)\\,0.1)'",
                        "-f", "lavfi", "-i", "sine=f=1000:r=48000:d=240,volume=volume=0:enable='gte(mod(t\\,2)\\,0.1)'",
                        "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(out)],
                       check=True, timeout=300)
    return out


def _onsets_video(ff, path, fps):
    raw = subprocess.run([ff[0], "-v", "error", "-i", str(path), "-vf", "scale=16:16,format=gray", "-f", "rawvideo", "pipe:1"],
                         capture_output=True, check=True).stdout
    luma = np.frombuffer(raw, np.uint8).reshape(-1, 256).mean(axis=1)
    bright = luma > 128
    return [i / fps for i in range(len(bright)) if bright[i] and (i == 0 or not bright[i - 1])]


def _onsets_audio(ff, path):
    raw = subprocess.run([ff[0], "-v", "error", "-i", str(path), "-ac", "1", "-ar", "48000", "-f", "s16le", "pipe:1"],
                         capture_output=True, check=True).stdout
    x = np.abs(np.frombuffer(raw, np.int16).astype(np.float32))
    env = np.convolve(x, np.ones(96) / 96, mode="same") > 500
    return [i / 48000 for i in range(1, len(env)) if env[i] and not env[i - 1]]


def test_long_rational_source_keeps_av_sync_across_cuts(cfg, sync_source, ff, tmp_path):
    """RENDER-02: three spans from a 4-minute 29.97 fps source; every flash has its beep within 80 ms."""
    m = render.Source(sync_source, 320, 180, True, "x")
    spans = [(10 * S, 20 * S), (101_500_000, 111_500_000), (200 * S, 216 * S)]
    c = comp(spans, canvas=(640, 360), fps=(30000, 1001), captions_on=False)
    plan = render.compile_plan(c, m, [], preset="final")
    out = render.execute(cfg, plan, tmp_path / "w", lambda us: True)
    checks = render.verify(cfg, out, plan)
    total = sum(b - a for a, b in spans)
    assert 0 <= total - checks["duration_us"] < 1001 * S // 30000 + 1
    assert abs(checks["audio_duration_us"] - checks["duration_us"]) <= 80_000
    v = _onsets_video(ff, out, 30000 / 1001)
    a = _onsets_audio(ff, out)
    expected = [0, 2, 4, 6, 8, 10.5, 12.5, 14.5, 16.5, 18.5, 20, 22, 24, 26, 28, 30, 32, 34]
    assert len(v) == len(expected), v
    frame = 1001 / 30000
    worst = 0.0
    for e, vt in zip(expected, v):
        # position: cut placement and flash onset are each quantised to output frames
        assert abs(vt - e) < 2 * frame, (e, vt)
        nearest = min(a, key=lambda t: abs(t - vt))
        worst = max(worst, abs(nearest - vt))
    assert worst <= 0.08, f"worst A/V offset {worst * 1000:.1f} ms"
    print(f"RENDER-02 worst A/V offset {worst * 1000:.1f} ms over {len(v)} markers")


def test_time01_two_spans_render_exact_frames_and_crop(cfg, media_dir, ff, tmp_path):
    src_path = media_dir / "wide.mp4"
    subprocess.run([ff[0], "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=45",
                    "-f", "lavfi", "-i", "sine=d=45", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-shortest", str(src_path)], check=True, timeout=300)
    src = render.Source(src_path, 1920, 1080, True, "x")
    c = comp([(10 * S, 20 * S), (30 * S, 40 * S)], captions_on=False,
             tracks=[{"span_id": "span-1", "mode": "manual", "keyframes": [{"source_time_us": 30 * S, "x": 0.34, "y": 0, "width": 0.31640625, "height": 1}]}])
    plan = render.compile_plan(c, src, [], preset="preview")
    out = render.execute(cfg, plan, tmp_path / "w", lambda us: True)
    checks = render.verify(cfg, out, plan)
    assert checks["frames"] == 600 and checks["duration_us"] == 20 * S and (checks["width"], checks["height"]) == (540, 960)
    # Span 0 has no crop track -> fit: black letterbox bars above and below the 16:9 picture.
    f0 = subprocess.run([ff[0], "-v", "error", "-ss", "1", "-i", str(out), "-frames:v", "1", "-vf", "format=gray", "-f", "rawvideo", "pipe:1"],
                        capture_output=True, check=True).stdout
    g = np.frombuffer(f0, np.uint8).reshape(960, 540)
    assert g[:200].mean() < 20 and g[400:560].mean() > 40
    # Span 1 is cropped: picture fills the whole frame.
    f1 = subprocess.run([ff[0], "-v", "error", "-ss", "15", "-i", str(out), "-frames:v", "1", "-vf", "format=gray", "-f", "rawvideo", "pipe:1"],
                        capture_output=True, check=True).stdout
    assert np.frombuffer(f1, np.uint8).reshape(960, 540)[:200].mean() > 40


def test_render01_captions_stay_in_safe_area_with_devanagari(cfg, ff, media_dir, tmp_path):
    src_path = media_dir / "black.mp4"
    subprocess.run([ff[0], "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=1080x1920:r=30:d=4",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(src_path)], check=True)
    src = render.Source(src_path, 1080, 1920, False, "x")
    text = ["हिन्दी", "में", "क्षमा", "और", "श्रृंखला", "Pneumonoultramicroscopicsilicovolcanoconiosis-Extended", "end."]
    words = [word(i + 1, 100_000 + i * 200_000, 250_000 + i * 200_000, t) for i, t in enumerate(text)]
    style = {"font_size_px": 96, "safe_margin_x_px": 80, "safe_margin_y_px": 160}
    c = comp([(0, 3 * S)], style=style)
    plan = render.compile_plan(c, src, words, preset="final")
    assert plan.cues and all(len(q.lines) <= 2 for q in plan.cues)
    work = tmp_path / "w"
    work.mkdir()
    (work / "subs.ass").write_text(plan.ass, "utf8")
    fonts.copy_to(work / "fonts")
    r = subprocess.run([cfg.ffmpeg, "-hide_banner", "-nostdin", "-v", "warning", "-y", *plan.args], cwd=work, capture_output=True, text=True,
                       encoding="utf8", errors="replace", timeout=600)
    assert r.returncode == 0, r.stderr[-2000:]
    assert "not found" not in r.stderr.lower(), r.stderr  # libass reports missing glyphs / font fallbacks
    render.verify(cfg, work / "out.mp4", plan)
    for q in plan.cues:
        t = (q.start_us + q.end_us) / 2 / 1e6
        raw = subprocess.run([ff[0], "-v", "error", "-ss", f"{t:.3f}", "-i", str(work / "out.mp4"), "-frames:v", "1",
                              "-vf", "format=gray", "-f", "rawvideo", "pipe:1"], capture_output=True, check=True).stdout
        g = np.frombuffer(raw, np.uint8).reshape(1920, 1080)
        ys, xs = np.nonzero(g > 100)
        assert len(xs) > 500, f"no caption drawn for {q.text!r}"
        assert xs.min() >= 80 - 8 and xs.max() <= 1080 - 80 + 8, (q.text, xs.min(), xs.max())
        assert ys.max() <= 1920 - 160 + 8, (q.text, ys.max())


def test_verify_rejects_wrong_output(cfg, media_dir, tmp_path):
    src = render.Source(media_dir / "normal.mp4", 640, 360, True, "x")
    plan = render.compile_plan(comp([(0, 2 * S)], canvas=(640, 360), captions_on=False), src, [], preset="final")
    out = render.execute(cfg, plan, tmp_path / "w", lambda us: True)
    render.verify(cfg, out, plan)
    plan.frames += 1
    with pytest.raises(MediaError) as e:
        render.verify(cfg, out, plan)
    assert e.value.code == "render.verification_failed"


def test_silent_source_gets_silent_audio_track(cfg, media_dir, tmp_path):
    src = render.Source(media_dir / "silent.mp4", 320, 240, False, "x")
    plan = render.compile_plan(comp([(0, 1_500_000)], canvas=(320, 240), fps=(25, 1), captions_on=False), src, [], preset="final")
    checks = render.verify(cfg, render.execute(cfg, plan, tmp_path / "w", lambda us: True), plan)
    assert checks["frames"] == 37 and abs(checks["audio_duration_us"] - checks["duration_us"]) <= 80_000


@pytest.mark.skipif(not (PORTRAIT.exists() and reframe.YUNET.exists()), reason="face fixture or YuNet model missing")
def test_auto_framing_follows_face_and_resets_at_cuts(cfg, ff, tmp_path):
    out = tmp_path / "faces.mp4"
    g = ("[0:v]scale=-2:600,split[p1][p2];color=c=0x102040:s=1280x720:r=25:d=3[b1];color=c=0x204010:s=1280x720:r=25:d=3[b2];"
         "testsrc2=s=1280x720:r=25:d=3[b3];[b1][p1]overlay=80:60:shortest=1[s1];[b2][p2]overlay=820:60:shortest=1[s2];"
         "[s1][s2][b3]concat=n=3:v=1:a=0,format=yuv420p[v]")
    subprocess.run([ff[0], "-v", "error", "-y", "-loop", "1", "-framerate", "25", "-i", str(PORTRAIT), "-filter_complex", g,
                    "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", str(out)], check=True, timeout=120)
    shots = reframe.analyse(cfg, out, 0, 9 * S, 1280, 720)
    assert len(shots) == 3
    track, summary = reframe.auto_track(shots, {"id": "span-1", "source_start_us": 0, "source_end_us": 9 * S}, 1280, 720, 1080, 1920)
    xs = [(k["source_time_us"], k["x"]) for k in track["keyframes"]]
    assert xs[0][0] == 0 and 0.10 < xs[0][1] < 0.17           # face on the left
    assert xs[1][0] == 3 * S and xs[1][1] == pytest.approx(1 - 0.31641, abs=0.002)  # cut -> face on the right (clamped)
    assert len(xs) == 2                                        # faceless third shot holds the framing
    assert summary["framed_shots"] == 2 and summary["face_coverage"] == pytest.approx(0.667, abs=0.01)
    none_track, s2 = reframe.auto_track([reframe.Shot(0, [None, None])], {"id": "x", "source_start_us": 0, "source_end_us": S}, 1280, 720, 1080, 1920)
    assert none_track is None and s2["fallback"] == "fit"
