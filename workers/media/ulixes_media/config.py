"""Worker configuration from environment (and the repo .env for local development)."""
from __future__ import annotations

import os
import shutil
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path
from typing import Any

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


def _dir(p: str) -> Path:
    path = Path(p)
    return path if path.is_absolute() else REPO_ROOT / path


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
    storage_driver: str = "local"
    #: endpoint, region, bucket, access_key_id, secret_access_key (STORAGE_DRIVER=s3)
    s3: dict[str, str] | None = None
    #: S3 only: local copies of inputs (size-capped) and job scratch directories
    cache_dir: Path | None = None
    cache_max_bytes: int = 20 * 1024**3
    work_root: Path | None = None

    @staticmethod
    def from_env() -> "Config":
        load_dotenv()
        driver = os.environ.get("STORAGE_DRIVER", "local") or "local"
        if driver not in ("local", "s3"):
            raise SystemExit(f"STORAGE_DRIVER={driver} is not supported; use 'local' or 's3'")
        s3 = None
        if driver == "s3":
            names = {"endpoint": "S3_ENDPOINT", "region": "S3_REGION", "bucket": "S3_BUCKET",
                     "access_key_id": "S3_ACCESS_KEY_ID", "secret_access_key": "S3_SECRET_ACCESS_KEY"}
            missing = [v for v in names.values() if not os.environ.get(v)]
            if missing:
                raise SystemExit(f"STORAGE_DRIVER=s3 needs {', '.join(missing)}")
            s3 = {k: os.environ[v] for k, v in names.items()}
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
            storage_driver=driver,
            s3=s3,
            cache_dir=_dir(os.environ.get("STORAGE_CACHE_DIR", ".data/cache")),
            cache_max_bytes=int(float(os.environ.get("STORAGE_CACHE_GB", "20")) * 1024**3),
            work_root=_dir(os.environ.get("STORAGE_WORK_DIR", ".data/work")),
        )

    @cached_property
    def store(self) -> Any:
        """The object store jobs read and write through (store.py)."""
        from .store import LocalStore, S3Store

        if self.storage_driver == "s3":
            return S3Store(**self.s3, cache_dir=self.cache_dir or REPO_ROOT / ".data/cache",  # type: ignore[arg-type]
                           cache_max_bytes=self.cache_max_bytes, work_root=self.work_root or REPO_ROOT / ".data/work")
        return LocalStore(self.storage_dir)

    def object_path(self, key: str) -> Path:
        parts = key.split("/")
        if any(p in ("", ".", "..") for p in parts):
            raise ValueError(f"invalid object key {key}")
        p = (self.storage_dir / "objects").joinpath(*parts).resolve()
        if not str(p).startswith(str((self.storage_dir / "objects").resolve())):
            raise ValueError("object key escapes storage root")
        return p
