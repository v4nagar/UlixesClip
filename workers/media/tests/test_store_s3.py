"""S3 object store (STORAGE_DRIVER=s3) against moto's in-process S3 emulator.

moto implements the S3 API as documented; it is not RunPod. The live RunPod check is `pnpm storage:check:worker`.
"""
from __future__ import annotations

import os
import time
from pathlib import Path

import boto3
import pytest
from moto import mock_aws

from ulixes_media.store import S3Store

BUCKET = "test-volume"


@pytest.fixture
def store(tmp_path: Path):
    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1", aws_access_key_id="fake", aws_secret_access_key="fake")
        client.create_bucket(Bucket=BUCKET)
        yield S3Store(endpoint="", region="us-east-1", bucket=BUCKET, access_key_id="fake", secret_access_key="fake",
                      cache_dir=tmp_path / "cache", cache_max_bytes=10 * 1024 * 1024, work_root=tmp_path / "work", client=client)


def _file(tmp: Path, name: str, size: int) -> Path:
    p = tmp / name
    p.write_bytes(os.urandom(size))
    return p


def test_put_fetch_and_cache(store: S3Store, tmp_path: Path) -> None:
    src = _file(tmp_path, "a.mp4", 3 * 1024 * 1024)
    data = src.read_bytes()
    store.put_file(src, "orgs/o/exports/e/a.mp4")
    assert not src.exists()  # moved into the cache, not left in scratch
    assert store.size("orgs/o/exports/e/a.mp4") == len(data)
    assert store.fetch("orgs/o/exports/e/a.mp4").read_bytes() == data

    # A fresh cache downloads the object again.
    for p in (store.cache_dir).rglob("*"):
        if p.is_file():
            p.unlink()
    assert store.fetch("orgs/o/exports/e/a.mp4").read_bytes() == data
    assert store.size("orgs/o/missing") is None and not store.exists("orgs/o/missing")


def test_cache_stays_under_its_cap(store: S3Store, tmp_path: Path) -> None:
    for i in range(4):  # 4 x 4 MB through a 10 MB cache
        store.put_bytes(f"orgs/o/assets/a{i}/source", os.urandom(4 * 1024 * 1024))
    for i in range(4):
        store.fetch(f"orgs/o/assets/a{i}/source")
        time.sleep(0.01)
    total = sum(p.stat().st_size for p in store.cache_dir.rglob("*") if p.is_file())
    assert total <= 10 * 1024 * 1024
    assert store._cache_path("orgs/o/assets/a3/source").exists()  # most recent kept


def test_children_delete_prefix_and_usage(store: S3Store) -> None:
    store.put_bytes("orgs/o/clips/c1/preview-r1.mp4", b"x" * 10)
    store.put_bytes("orgs/o/clips/c1/preview-r2.mp4", b"y" * 20)
    store.put_bytes("orgs/o/assets/a1/source", b"z" * 30)
    store.put_bytes("orgs/o/assets/a1/transcripts/t.json", b"{}")
    assert {(e.name, e.is_dir) for e in store.children("orgs/o")} == {("clips", True), ("assets", True)}
    assert {(e.name, e.is_dir) for e in store.children("orgs/o/assets/a1")} == {("source", False), ("transcripts", True)}
    assert store.usage() == (62, 4)

    assert store.delete_prefix("orgs/o/clips/c1/preview-r1.mp4")  # a single object
    assert store.delete_prefix("orgs/o/assets/a1")  # a whole prefix
    assert store.children("orgs/o/assets/a1") == []
    assert not store.delete_prefix("orgs/o/assets/a1")  # nothing left: re-runs are harmless
    assert store.usage() == (20, 1)


def test_stale_multipart_uploads_are_aborted(store: S3Store) -> None:
    s3 = store.s3
    live = s3.create_multipart_upload(Bucket=BUCKET, Key="orgs/o/assets/live/source")["UploadId"]
    dead = s3.create_multipart_upload(Bucket=BUCKET, Key="orgs/o/assets/dead/source")["UploadId"]
    # moto reports every upload as started in 2010, so the age rule is checked with a grace period longer than that.
    assert store.discard_stale_multipart(set(), {live}, grace_s=100 * 365 * 86400) == 0
    assert store.discard_stale_multipart(set(), {live}, grace_s=0) == 1
    left = [u["UploadId"] for u in s3.list_multipart_uploads(Bucket=BUCKET).get("Uploads", [])]
    assert left == [live] and dead not in left


def test_scratch_dirs_of_finished_jobs_are_removed(store: S3Store) -> None:
    running, finished = "11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"
    a = store.work_dir("orgs/o/exports/e", running)
    b = store.work_dir("orgs/o/exports/e", finished)
    assert a.parent == store.work_root  # scratch is local, never in the bucket
    assert store.sweep_scratch({running}, grace_s=0) == 1
    assert a.exists() and not b.exists()


def test_keys_are_validated(store: S3Store) -> None:
    for bad in ("", "orgs//x", "orgs/../x", "/abs"):
        with pytest.raises(ValueError):
            store.put_bytes(bad, b"x")


def test_times_without_a_zone_are_utc() -> None:
    from datetime import datetime, timezone

    from ulixes_media.store import _utc_ts

    aware = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)
    assert _utc_ts(aware.replace(tzinfo=None)) == _utc_ts(aware) == aware.timestamp()
