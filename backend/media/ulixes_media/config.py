"""Worker configuration from environment (and the repo .env for local development)."""
from __future__ import annotations

import os
import shutil
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]


def load_dotenv(path: Path = REPO_ROOT / ".env") -> None:
    """Minimal .env loader: KEY=VALUE lines, never overrides variables already set."""
    if not path.exists():
        return
    for line in path.read_text("utf8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())


def _tool(env: str, name: str) -> str:
    p = os.environ.get(env) or shutil.which(name)
    if not p:
        raise RuntimeError(f"{name} not found: set {env} or put {name} on PATH")
    return p


@dataclass(frozen=True)
class Config:
    database_url: str
    storage_dir: Path
    ffmpeg: str
    ffprobe: str
    max_source_duration_us: int
    proxy_height: int = 480
    heartbeat_seconds: float = 5.0
    stale_after_seconds: int = 120

    @staticmethod
    def from_env() -> "Config":
        load_dotenv()
        driver = os.environ.get("STORAGE_DRIVER", "local") or "local"
        if driver != "local":
            raise SystemExit(f"STORAGE_DRIVER={driver} is not implemented; only 'local' is supported (docs/DECISIONS.md D-040)")
        db = os.environ.get("DATABASE_URL")
        if not db:
            raise RuntimeError("DATABASE_URL is required")
        storage = Path(os.environ.get("STORAGE_LOCAL_DIR", ".data/objects"))
        if not storage.is_absolute():
            storage = REPO_ROOT / storage
        return Config(
            database_url=db,
            storage_dir=storage,
            ffmpeg=_tool("FFMPEG_PATH", "ffmpeg"),
            ffprobe=_tool("FFPROBE_PATH", "ffprobe"),
            max_source_duration_us=int(os.environ.get("MAX_SOURCE_DURATION_US", 2 * 3600 * 1_000_000)),
        )

    def object_path(self, key: str) -> Path:
        parts = key.split("/")
        if any(p in ("", ".", "..") for p in parts):
            raise ValueError(f"invalid object key {key}")
        p = (self.storage_dir / "objects").joinpath(*parts).resolve()
        if not str(p).startswith(str((self.storage_dir / "objects").resolve())):
            raise ValueError("object key escapes storage root")
        return p
