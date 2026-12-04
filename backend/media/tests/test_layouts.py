"""Split-screen golden pixels, caption safe area, timing and preview/export agreement."""
import copy
import subprocess

import numpy as np
import pytest

from ulixes_media import render
from ulixes_media.compose import initial_composition
from ulixes_media.timeline import validate_composition

S = 1_000_000


def composition(mode, canvas=(640, 960)):
    c = initial_composition(asset_id="a", transcript_version_id="t", aspect="9:16", fps_num=30000, fps_den=1001,
                            start_us=0, end_us=2*S, asset_duration_us=4*S)
    c["schema_version"] = 2
    c["canvas"].update(width=canvas[0], height=canvas[1])
    c["layout"] = {"mode": mode, "panels": [{"x": 0, "y": 0, "width": 0.5, "height": 1},
                                           {"x": 0.5, "y": 0, "width": 0.5, "height": 1}]}
    c["spans"] = [{"id": "b", "source_start_us": 2*S, "source_end_us": 3*S},
                  {"id": "a", "source_start_us": 0, "source_end_us": S}]
    c["captions"]["style"].update(font_size_px=32, safe_margin_x_px=30, safe_margin_y_px=40)
    return c


@pytest.fixture(scope="module")
def split_source(tmp_path_factory, ff):
    path = tmp_path_factory.mktemp("layout-source") / "red-blue.mp4"
    subprocess.run([ff[0], "-v", "error", "-y", "-f", "lavfi", "-i",
                    "color=red:s=640x360:r=30000/1001:d=4,drawbox=x=320:y=0:w=320:h=360:c=blue:t=fill",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(path)],
                   check=True, timeout=60)
    return render.Source(path, 640, 360, True, "layout-test")


@pytest.mark.parametrize("mode", ["stacked", "side_by_side"])
@pytest.mark.parametrize("preset", ["preview", "final"])
def test_layout_golden_pixels_captions_and_timing(cfg, ff, tmp_path, split_source, mode, preset):
    c = composition(mode)
    assert validate_composition(c, 4*S) == []
    words = [{"id": "w1", "source_start_us": 2*S, "source_end_us": 3*S,
              "text_original": "Two speakers", "text_corrected": None}]
    plan = render.compile_plan(c, split_source, words, preset=preset)
    output = render.execute(cfg, plan, tmp_path / "render", lambda _: True)
    checked = render.verify(cfg, output, plan)
    assert checked["frames"] == 59
    assert abs(checked["audio_duration_us"] - checked["duration_us"]) <= 80_000
    raw = subprocess.run([ff[0], "-v", "error", "-ss", "0.5", "-i", str(output), "-frames:v", "1",
                          "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], capture_output=True, check=True).stdout
    image = np.frombuffer(raw, np.uint8).reshape(plan.height, plan.width, 3)
    if mode == "stacked":
        first, second = image[plan.height//4, plan.width//2], image[3*plan.height//4, plan.width//2]
    else:
        first, second = image[plan.height//2, plan.width//4], image[plan.height//2, 3*plan.width//4]
    assert first[0] > 200 and first[1] < 50 and first[2] < 50, first
    assert second[2] > 200 and second[0] < 50 and second[1] < 50, second
    # Neither source half contains white: white pixels must be caption glyphs, inside the canvas safe area.
    yy, xx = np.where(np.all(image > 190, axis=2))
    scale = render.PRESETS[preset]["scale"]
    assert len(xx) > 20
    assert xx.min() >= 30*scale - 2 and xx.max() <= plan.width - 30*scale + 2
    assert yy.min() >= 40*scale - 2 and yy.max() <= plan.height - 40*scale + 2


@pytest.mark.parametrize("mode", ["stacked", "side_by_side"])
def test_odd_half_dimensions_and_tiny_rectangles_render(cfg, tmp_path, split_source, mode):
    c = composition(mode, (322, 242))
    c["layout"]["panels"][0] = {"x": 0, "y": 0, "width": 0.01, "height": 1}
    c["captions"]["enabled"] = False
    plan = render.compile_plan(c, split_source, [], preset="preview")
    output = render.execute(cfg, plan, tmp_path / "odd", lambda _: True)
    checked = render.verify(cfg, output, plan)
    assert (checked["width"], checked["height"]) == render.output_size(c["canvas"], "preview")


def test_layout_cache_identity_and_original_audio(split_source):
    c = composition("stacked")
    plan = render.compile_plan(c, split_source, [], burn_captions=False)
    assert plan.audio_samples == plan.frames * 1001 * 48000 // 30000
    assert plan.args == render.compile_plan(copy.deepcopy(c), split_source, [], burn_captions=False).args
    key = render.cache_key("org", c, "source", "final", False)
    c["layout"]["panels"].reverse()
    assert render.cache_key("org", c, "source", "final", False) != key
