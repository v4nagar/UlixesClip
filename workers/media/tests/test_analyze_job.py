"""project.analyze against real PostgreSQL (TEST_DATABASE_URL) and real FFmpeg.

Most cases use a scripted ASR provider so they are fast and deterministic; the gate case runs the real
tiny faster-whisper model on the generated speech fixture (skipped, and reported, when unavailable).
"""
import hashlib
import json
import os
import shutil
import uuid

import psycopg
import pytest

from ulixes_media.asr import FasterWhisper
from ulixes_media.config import REPO_ROOT
from ulixes_media.contracts import schema_issues
from ulixes_media.handlers import analyze
from ulixes_media.jobs import claim
from ulixes_media.media import probe
from ulixes_media.models import ModelMissing, model_path
from ulixes_media.timeline import validate_composition
from ulixes_media.worker import run_one

URL = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="TEST_DATABASE_URL not set (db tests reported as NOT RUN)")
FIXTURE = REPO_ROOT / ".data" / "fixtures" / "three-habits.mp4"
S = 1_000_000
RECIPE = {"language": "en", "clip_min_s": 15, "clip_max_s": 60, "aspect": "9:16", "max_clips": 5}


@pytest.fixture
def dbcfg(cfg):
    return cfg.__class__(**{**cfg.__dict__, "database_url": URL})


@pytest.fixture(autouse=True)
def reset_provider():
    yield
    analyze._provider = None


class Scripted:
    """ASR stand-in: returns fixed words and can run a side effect mid-transcription."""
    provider, model = "scripted", "v1"

    def __init__(self, words, during=None):
        self.words, self.during = words, during

    def transcribe(self, audio, *, language, offset_us, duration_us, on_progress=None):
        if self.during:
            self.during()
        return {"schema_version": 1, "language": "en", "provider": self.provider, "model": self.model, "words": self.words}


def words_for(n_sentences, start_us=0):
    out, t = [], start_us
    for s in range(n_sentences):
        for i in range(10):
            text = f"word{s}x{i}" + ("." if i == 9 else "")
            out.append({"id": f"w{len(out) + 1:06d}", "source_start_us": t, "source_end_us": t + 350_000, "text_original": text,
                        "text_corrected": None, "language": "en", "speaker_id": None, "confidence": 0.9})
            t += 450_000 + (600_000 if i == 9 else 0)
    return out


def seed(db, cfg, src, *, recipe=None, start=0, end=None, has_audio=None):
    meta = probe(cfg, src)
    org = db.execute("INSERT INTO organizations (name) VALUES ('t') RETURNING id").fetchone()["id"]
    aid = uuid.uuid4()
    key = f"orgs/{org}/assets/{aid}/source"
    dest = cfg.object_path(key)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(src, dest)
    data = dest.read_bytes()
    db.execute(
        """INSERT INTO assets (organization_id, id, object_key, original_filename, mime_type, size_bytes, sha256, state, duration_us, has_audio)
           VALUES (%s,%s,%s,'x.mp4','video/mp4',%s,%s,'READY',%s,%s)""",
        (org, aid, key, len(data), hashlib.sha256(data).hexdigest(), meta.duration_us,
         meta.has_audio if has_audio is None else has_audio),
    )
    pid = add_project(db, org, aid, recipe=recipe, start=start, end=end or meta.duration_us)
    return org, aid, pid


def add_project(db, org, aid, *, recipe=None, start, end):
    pid = db.execute(
        """INSERT INTO projects (organization_id, asset_id, state, source_start_us, source_end_us, recipe_snapshot)
           VALUES (%s,%s,'QUEUED',%s,%s,%s) RETURNING id""",
        (org, aid, start, end, json.dumps(recipe or RECIPE)),
    ).fetchone()["id"]
    db.execute(
        """INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash)
           VALUES (%s,%s,'project.analyze',%s,'QUEUED','{}','h')""",
        (org, f"project.analyze:{pid}", pid),
    )
    return pid


def project(db, org, pid):
    return db.execute("SELECT * FROM projects WHERE organization_id=%s AND id=%s", (org, pid)).fetchone()


def clips(db, org, pid):
    return db.execute(
        """SELECT c.*, r.composition FROM clips c JOIN clip_revisions r ON r.organization_id=c.organization_id AND r.clip_id=c.id
           WHERE c.organization_id=%s AND c.project_id=%s AND c.deleted_at IS NULL ORDER BY rank""", (org, pid)).fetchall()


def job_state(db, org, pid):
    return db.execute("SELECT state FROM jobs WHERE organization_id=%s AND resource_id=%s", (org, pid)).fetchone()["state"]


def side_conn():
    return psycopg.connect(URL, autocommit=True)


def test_scripted_transcript_yields_valid_clips(db, dbcfg, media_dir):
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4", recipe={**RECIPE, "clip_min_s": 3, "clip_max_s": 3})
    # normal.mp4 is 3 s; words must sit inside the interval, so use a short script.
    analyze._provider = Scripted(words_for(1)[:5])
    assert run_one(dbcfg, db, ["project.analyze"])
    p = project(db, org, pid)
    assert p["state"] == "READY", p["failure"]
    assert p["stage_detail"]["words"] == 5


def test_speechless_source_is_ready_with_message(db, dbcfg, media_dir):
    org, aid, pid = seed(db, dbcfg, media_dir / "silent.mp4")
    analyze._provider = Scripted([])
    assert run_one(dbcfg, db, ["project.analyze"])
    p = project(db, org, pid)
    assert p["state"] == "READY" and p["stage_detail"]["clip_count"] == 0
    assert "No speech" in p["stage_detail"]["message"]
    assert clips(db, org, pid) == []


def test_cancel_during_transcription_wins(db, dbcfg, media_dir):
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4")

    def cancel():
        with side_conn() as c:
            c.execute("UPDATE projects SET state='CANCEL_REQUESTED' WHERE organization_id=%s AND id=%s", (org, pid))

    analyze._provider = Scripted(words_for(2), during=cancel)
    assert run_one(dbcfg, db, ["project.analyze"])
    assert project(db, org, pid)["state"] == "CANCELED"
    assert job_state(db, org, pid) == "CANCELED"
    assert clips(db, org, pid) == []


def test_delete_during_transcription_wins(db, dbcfg, media_dir):
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4")

    def delete():
        with side_conn() as c:
            c.execute("UPDATE projects SET state='DELETED', deleted_at=now() WHERE organization_id=%s AND id=%s", (org, pid))

    analyze._provider = Scripted(words_for(2), during=delete)
    assert run_one(dbcfg, db, ["project.analyze"])
    assert project(db, org, pid)["state"] == "DELETED"
    assert job_state(db, org, pid) == "CANCELED"
    assert clips(db, org, pid) == []


def test_missing_model_fails_with_actionable_message(db, dbcfg, media_dir):
    try:
        model_path("medium")
        pytest.skip("medium model is installed; cannot test the missing-model path")
    except ModelMissing:
        pass
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4")
    analyze._provider = FasterWhisper("medium")
    assert run_one(dbcfg, db, ["project.analyze"])
    p = project(db, org, pid)
    assert p["state"] == "FAILED" and p["failure"]["code"] == "asr.model_missing"
    assert "models:download" in p["failure"]["message"]


def test_per_org_analyze_concurrency_limit(db, dbcfg, media_dir):
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4")
    for i in range(2):
        db.execute(
            """INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash, locked_by)
               VALUES (%s,%s,'project.analyze',%s,'RUNNING','{}','h','other')""",
            (org, f"busy-{i}-{pid}", uuid.uuid4()),
        )
    assert claim(db, ["project.analyze"]) is None
    db.execute("UPDATE jobs SET state='SUCCEEDED', locked_by=NULL WHERE organization_id=%s AND operation_id LIKE 'busy-%%'", (org,))
    j = claim(db, ["project.analyze"])
    assert j is not None and j.resource_id == str(pid)
    db.execute("UPDATE jobs SET state='CANCELED', locked_by=NULL WHERE organization_id=%s AND id=%s", (org, j.id))


def _real_asr_ready():
    if not FIXTURE.exists():
        return "speech fixture missing (scripts/make-speech-fixture.ps1)"
    try:
        model_path("tiny")
    except ModelMissing:
        return "tiny model missing (pnpm models:download tiny)"
    return None


@pytest.mark.skipif(_real_asr_ready() is not None, reason=_real_asr_ready() or "")
def test_gate_real_speech_produces_transcript_based_clips(db, dbcfg):
    org, aid, pid = seed(db, dbcfg, FIXTURE)
    analyze._provider = FasterWhisper("tiny")
    assert run_one(dbcfg, db, ["project.analyze"])
    p = project(db, org, pid)
    assert p["state"] == "READY", p["failure"]
    rows = clips(db, org, pid)
    assert len(rows) >= 2
    tv = db.execute("SELECT * FROM transcript_versions WHERE organization_id=%s", (org,)).fetchone()
    doc = json.loads(dbcfg.object_path(tv["words_object_key"]).read_text("utf8"))
    assert schema_issues("transcript", doc) == []
    ids = {w["id"]: w for w in doc["words"]}
    dur = db.execute("SELECT duration_us FROM assets WHERE id=%s", (aid,)).fetchone()["duration_us"]
    for c in rows:
        ev = c["score_details"]["evidence"]
        first, last = ids[ev["start_word_id"]], ids[ev["end_word_id"]]  # model/baseline output maps to real words
        assert c["source_start_us"] <= first["source_start_us"] and last["source_end_us"] <= c["source_end_us"]
        assert 15 * S <= last["source_end_us"] - first["source_start_us"] <= 60 * S
        assert validate_composition(c["composition"], dur) == []
        span = c["composition"]["spans"][0]
        assert (span["source_start_us"], span["source_end_us"]) == (c["source_start_us"], c["source_end_us"])
        assert c["composition"]["transcript_version_id"] == str(tv["id"])
        assert c["explanation"].startswith("Baseline rules:") and c["score_method"] == "baseline-v1"

    # A second project over the same source interval reuses the verified transcript.
    pid2 = add_project(db, org, aid, start=0, end=p["source_end_us"])
    assert run_one(dbcfg, db, ["project.analyze"])
    run2 = db.execute("SELECT artifacts FROM analysis_runs WHERE organization_id=%s AND project_id=%s", (org, pid2)).fetchone()
    assert run2["artifacts"]["reused"] is True
    assert len(clips(db, org, pid2)) == len(rows)
