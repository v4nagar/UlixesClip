"""MEDIA-01 (container level): real ffprobe/ffmpeg against synthetic fixtures."""
import pytest

from ulixes_media.media import MediaError, decode_check, make_proxy, make_thumbnail, probe


def test_probe_normal(cfg, media_dir):
    r = probe(cfg, media_dir / "normal.mp4")
    assert (r.width, r.height, r.rotation) == (640, 360, 0)
    assert (r.fps_num, r.fps_den) == (30000, 1001)
    assert r.has_audio is True
    assert abs(r.duration_us - 3_000_000) < 100_000
    assert isinstance(r.duration_us, int)


def test_probe_silent(cfg, media_dir):
    r = probe(cfg, media_dir / "silent.mp4")
    assert r.has_audio is False
    assert (r.fps_num, r.fps_den) == (25, 1)


def test_probe_rotated_reports_display_dimensions(cfg, media_dir):
    r = probe(cfg, media_dir / "rotated.mp4")
    assert r.rotation in (90, 270)
    assert (r.width, r.height) == (240, 320)


@pytest.mark.parametrize("name,code", [("corrupt.mp4", "media.unreadable"), ("audio_only.m4a", "media.no_video")])
def test_probe_rejects_bad_input(cfg, media_dir, name, code):
    with pytest.raises(MediaError) as e:
        probe(cfg, media_dir / name)
    assert e.value.code == code


def test_truncated_file_is_rejected(cfg, media_dir):
    with pytest.raises(MediaError):
        probe(cfg, media_dir / "truncated.mp4")
        decode_check(cfg, media_dir / "truncated.mp4")


def test_proxy_and_thumbnail(cfg, media_dir, tmp_path):
    src = media_dir / "rotated.mp4"
    info = probe(cfg, src)
    seen = []
    make_proxy(cfg, src, tmp_path / "p.mp4", info.duration_us, lambda us: seen.append(us) or True)
    p = probe(cfg, tmp_path / "p.mp4")
    assert (p.width, p.height, p.rotation) == (240, 320, 0)  # rotation applied, display-oriented
    assert abs(p.duration_us - info.duration_us) < 100_000
    assert seen and max(seen) <= info.duration_us
    make_thumbnail(cfg, src, tmp_path / "t.jpg", info.duration_us)
    assert (tmp_path / "t.jpg").stat().st_size > 500
