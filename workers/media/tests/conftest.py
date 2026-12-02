import os
import subprocess
from pathlib import Path

import pytest

from ulixes_media.config import Config, load_dotenv, _tool

load_dotenv()


def _ff():
    return _tool("FFMPEG_PATH", "ffmpeg"), _tool("FFPROBE_PATH", "ffprobe")


@pytest.fixture(scope="session")
def ff():
    return _ff()


@pytest.fixture(scope="session")
def media_dir(tmp_path_factory, ff):
    """Synthetic fixtures generated with FFmpeg (no licensed media needed for container/timing tests)."""
    ffmpeg = ff[0]
    d = tmp_path_factory.mktemp("media")

    def gen(name, args):
        out = d / name
        subprocess.run([ffmpeg, "-v", "error", "-y", *args, str(out)], check=True, timeout=120)
        return out

    gen("normal.mp4", ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30000/1001:duration=3",
                       "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
                       "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
    gen("silent.mp4", ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=2",
                       "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"])
    gen("rotated.mp4", ["-display_rotation", "90", "-i", str(d / "silent.mp4"), "-c", "copy"])
    gen("audio_only.m4a", ["-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac"])
    corrupt = d / "corrupt.mp4"
    corrupt.write_bytes(b"\x00\x00\x00\x18ftypmp42" + os.urandom(4096))
    truncated = d / "truncated.mp4"
    truncated.write_bytes((d / "normal.mp4").read_bytes()[:3000])
    return d


@pytest.fixture
def cfg(tmp_path, ff):
    return Config(
        database_url=os.environ.get("TEST_DATABASE_URL", ""),
        storage_dir=tmp_path / "storage",
        ffmpeg=ff[0],
        ffprobe=ff[1],
        max_source_duration_us=2 * 3600 * 1_000_000,
        heartbeat_seconds=0.5,
    )
