"""Object storage for the media worker (D-042).

Jobs work on local files (ffmpeg, ASR), so every driver hands out local paths:

- LocalStore: objects live under STORAGE_LOCAL_DIR/objects; a key *is* a local path. Behaviour is unchanged from
  before the S3 driver existed (scratch directories sit next to the objects as `.work-<job>`).
- S3Store: objects live in an S3-compatible bucket (a RunPod network volume here). Inputs are downloaded into a
  size-capped local cache (keys are immutable, so a cached copy never goes stale); outputs are written to a local
  scratch directory and uploaded. RunPod has no DeleteObjects, so prefixes are deleted one object at a time.

Keys are built from database UUIDs only, never from user input.
"""
from __future__ import annotations

import logging
import os
import shutil
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

log = logging.getLogger("ulixes.store")


def _utc_ts(dt: Any) -> float:
    """S3 times are UTC; some services omit the zone, and a naive datetime would be read as local time."""
    from datetime import timezone

    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp()


def check_key(key: str) -> list[str]:
    parts = key.split("/")
    if not key or any(p in ("", ".", "..") for p in parts):
        raise ValueError(f"invalid object key {key}")
    return parts


@dataclass(frozen=True)
class Entry:
    """A direct child of a prefix: a file, or a 'directory' (a deeper prefix). mtime is the newest object inside."""
    name: str
    is_dir: bool
    mtime: float


class LocalStore:
    driver = "local"

    def __init__(self, storage_dir: Path):
        self.storage_dir = storage_dir
        self.root = storage_dir / "objects"

    def path(self, key: str) -> Path:
        p = self.root.joinpath(*check_key(key)).resolve()
        if not str(p).startswith(str(self.root.resolve())):
            raise ValueError("object key escapes storage root")
        return p

    # -- reading
    def fetch(self, key: str) -> Path:
        return self.path(key)

    def size(self, key: str) -> int | None:
        p = self.path(key)
        return p.stat().st_size if p.is_file() else None

    def exists(self, key: str) -> bool:
        return self.path(key).is_file()

    def read_bytes(self, key: str) -> bytes:
        return self.path(key).read_bytes()

    def get_file(self, key: str, dest: Path) -> None:
        shutil.copyfile(self.path(key), dest)

    # -- writing (atomic: a reader sees the old object or the whole new one)
    def put_file(self, src: Path, key: str) -> None:
        dest = self.path(key)
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.replace(src, dest)
        except OSError:  # different volume: copy next to the destination, then swap
            tmp = dest.with_name(f".{dest.name}.{uuid.uuid4().hex}.tmp")
            shutil.copyfile(src, tmp)
            os.replace(tmp, dest)

    def put_bytes(self, key: str, data: bytes) -> None:
        dest = self.path(key)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(f".{dest.name}.{uuid.uuid4().hex}.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, dest)

    def work_dir(self, base_key: str, job_id: str) -> Path:
        d = self.path(f"{base_key}/.work-{job_id}")
        d.mkdir(parents=True, exist_ok=True)
        return d

    # -- sweeping
    def delete_prefix(self, prefix: str) -> bool:
        """Removes everything under prefix (or the single object). True if something was there and is now gone."""
        p = self.path(prefix)
        if not p.exists():
            return False
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)
        else:
            try:
                p.unlink()
            except OSError as e:  # e.g. file still open on Windows; the next sweep retries
                log.warning("could not remove %s: %s", p, e)
        return not p.exists()

    def children(self, prefix: str) -> list[Entry]:
        d = self.path(prefix) if prefix else self.root
        if not d.is_dir():
            return []
        out = []
        for c in d.iterdir():
            try:
                out.append(Entry(c.name, c.is_dir(), c.stat().st_mtime))
            except FileNotFoundError:
                continue
        return out

    def discard_stale_multipart(self, live_session_ids: set[str], live_upload_ids: set[str], grace_s: float) -> int:
        """Removes staging directories of upload sessions that can no longer receive parts."""
        mp = self.storage_dir / "multipart"
        n = 0
        if mp.is_dir():
            for d in mp.iterdir():
                if d.is_dir() and len(d.name) == 36 and d.name not in live_session_ids:
                    shutil.rmtree(d, ignore_errors=True)
                    n += not d.exists()
        return n

    def usage(self) -> tuple[int, int]:
        total = count = 0
        if self.root.is_dir():
            for dirpath, _dirs, files in os.walk(self.root):
                for f in files:
                    try:
                        total += os.stat(os.path.join(dirpath, f)).st_size
                        count += 1
                    except FileNotFoundError:
                        pass
        return total, count

    def sweep_scratch(self, running_job_ids: set[str], grace_s: float) -> int:
        return 0  # local scratch directories live under the objects tree and are swept with it


class S3Store:
    driver = "s3"

    def __init__(self, *, endpoint: str, region: str, bucket: str, access_key_id: str, secret_access_key: str,
                 cache_dir: Path, cache_max_bytes: int, work_root: Path, client: Any = None):
        self.bucket = bucket
        self.cache_dir = cache_dir
        self.cache_max_bytes = cache_max_bytes
        self.work_root = work_root
        if client is None:
            import boto3  # only needed when STORAGE_DRIVER=s3
            from botocore.config import Config as BotoConfig

            client = boto3.client(
                "s3", endpoint_url=endpoint, region_name=region,
                aws_access_key_id=access_key_id, aws_secret_access_key=secret_access_key,
                config=BotoConfig(
                    s3={"addressing_style": "path"},
                    retries={"max_attempts": 5, "mode": "standard"},
                    read_timeout=900, connect_timeout=30,
                    # S3-compatible services do not all accept the newer default streaming checksums.
                    request_checksum_calculation="when_required", response_checksum_validation="when_required",
                ),
            )
        self.s3 = client
        from boto3.s3.transfer import TransferConfig

        # RunPod: single PUT up to 500 MB and parts up to 500 MB; 64 MB parts stay well inside both.
        self.transfer = TransferConfig(multipart_threshold=64 * 1024 * 1024, multipart_chunksize=64 * 1024 * 1024, max_concurrency=4)

    @staticmethod
    def _missing(e: Exception) -> bool:
        r = getattr(e, "response", None) or {}
        return r.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound") or r.get("ResponseMetadata", {}).get("HTTPStatusCode") == 404

    # -- reading
    def _cache_path(self, key: str) -> Path:
        return self.cache_dir.joinpath(*check_key(key))

    def fetch(self, key: str) -> Path:
        """Local copy of the object (downloaded once; keys are immutable)."""
        p = self._cache_path(key)
        if p.is_file():
            try:
                os.utime(p)  # recently used: evicted last
            except OSError:
                pass
            return p
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(f".{p.name}.{uuid.uuid4().hex}.part")
        try:
            self.s3.download_file(self.bucket, key, str(tmp), Config=self.transfer)
            os.replace(tmp, p)
        finally:
            tmp.unlink(missing_ok=True)
        self._evict(keep=p)
        return p

    def _evict(self, keep: Path) -> None:
        files = []
        for dirpath, _dirs, names in os.walk(self.cache_dir):
            for n in names:
                fp = Path(dirpath) / n
                try:
                    st = fp.stat()
                    files.append((st.st_mtime, st.st_size, fp))
                except FileNotFoundError:
                    pass
        total = sum(f[1] for f in files)
        for _m, size, fp in sorted(files):
            if total <= self.cache_max_bytes:
                break
            if fp == keep:
                continue
            try:
                fp.unlink()
                total -= size
            except OSError:  # in use by another job (Windows); try again next time
                pass

    def size(self, key: str) -> int | None:
        try:
            return int(self.s3.head_object(Bucket=self.bucket, Key="/".join(check_key(key)))["ContentLength"])
        except Exception as e:
            if self._missing(e):
                return None
            raise

    def exists(self, key: str) -> bool:
        return self.size(key) is not None

    def read_bytes(self, key: str) -> bytes:
        return self.s3.get_object(Bucket=self.bucket, Key="/".join(check_key(key)))["Body"].read()

    def get_file(self, key: str, dest: Path) -> None:
        shutil.copyfile(self.fetch(key), dest)

    # -- writing
    def put_file(self, src: Path, key: str) -> None:
        self.s3.upload_file(str(src), self.bucket, "/".join(check_key(key)), Config=self.transfer)
        # Keep the bytes we just produced as the cached copy (moves, not copies, when possible).
        c = self._cache_path(key)
        try:
            c.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), c)
        except OSError:
            Path(src).unlink(missing_ok=True)

    def put_bytes(self, key: str, data: bytes) -> None:
        self.s3.put_object(Bucket=self.bucket, Key="/".join(check_key(key)), Body=data)

    def work_dir(self, base_key: str, job_id: str) -> Path:
        d = self.work_root / str(job_id)
        d.mkdir(parents=True, exist_ok=True)
        return d

    # -- listing and sweeping
    def _list(self, prefix: str) -> Iterator[dict[str, Any]]:
        token = None
        while True:
            kw: dict[str, Any] = {"Bucket": self.bucket, "Prefix": prefix}
            if token:
                kw["ContinuationToken"] = token
            r = self.s3.list_objects_v2(**kw)
            yield from r.get("Contents", [])
            if not r.get("IsTruncated"):
                return
            nxt = r.get("NextContinuationToken")
            if not nxt or nxt == token:
                return
            token = nxt

    def delete_prefix(self, prefix: str) -> bool:
        check_key(prefix)
        keys = [o["Key"] for o in self._list(prefix + "/")]
        try:
            self.s3.head_object(Bucket=self.bucket, Key=prefix)
            keys.append(prefix)
        except Exception as e:
            if not self._missing(e):
                raise
        if not keys:
            return False
        # Deepest first, so directory entries (RunPod lists empty directories) go after their contents.
        for k in sorted(keys, key=lambda k: (-k.count("/"), -len(k))):
            try:
                self.s3.delete_object(Bucket=self.bucket, Key=k)
            except Exception as e:
                if not self._missing(e):
                    raise
        cached = self._cache_path(prefix)
        if cached.is_dir():
            shutil.rmtree(cached, ignore_errors=True)
        else:
            cached.unlink(missing_ok=True)
        return not any(True for o in self._list(prefix + "/") if not o["Key"].endswith("/"))

    def children(self, prefix: str) -> list[Entry]:
        base = (prefix + "/") if prefix else ""
        found: dict[str, Entry] = {}
        for o in self._list(base):
            rest = o["Key"][len(base):]
            if not rest:
                continue
            name, sep, tail = rest.partition("/")
            is_dir = bool(sep)
            m = _utc_ts(o["LastModified"])
            cur = found.get(name)
            found[name] = Entry(name, is_dir or (cur.is_dir if cur else False), max(m, cur.mtime if cur else m))
        return list(found.values())

    def discard_stale_multipart(self, live_session_ids: set[str], live_upload_ids: set[str], grace_s: float) -> int:
        """Aborts multipart uploads no open session owns (abandoned, expired or lost races)."""
        n = 0
        kw: dict[str, Any] = {"Bucket": self.bucket}
        while True:
            r = self.s3.list_multipart_uploads(**kw)
            for u in r.get("Uploads", []):
                old = time.time() - _utc_ts(u["Initiated"]) > grace_s
                if u["UploadId"] not in live_upload_ids and old:
                    try:
                        self.s3.abort_multipart_upload(Bucket=self.bucket, Key=u["Key"], UploadId=u["UploadId"])
                        n += 1
                    except Exception as e:
                        if not self._missing(e):
                            raise
            if not r.get("IsTruncated"):
                return n
            kw.update(KeyMarker=r.get("NextKeyMarker"), UploadIdMarker=r.get("NextUploadIdMarker"))

    def usage(self) -> tuple[int, int]:
        total = count = 0
        for o in self._list(""):
            if o["Key"].endswith("/"):
                continue
            total += int(o.get("Size", 0))
            count += 1
        return total, count

    def sweep_scratch(self, running_job_ids: set[str], grace_s: float) -> int:
        """Local scratch directories of jobs that are no longer running (crashed or killed workers)."""
        n = 0
        if self.work_root.is_dir():
            for d in self.work_root.iterdir():
                try:
                    old = time.time() - d.stat().st_mtime > grace_s
                except FileNotFoundError:
                    continue
                if d.name not in running_job_ids and old:
                    shutil.rmtree(d, ignore_errors=True)
                    n += not d.exists()
        return n
