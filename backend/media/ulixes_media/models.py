"""Explicit ASR model management. Weights are never downloaded implicitly by a job.

    python -m ulixes_media.models download small      # or tiny / base / medium
    python -m ulixes_media.models list
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path

from .config import REPO_ROOT, load_dotenv

MODELS = {
    # name: (Hugging Face repo, approx download size, license)
    "tiny": ("Systran/faster-whisper-tiny", "75 MB", "MIT"),
    "base": ("Systran/faster-whisper-base", "145 MB", "MIT"),
    "small": ("Systran/faster-whisper-small", "485 MB", "MIT"),
    "medium": ("Systran/faster-whisper-medium", "1.5 GB", "MIT"),
}


class ModelMissing(Exception):
    pass


def models_dir() -> Path:
    load_dotenv()
    d = Path(os.environ.get("ASR_MODELS_DIR", ".data/models"))
    return d if d.is_absolute() else REPO_ROOT / d


def model_path(name: str) -> Path:
    if name not in MODELS:
        raise ModelMissing(f"Unknown ASR model '{name}'. Choose one of: {', '.join(MODELS)}.")
    p = models_dir() / f"faster-whisper-{name}"
    if not (p / "model.bin").exists():
        raise ModelMissing(f"Speech model '{name}' is not downloaded. Run: pnpm models:download {name}")
    return p


def download(name: str) -> Path:
    from huggingface_hub import snapshot_download

    repo, size, lic = MODELS[name]
    dest = models_dir() / f"faster-whisper-{name}"
    print(f"Downloading {repo} (~{size}, license {lic}) to {dest}")
    snapshot_download(repo_id=repo, local_dir=str(dest), allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.*", "preprocessor_config.json"])
    total = sum(f.stat().st_size for f in dest.rglob("*") if f.is_file())
    print(f"done: {total / 1e6:.0f} MB on disk")
    return dest


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("download")
    d.add_argument("name", choices=list(MODELS))
    sub.add_parser("list")
    a = ap.parse_args()
    if a.cmd == "download":
        download(a.name)
    else:
        for n, (repo, size, lic) in MODELS.items():
            try:
                model_path(n)
                state = "installed"
            except ModelMissing:
                state = "not downloaded"
            print(f"{n:7} {size:>7}  {lic}  {repo}  [{state}]")


if __name__ == "__main__":
    main()
