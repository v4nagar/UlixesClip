"""asset.probe job against real PostgreSQL (TEST_DATABASE_URL) and real FFmpeg.

The test database schema is dropped and rebuilt from infra/migrations.
"""
import hashlib
import os
import shutil
import uuid

import psycopg
import pytest

from ulixes_media.config import REPO_ROOT
from ulixes_media.jobs import connect
from ulixes_media.worker import run_one

URL = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="TEST_DATABASE_URL not set (db tests reported as NOT RUN)")


@pytest.fixture(scope="module")
def db():
    assert "test" in URL, "refusing to reset a non-test database"
    with psycopg.connect(URL, autocommit=True) as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")
        for f in sorted((REPO_ROOT / "infra" / "migrations").glob("*.sql")):
            c.execute(f.read_text("utf8"))
    conn = connect(URL)
    yield conn
    conn.close()


def seed(db, cfg, src, *, sha=None, state="VALIDATING"):
    org = db.execute("INSERT INTO organizations (name) VALUES ('t') RETURNING id").fetchone()["id"]
    asset_id = uuid.uuid4()
    key = f"orgs/{org}/assets/{asset_id}/source"
    dest = cfg.object_path(key)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(src, dest)
    data = dest.read_bytes()
    db.execute(
        """INSERT INTO assets (organization_id, id, object_key, original_filename, mime_type, size_bytes, sha256, state)
           VALUES (%s,%s,%s,'x.mp4','video/mp4',%s,%s,%s)""",
        (org, asset_id, key, len(data), sha or hashlib.sha256(data).hexdigest(), state),
    )
    db.execute(
        """INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash)
           VALUES (%s,%s,'asset.probe',%s,'QUEUED','{}','h')""",
        (org, f"asset.probe:{asset_id}", asset_id),
    )
    return org, asset_id


def asset(db, org, aid):
    return db.execute("SELECT * FROM assets WHERE organization_id=%s AND id=%s", (org, aid)).fetchone()


def job(db, org, aid):
    return db.execute("SELECT * FROM jobs WHERE organization_id=%s AND resource_id=%s", (org, aid)).fetchone()


def test_valid_video_becomes_ready_with_playable_proxy(db, cfg, media_dir):
    cfg = cfg.__class__(**{**cfg.__dict__, "database_url": URL})
    org, aid = seed(db, cfg, media_dir / "normal.mp4")
    assert run_one(cfg, db, ["asset.probe"])
    a = asset(db, org, aid)
    assert a["state"] == "READY", a["failure"]
    assert (a["width"], a["height"], a["fps_num"], a["fps_den"], a["has_audio"]) == (640, 360, 30000, 1001, True)
    assert cfg.object_path(a["artifacts"]["proxy"]).stat().st_size > 1000
    assert cfg.object_path(a["artifacts"]["thumbnail"]).exists()
    j = job(db, org, aid)
    assert j["state"] == "SUCCEEDED" and j["attempt"] == 1
    topics = [r["topic"] for r in db.execute("SELECT topic FROM outbox_events WHERE resource_id=%s ORDER BY id", (aid,))]
    assert "asset.ready" in topics
    assert not list(cfg.object_path(f"orgs/{org}/assets/{aid}").glob(".work-*"))


def test_corrupt_video_fails_permanently_with_reason(db, cfg, media_dir):
    cfg = cfg.__class__(**{**cfg.__dict__, "database_url": URL})
    org, aid = seed(db, cfg, media_dir / "corrupt.mp4")
    run_one(cfg, db, ["asset.probe"])
    a = asset(db, org, aid)
    assert a["state"] == "FAILED" and a["failure"]["code"] == "media.unreadable"
    assert job(db, org, aid)["state"] == "FAILED"


def test_checksum_mismatch_is_detected(db, cfg, media_dir):
    cfg = cfg.__class__(**{**cfg.__dict__, "database_url": URL})
    org, aid = seed(db, cfg, media_dir / "normal.mp4", sha="0" * 64)
    run_one(cfg, db, ["asset.probe"])
    assert asset(db, org, aid)["failure"]["code"] == "media.checksum_mismatch"


def test_deleted_asset_is_not_resurrected(db, cfg, media_dir):
    """DELETE-01 (worker): deletion before the job runs wins; job is canceled, asset stays deleted."""
    cfg = cfg.__class__(**{**cfg.__dict__, "database_url": URL})
    org, aid = seed(db, cfg, media_dir / "normal.mp4")
    db.execute("UPDATE assets SET state='DELETED', deleted_at=now() WHERE id=%s", (aid,))
    run_one(cfg, db, ["asset.probe"])
    a = asset(db, org, aid)
    assert a["state"] == "DELETED" and a["artifacts"] == {}
    assert job(db, org, aid)["state"] == "CANCELED"


def test_stale_running_job_is_recovered(db, cfg, media_dir):
    from ulixes_media.jobs import recover_stale

    cfg = cfg.__class__(**{**cfg.__dict__, "database_url": URL})
    org, aid = seed(db, cfg, media_dir / "silent.mp4")
    db.execute("UPDATE jobs SET state='RUNNING', attempt=1, heartbeat_at=now()-interval '1 hour', locked_by='dead' WHERE resource_id=%s", (aid,))
    assert recover_stale(db, 120) >= 1
    assert job(db, org, aid)["state"] == "RETRY_WAIT"
    assert run_one(cfg, db, ["asset.probe"])
    assert asset(db, org, aid)["state"] == "READY"
    assert job(db, org, aid)["attempt"] == 2
