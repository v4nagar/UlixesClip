"""M5 reliability: real worker crashes (JOB-01), stuck-job recovery, retention and the cleanup sweeper (DELETE-01).

Crash tests start a real worker *process* with ULIXES_FAULT set, so it hard-exits (exit 137, like kill -9) after its
output files are in place but before its database commit. A second worker then recovers the job the way production
does (stale heartbeat -> retry) and must converge on exactly one accessible result.
"""
import json
import os
import subprocess
import sys
import time
import uuid

import psycopg
import pytest

from ulixes_media.asr import FasterWhisper
from ulixes_media.config import REPO_ROOT
from ulixes_media.handlers import analyze
from ulixes_media.jobs import connect
from ulixes_media.sweep import LOCK_KEY, sweep
from ulixes_media.worker import recover, run_one

from test_analyze_job import (  # noqa: F401  (fixtures and helpers shared with the analyze/render DB tests)
    FIXTURE, RECIPE, URL, _real_asr_ready, add_export, add_revision, clips, dbcfg, drain, export_row, project, ready_clip,
    reset_provider, seed,
)

pytestmark = pytest.mark.skipif(not URL, reason="TEST_DATABASE_URL not set (db tests reported as NOT RUN)")


def crash_worker(cfg, types: str, fault: str, extra_env: dict | None = None, timeout: int = 300):
    env = {**os.environ, "DATABASE_URL": URL, "STORAGE_LOCAL_DIR": str(cfg.storage_dir), "ULIXES_FAULT": fault, **(extra_env or {})}
    r = subprocess.run([sys.executable, "-m", "ulixes_media.worker", "--once", "--types", types, "--sweep-every", "0"],
                       env=env, cwd=REPO_ROOT / "workers" / "media", capture_output=True, text=True, timeout=timeout)
    assert r.returncode == 137, f"worker did not crash at {fault}: rc={r.returncode}\n{r.stderr[-2000:]}"


def job_for(db, resource_id, type_):
    return db.execute("SELECT * FROM jobs WHERE resource_id=%s AND type=%s ORDER BY created_at DESC LIMIT 1", (resource_id, type_)).fetchone()


def make_stale(db, job_id):
    db.execute("UPDATE jobs SET heartbeat_at = now() - interval '1 hour' WHERE id=%s", (job_id,))


def events(db, org, topic):
    return db.execute("SELECT * FROM outbox_events WHERE organization_id=%s AND topic=%s", (org, topic)).fetchall()


# ---------------------------------------------------------------- JOB-01

def test_job01_export_worker_killed_after_publish_before_commit(db, dbcfg, media_dir):
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    eid = add_export(db, org, c)
    crash_worker(dbcfg, "export.render", "export.after_publish")

    e = export_row(db, org, eid)
    j = job_for(db, eid, "export.render")
    assert e["state"] == "VALIDATING" and e["object_key"] is None  # the commit never happened
    assert j["state"] == "RUNNING"
    leftovers = sorted(p.name for p in dbcfg.object_path(f"orgs/{org}/exports/{eid}").iterdir())
    assert any(n.endswith(".mp4") for n in leftovers)  # bytes published by the dead worker, not reachable via the DB

    make_stale(db, j["id"])
    recover(dbcfg, db)
    assert job_for(db, eid, "export.render")["state"] == "RETRY_WAIT"
    assert run_one(dbcfg, db, ["export.render"])

    e = export_row(db, org, eid)
    j = job_for(db, eid, "export.render")
    assert e["state"] == "READY" and j["state"] == "SUCCEEDED" and j["attempt"] == 2
    files = sorted(p.name for p in dbcfg.object_path(f"orgs/{org}/exports/{eid}").iterdir())
    assert len(files) == 3 and not [f for f in files if f.startswith(".work")]  # one result, crashed scratch dir reused and removed
    import hashlib
    assert hashlib.sha256(dbcfg.object_path(e["object_key"]).read_bytes()).hexdigest() == e["sha256"]
    assert len(events(db, org, "export.ready")) == 1


def test_job01_export_canceled_while_worker_dead_leaves_nothing_accessible(db, dbcfg, media_dir):
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    eid = add_export(db, org, c)
    crash_worker(dbcfg, "export.render", "export.after_publish")
    db.execute("UPDATE exports SET state='CANCELED', updated_at = now() - interval '2 hours' WHERE id=%s", (eid,))  # user cancels meanwhile
    make_stale(db, job_for(db, eid, "export.render")["id"])
    recover(dbcfg, db)
    assert run_one(dbcfg, db, ["export.render"])
    e = export_row(db, org, eid)
    assert e["state"] == "CANCELED" and e["object_key"] is None and job_for(db, eid, "export.render")["state"] == "CANCELED"
    assert dbcfg.object_path(f"orgs/{org}/exports/{eid}").exists()  # orphan bytes from the dead worker...
    counts = sweep(dbcfg, db, grace_s=0)
    assert not dbcfg.object_path(f"orgs/{org}/exports/{eid}").exists()  # ...removed by the sweeper
    assert counts.get("export_dirs_removed") == 1 and export_row(db, org, eid)["purged_at"] is not None


def test_job01_preview_worker_killed_converges_on_one_preview(db, dbcfg, media_dir):
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    rev = add_revision(db, org, c["id"], lambda comp: comp["audio"].update({"gain_db": -3}))
    crash_worker(dbcfg, "clip.preview", "preview.after_publish")
    row = db.execute("SELECT * FROM clips WHERE id=%s", (c["id"],)).fetchone()
    assert row["preview"]["revision"] == 1 and row["preview_state"] == "RENDERING"
    make_stale(db, job_for(db, c["id"], "clip.preview")["id"])
    recover(dbcfg, db)
    assert run_one(dbcfg, db, ["clip.preview"])
    row = db.execute("SELECT * FROM clips WHERE id=%s", (c["id"],)).fetchone()
    assert row["preview_state"] == "READY" and row["preview"]["revision"] == rev
    ready = [e for e in events(db, org, "clip.preview_ready") if e["payload"]["revision"] == rev]
    assert len(ready) == 1


@pytest.mark.skipif(_real_asr_ready() is not None, reason=_real_asr_ready() or "")
def test_job01_analyze_killed_before_commit_retries_without_duplicates(db, dbcfg):
    org, aid, pid = seed(db, dbcfg, FIXTURE, start=0, end=40_000_000, recipe={**RECIPE, "clip_min_s": 10, "clip_max_s": 30})
    crash_worker(dbcfg, "project.analyze", "analyze.before_commit", {"ASR_MODEL": "tiny"})
    assert clips(db, org, pid) == []  # nothing from the dead worker's transaction is visible
    j = job_for(db, pid, "project.analyze")
    make_stale(db, j["id"])
    recover(dbcfg, db)
    analyze._provider = FasterWhisper("tiny")
    assert run_one(dbcfg, db, ["project.analyze"])
    p = project(db, org, pid)
    rows = clips(db, org, pid)
    assert p["state"] == "PREVIEWING" and len(rows) >= 1
    assert sorted(r["rank"] for r in rows) == list(range(len(rows)))  # one set of clips, not two
    runs = db.execute("SELECT count(*) AS n FROM analysis_runs WHERE organization_id=%s AND project_id=%s AND status='SUCCEEDED'",
                      (org, pid)).fetchone()["n"]
    assert runs == 1
    previews = db.execute("SELECT count(*) AS n FROM jobs WHERE organization_id=%s AND type='clip.preview'", (org,)).fetchone()["n"]
    assert previews == len(rows)
    assert job_for(db, pid, "project.analyze")["attempt"] == 2


def test_worker_lost_on_final_attempt_settles_the_project(db, dbcfg, media_dir):
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4")
    db.execute("""UPDATE jobs SET state='RUNNING', attempt=max_attempts, locked_by='dead:1', heartbeat_at=now()-interval '1 hour'
                  WHERE resource_id=%s""", (pid,))
    db.execute("UPDATE projects SET state='ANALYZING' WHERE id=%s", (pid,))
    recover(dbcfg, db)
    assert job_for(db, pid, "project.analyze")["state"] == "FAILED"
    p = project(db, org, pid)
    assert p["state"] == "FAILED" and p["failure"]  # not stuck in ANALYZING forever


# ---------------------------------------------------------------- retention and cleanup

def test_source_retention_expiry_settles_dependents_and_keeps_rendered_exports(db, dbcfg, media_dir):
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    done = add_export(db, org, c)
    assert run_one(dbcfg, db, ["export.render"]) and export_row(db, org, done)["state"] == "READY"
    queued = add_export(db, org, c, captions="none")
    add_revision(db, org, c["id"], lambda comp: comp["audio"].update({"gain_db": 2}))  # preview pending
    aid = project(db, org, pid)["asset_id"]
    asset_dir = dbcfg.object_path(f"orgs/{org}/assets/{aid}")
    assert (asset_dir / "source").exists() and (asset_dir / "transcripts").is_dir()

    db.execute("UPDATE assets SET retention_until = now() - interval '1 minute' WHERE id=%s", (aid,))
    counts = sweep(dbcfg, db, grace_s=0)
    a = db.execute("SELECT * FROM assets WHERE id=%s", (aid,)).fetchone()
    assert counts["sources_expired"] == 1 and a["state"] == "DELETED" and a["deletion_reason"] == "retention"
    q = export_row(db, org, queued)
    assert q["state"] == "FAILED" and q["failure"]["code"] == "source.deleted"
    assert job_for(db, queued, "export.render")["state"] == "CANCELED"
    clip = db.execute("SELECT * FROM clips WHERE id=%s", (c["id"],)).fetchone()
    assert clip["preview_state"] == "FAILED" and clip["preview"]["revision"] == 1  # last good preview kept
    r = export_row(db, org, done)
    assert r["state"] == "READY" and dbcfg.object_path(r["object_key"]).exists()  # delivered exports survive source expiry
    assert not (asset_dir / "source").exists() and (asset_dir / "transcripts").is_dir()  # media gone, transcript kept for the live project
    assert a["purged_at"] is None

    # Deleting the project then removes everything it owned, and the source directory with its transcripts.
    db.execute("UPDATE projects SET state='DELETED', deleted_at=now() WHERE id=%s", (pid,))
    db.execute("UPDATE clips SET deleted_at=now() WHERE project_id=%s", (pid,))
    db.execute("UPDATE exports SET deleted_at=now() WHERE clip_id=%s", (c["id"],))
    counts = sweep(dbcfg, db, grace_s=0)
    assert counts["projects_purged"] == 1 and counts["assets_purged"] == 1
    assert not asset_dir.exists() and not dbcfg.object_path(f"orgs/{org}/clips/{c['id']}").exists()
    assert not dbcfg.object_path(f"orgs/{org}/exports/{done}").exists()
    assert sweep(dbcfg, db, grace_s=0) == {}  # idempotent: nothing left to do


def test_sweeper_expires_abandoned_uploads_and_removes_orphans(db, dbcfg, media_dir):
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    # an abandoned upload with staged parts
    aid = uuid.uuid4()
    db.execute("""INSERT INTO assets (organization_id, id, object_key, original_filename, mime_type, size_bytes, state)
                  VALUES (%s,%s,%s,'a.mp4','video/mp4',100,'UPLOADING')""", (org, aid, f"orgs/{org}/assets/{aid}/source"))
    sid = db.execute("""INSERT INTO upload_sessions (organization_id, asset_id, storage_upload_id, expected_size, part_size, part_count, status, expires_at)
                        VALUES (%s,%s,'local',100,100,1,'OPEN', now() - interval '1 hour') RETURNING id""", (org, aid)).fetchone()["id"]
    staged = dbcfg.storage_dir / "multipart" / str(sid)
    staged.mkdir(parents=True)
    (staged / "00001.part").write_bytes(b"x" * 10)
    # orphans: a directory with no row, a dead job's scratch dir, a superseded preview
    ghost = dbcfg.object_path(f"orgs/{org}/clips/{uuid.uuid4()}")
    ghost.mkdir(parents=True)
    (ghost / "preview-r1.mp4").write_bytes(b"x")
    work = dbcfg.object_path(f"orgs/{org}/clips/{c['id']}/.work-{uuid.uuid4()}")
    work.mkdir(parents=True)
    old_preview = dbcfg.object_path(f"orgs/{org}/clips/{c['id']}/preview-r9.mp4")
    old_preview.write_bytes(b"x")
    current = dbcfg.object_path(c["preview"]["object_key"])
    past = time.time() - 7200
    for p in (ghost, work, old_preview):
        os.utime(p, (past, past))

    counts = sweep(dbcfg, db, grace_s=3600)
    s = db.execute("SELECT status FROM upload_sessions WHERE id=%s", (sid,)).fetchone()
    a = db.execute("SELECT state, deletion_reason FROM assets WHERE id=%s", (aid,)).fetchone()
    assert s["status"] == "EXPIRED" and a["state"] == "DELETED" and a["deletion_reason"] == "upload_expired"
    assert not staged.exists() and not ghost.exists() and not work.exists() and not old_preview.exists()
    assert current.exists()  # the preview the clip shows is never removed
    assert counts["orphan_dirs_removed"] == 1 and counts["work_dirs_removed"] == 1 and counts["superseded_previews_removed"] == 1


def test_sweeper_finishes_stuck_cancel_and_runs_once_at_a_time(db, dbcfg, media_dir):
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4")
    db.execute("UPDATE jobs SET state='CANCELED' WHERE resource_id=%s", (pid,))
    db.execute("UPDATE projects SET state='CANCEL_REQUESTED', updated_at = now() - interval '1 hour' WHERE id=%s", (pid,))
    other = connect(URL)
    try:
        other.execute("SELECT pg_advisory_lock(%s)", (LOCK_KEY,))
        assert sweep(dbcfg, db, grace_s=0) == {}  # another sweeper holds the lock
        other.execute("SELECT pg_advisory_unlock(%s)", (LOCK_KEY,))
    finally:
        other.close()
    counts = sweep(dbcfg, db, grace_s=0)
    assert counts["stuck_cancels_finished"] == 1 and project(db, org, pid)["state"] == "CANCELED"


def test_sweeper_trims_developer_api_logs_after_30_days(db, dbcfg):
    org = db.execute("INSERT INTO organizations (name) VALUES ('keys') RETURNING id").fetchone()["id"]
    user = db.execute("INSERT INTO users (email, password_hash, display_name) VALUES (%s, 'x', 'k') RETURNING id",
                      (f"sweep-{uuid.uuid4()}@example.test",)).fetchone()["id"]
    key = db.execute("""INSERT INTO api_keys (organization_id, name, prefix, secret_hash, scope, created_by)
                        VALUES (%s, 'k', %s, %s, 'read', %s) RETURNING id""",
                     (org, uuid.uuid4().hex[:12], "0" * 64, user)).fetchone()["id"]
    for age in ("31 days", "29 days", "1 minute"):
        db.execute(f"""INSERT INTO api_key_requests (organization_id, key_id, request_id, method, route, status, duration_ms, occurred_at)
                       VALUES (%s, %s, 'r', 'GET', '/v1/projects', 200, 1, now() - interval '{age}')""", (org, key))
    for age in ("2 hours", "0 minutes"):
        db.execute(f"""INSERT INTO api_key_usage (organization_id, key_id, window_start, requests)
                       VALUES (%s, %s, date_trunc('minute', now() - interval '{age}'), 5)""", (org, key))
    counts = sweep(dbcfg, db, grace_s=3600)
    left = db.execute("SELECT count(*) AS n FROM api_key_requests WHERE key_id = %s", (key,)).fetchone()["n"]
    windows = db.execute("SELECT count(*) AS n FROM api_key_usage WHERE key_id = %s", (key,)).fetchone()["n"]
    assert left == 2 and windows == 1
    assert counts["api_key_requests_trimmed"] >= 1 and counts["api_key_usage_windows_trimmed"] >= 1
