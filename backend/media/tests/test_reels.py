"""Real multi-moment render: reordered/repeated video, caption clock and audio length."""
import subprocess

import numpy as np

from ulixes_media import captions, render
from ulixes_media.compose import initial_composition


def test_reel_renders_selected_order_repeats_and_caption_clock(cfg, ff, tmp_path):
    source = tmp_path / "moments.mp4"
    subprocess.run([ff[0], "-v", "error", "-y", "-f", "lavfi", "-i",
                    "color=red:s=320x240:r=30:d=3,drawbox=c=blue:t=fill:enable='gte(t,1)',drawbox=c=lime:t=fill:enable='gte(t,2)'",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(source)],
                   check=True, timeout=60)
    c = initial_composition(asset_id="a", transcript_version_id="t", aspect="16:9", fps_num=30, fps_den=1,
                            start_us=0, end_us=3_000_000, asset_duration_us=3_000_000)
    c["canvas"].update(width=320, height=240)
    c["spans"] = [{"id": "last", "source_start_us": 2_000_000, "source_end_us": 3_000_000},
                  {"id": "first", "source_start_us": 0, "source_end_us": 1_000_000},
                  {"id": "again", "source_start_us": 2_000_000, "source_end_us": 3_000_000}]
    words = [{"id": "early", "source_start_us": 100_000, "source_end_us": 700_000, "text_original": "First.", "text_corrected": None},
             {"id": "late", "source_start_us": 2_100_000, "source_end_us": 2_700_000, "text_original": "Last.", "text_corrected": None}]
    c["captions"]["style"].update(font_size_px=18, safe_margin_x_px=15, safe_margin_y_px=15)
    src = render.Source(source, 320, 240, True, "reel-test")
    plan = render.compile_plan(c, src, words)
    output = render.execute(cfg, plan, tmp_path / "out", lambda _: True)
    checked = render.verify(cfg, output, plan)
    assert checked["frames"] == 90 and checked["duration_us"] == 3_000_000
    for position, channel in [(0.5, 1), (1.5, 0), (2.5, 1)]:
        raw = subprocess.run([ff[0], "-v", "error", "-ss", str(position), "-i", str(output), "-frames:v", "1",
                              "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], capture_output=True, check=True).stdout
        pixel = np.frombuffer(raw, np.uint8).reshape(240, 320, 3)[120, 160]
        assert pixel[channel] > 200 and all(pixel[i] < 50 for i in range(3) if i != channel), pixel
    cues = captions.build_cues(words, c)
    assert [q.text for q in cues] == ["Last.", "First.", "Last."]
    assert [q.start_us for q in cues] == [100_000, 1_100_000, 2_100_000]
    assert "00:00:02,100" in captions.to_srt(cues)
