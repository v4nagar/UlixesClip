"""Bundled caption fonts and script-aware text measurement.

The same font files are used to measure captions here and to render them with libass (FFmpeg `subtitles`),
and both shape text with HarfBuzz, so measured widths match what is drawn. Each font covers one script, so
text is split into script runs and each run is measured/rendered with its own face.
Provenance and licenses: assets/fonts/PROVENANCE.md.
"""
from __future__ import annotations

import hashlib
import shutil
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from .config import REPO_ROOT

FONT_DIR = REPO_ROOT / "assets" / "fonts"


@dataclass(frozen=True)
class Face:
    file: str
    family: str  # family name libass matches (Bold=-1 selects the bold face we ship)


BUNDLES: dict[str, dict[str, Face]] = {
    "default-sans": {
        "latin": Face("NotoSans-Bold.ttf", "Noto Sans"),
        "devanagari": Face("NotoSansDevanagari-Bold.ttf", "Noto Sans Devanagari"),
    }
}
DEFAULT_BUNDLE = "default-sans"


def _is_deva(ch: str) -> bool:
    o = ord(ch)
    return 0x0900 <= o <= 0x097F or 0xA8E0 <= o <= 0xA8FF or 0x1CD0 <= o <= 0x1CFF


def runs(text: str) -> list[tuple[str, str]]:
    """Splits text into (script, substring) runs. Spaces, joiners and combining marks stay with the
    current run so clusters are never split across fonts."""
    out: list[tuple[str, str]] = []
    for ch in text:
        if _is_deva(ch):
            script = "devanagari"
        elif ch.isspace() or ch in "‌‍" or (out and 0x0300 <= ord(ch) <= 0x036F):
            script = out[-1][0] if out else "latin"
        else:
            script = "latin"
        if out and out[-1][0] == script:
            out[-1] = (script, out[-1][1] + ch)
        else:
            out.append((script, ch))
    return out


def bundle(font_asset_id: str) -> dict[str, Face]:
    return BUNDLES.get(font_asset_id) or BUNDLES[DEFAULT_BUNDLE]


@lru_cache(maxsize=8)
def _hb_font(file: str):
    import uharfbuzz as hb

    face = hb.Face((FONT_DIR / file).read_bytes())
    font = hb.Font(face)
    return font, face.upem


def measure(text: str, size_px: float, font_asset_id: str = DEFAULT_BUNDLE) -> float:
    """Advance width in pixels of `text` at `size_px` (em size), shaped with HarfBuzz per script run."""
    import uharfbuzz as hb

    total = 0.0
    faces = bundle(font_asset_id)
    for script, part in runs(text):
        font, upem = _hb_font(faces[script].file)
        buf = hb.Buffer()
        buf.add_str(part)
        buf.guess_segment_properties()
        hb.shape(font, buf)
        total += sum(p.x_advance for p in buf.glyph_positions) * size_px / upem
    return total


@lru_cache(maxsize=1)
def bundle_version() -> str:
    """Content hash of every shipped font file; part of render cache keys."""
    h = hashlib.sha256()
    for f in sorted(FONT_DIR.glob("*.ttf")):
        h.update(f.name.encode())
        h.update(hashlib.sha256(f.read_bytes()).digest())
    return h.hexdigest()[:16]


def copy_to(dest: Path) -> Path:
    """Copies the font files into a render work dir so the filter graph can use a constant relative path."""
    dest.mkdir(parents=True, exist_ok=True)
    for f in FONT_DIR.glob("*.ttf"):
        shutil.copyfile(f, dest / f.name)
    return dest
