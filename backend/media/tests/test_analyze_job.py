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
        """INSERT INTO assets (organization_id, id, object_key, original_filename, mime_type, size_bytes, sha256, state, duration_us,
                                width, height, fps_num, fps_den, has_audio)
           VALUES (%s,%s,%s,'x.mp4','video/mp4',%s,%s,'READY',%s,%s,%s,%s,%s,%s)""",
        (org, aid, key, len(data), hashlib.sha256(data).hexdigest(), meta.duration_us, meta.width, meta.height, meta.fps_num, meta.fps_den,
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


def drain(db, cfg, types=("project.analyze", "clip.preview", "export.render"), limit=50):
    n = 0
    while n < limit and run_one(cfg, db, list(types)):
        n += 1
    return n


def test_scripted_transcript_yields_valid_clips(db, dbcfg, media_dir):
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4", recipe={**RECIPE, "clip_min_s": 3, "clip_max_s": 3})
    # normal.mp4 is 3 s; words must sit inside the interval, so use a short script.
    analyze._provider = Scripted(words_for(1)[:5])
    drain(db, dbcfg)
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
    assert p["state"] == "PREVIEWING", p["failure"]
    assert drain(db, dbcfg, ("clip.preview",)) == len(clips(db, org, pid))
    p = project(db, org, pid)
    assert p["state"] == "READY" and p["stage_detail"]["previews_failed"] == 0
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
        # Framing: the test pattern has no faces, so the documented fit fallback is used and recorded.
        assert c["composition"]["crop_tracks"] == [] and c["score_details"]["framing"]["fallback"] == "fit"
        # Preview: verified render of revision 1 at half the 1080x1920 canvas, exact frame count.
        pv = c["preview"]
        assert c["preview_state"] == "READY" and pv["revision"] == 1 and (pv["width"], pv["height"]) == (540, 960)
        assert pv["frames"] == (c["source_end_us"] - c["source_start_us"]) * 30 // S
        assert dbcfg.object_path(pv["object_key"]).stat().st_size == pv["size_bytes"]

    # A second project over the same source interval reuses the verified transcript.
    pid2 = add_project(db, org, aid, start=0, end=p["source_end_us"])
    drain(db, dbcfg)
    run2 = db.execute("SELECT artifacts FROM analysis_runs WHERE organization_id=%s AND project_id=%s", (org, pid2)).fetchone()
    assert run2["artifacts"]["reused"] is True
    assert len(clips(db, org, pid2)) == len(rows)


# ---------------------------------------------------------------- exports

def ready_clip(db, cfg, media_dir, recipe=None):
    """A project with one previewed clip from the 3 s tone video (scripted words)."""
    org, aid, pid = seed(db, cfg, media_dir / "normal.mp4", recipe=recipe or {**RECIPE, "clip_min_s": 1, "clip_max_s": 3})
    w = words_for(1)[:5]
    w[-1]["text_original"] = "end."
    analyze._provider = Scripted(w)
    drain(db, cfg)
    assert project(db, org, pid)["state"] == "READY"
    c = clips(db, org, pid)[0]
    return org, pid, c


def add_export(db, org, clip, *, revision=1, captions="burn"):
    eid = db.execute(
        """INSERT INTO exports (organization_id, clip_id, revision, preset, state) VALUES (%s,%s,%s,%s,'QUEUED') RETURNING id""",
        (org, clip["id"], revision, json.dumps({"name": "final", "captions": captions})),
    ).fetchone()["id"]
    db.execute("""INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash)
                  VALUES (%s,%s,'export.render',%s,'QUEUED',%s,'h')""", (org, f"export.render:{eid}", eid, json.dumps({"revision": revision})))
    return eid


def export_row(db, org, eid):
    return db.execute("SELECT * FROM exports WHERE organization_id=%s AND id=%s", (org, eid)).fetchone()


def test_export_renders_snapshot_with_sidecars_and_reuses_cache(db, dbcfg, media_dir):
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    eid = add_export(db, org, c)
    assert run_one(dbcfg, db, ["export.render"])
    e = export_row(db, org, eid)
    assert e["state"] == "READY", e["failure"]
    mp4 = dbcfg.object_path(e["object_key"])
    assert hashlib.sha256(mp4.read_bytes()).hexdigest() == e["sha256"]
    assert e["revision"] == 1 and e["renderer_version"] == "render-v2-layouts"
    v = e["verification"]
    assert (v["width"], v["height"]) == (1080, 1920) and v["duration_us"] == e["duration_us"]
    srt = dbcfg.object_path(e["sidecars"]["srt"]).read_text("utf8")
    vtt = dbcfg.object_path(e["sidecars"]["vtt"]).read_text("utf8")
    assert srt.startswith("1\n00:00:00,") and "end." in srt and vtt.startswith("WEBVTT")
    # Same revision + preset again: identical render reused (checksum-verified copy), no second encode.
    eid2 = add_export(db, org, c)
    assert run_one(dbcfg, db, ["export.render"])
    e2 = export_row(db, org, eid2)
    assert e2["state"] == "READY" and e2["reused_from"] == eid and e2["sha256"] == e["sha256"] and e2["object_key"] != e["object_key"]
    # Different preset (no burned captions) is a different render.
    eid3 = add_export(db, org, c, captions="none")
    assert run_one(dbcfg, db, ["export.render"])
    e3 = export_row(db, org, eid3)
    assert e3["state"] == "READY" and e3["reused_from"] is None and e3["sha256"] != e["sha256"]


def test_export_canceled_or_deleted_during_render_publishes_nothing(db, dbcfg, media_dir, monkeypatch):
    from ulixes_media import render

    org, pid, c = ready_clip(db, dbcfg, media_dir)
    real = render.execute

    for action in ("cancel", "delete_project"):
        eid = add_export(db, org, c, captions="none" if action == "cancel" else "burn")

        def during(cfg, plan, work, on_progress, timeout=3600, _eid=eid, _action=action):
            out = real(cfg, plan, work, on_progress, timeout)
            with side_conn() as s:
                if _action == "cancel":
                    s.execute("UPDATE exports SET state='CANCELED' WHERE id=%s", (_eid,))
                else:
                    s.execute("UPDATE projects SET state='DELETED', deleted_at=now() WHERE id=%s", (pid,))
                    s.execute("UPDATE clips SET deleted_at=now() WHERE project_id=%s", (pid,))
                    s.execute("UPDATE exports SET deleted_at=now() WHERE id=%s", (_eid,))
            return out

        monkeypatch.setattr(render, "execute", during)
        db.execute("DELETE FROM exports WHERE organization_id=%s AND cache_key IS NOT NULL", (org,))  # force a real render
        assert run_one(dbcfg, db, ["export.render"])
        e = export_row(db, org, eid)
        assert e["object_key"] is None and e["sha256"] is None
        assert e["state"] == "CANCELED"
        assert job_state(db, org, eid) == "CANCELED"
        assert not list(dbcfg.object_path(f"orgs/{org}/exports/{eid}").glob("*.mp4"))


def test_preview_failure_is_reported_and_project_still_settles(db, dbcfg, media_dir, monkeypatch):
    from ulixes_media import render
    from ulixes_media.media import MediaError

    def broken(*a, **k):
        raise MediaError("render.verification_failed", "The rendered file failed verification: test")

    monkeypatch.setattr(render, "verify", broken)
    org, aid, pid = seed(db, dbcfg, media_dir / "normal.mp4", recipe={**RECIPE, "clip_min_s": 1, "clip_max_s": 3})
    analyze._provider = Scripted(words_for(1)[:5])
    drain(db, dbcfg)
    p = project(db, org, pid)
    c = clips(db, org, pid)
    assert p["state"] == "READY" and p["stage_detail"]["previews_failed"] == len(c) >= 1
    assert c[0]["preview_state"] == "FAILED" and "verification" in c[0]["preview"]["error"]["message"]


def add_revision(db, org, clip_id, mutate):
    """Simulates the API's committed edit: revision N+1, preview PENDING, preview job queued (API behaviour is tested in backend/api)."""
    cur = db.execute("SELECT current_revision FROM clips WHERE organization_id=%s AND id=%s", (org, clip_id)).fetchone()["current_revision"]
    comp = db.execute("SELECT composition FROM clip_revisions WHERE organization_id=%s AND clip_id=%s AND revision=%s",
                      (org, clip_id, cur)).fetchone()["composition"]
    comp = {**comp, "revision": cur + 1}
    mutate(comp)
    db.execute("""INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type, base_revision)
                  VALUES (%s,%s,%s,%s,'h','caption.replace_text',%s)""", (org, clip_id, cur + 1, json.dumps(comp), cur))
    db.execute("UPDATE clips SET current_revision=%s, preview_state='PENDING' WHERE organization_id=%s AND id=%s", (cur + 1, org, clip_id))
    db.execute("""INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash)
                  VALUES (%s,%s,'clip.preview',%s,'QUEUED',%s,'h')""",
               (org, f"clip.preview:{clip_id}:{cur + 1}", clip_id, json.dumps({"revision": cur + 1})))
    return cur + 1


def test_edited_clip_previews_newest_revision_and_never_regresses(db, dbcfg, media_dir, monkeypatch):
    from ulixes_media import render
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    assert c["preview"]["revision"] == 1
    words_key = db.execute("SELECT words_object_key FROM transcript_versions WHERE id=%s", (c["transcript_version_id"],)).fetchone()["words_object_key"]
    word = json.loads(dbcfg.object_path(words_key).read_text("utf8"))["words"][0]["id"]

    # Revision 2 is edited again while its preview renders: the finished rev-2 render must not replace anything.
    r2 = add_revision(db, org, c["id"], lambda comp: comp["captions"]["overrides"].update({word: "Edited"}))
    real = render.execute

    def edit_during(cfg, plan, work, on_progress, timeout=None):
        out = real(cfg, plan, work, on_progress) if timeout is None else real(cfg, plan, work, on_progress, timeout)
        add_revision(db, org, c["id"], lambda comp: comp["captions"]["overrides"].update({word: "Again"}))
        return out

    monkeypatch.setattr(render, "execute", edit_during)
    assert run_one(dbcfg, db, ["clip.preview"])
    monkeypatch.setattr(render, "execute", real)
    row = db.execute("SELECT * FROM clips WHERE id=%s", (c["id"],)).fetchone()
    assert row["current_revision"] == 3 and row["preview"]["revision"] == 1 and row["preview_state"] == "PENDING"
    j2 = db.execute("SELECT state, result FROM jobs WHERE operation_id=%s", (f"clip.preview:{c['id']}:{r2}",)).fetchone()
    assert j2["state"] == "SUCCEEDED" and j2["result"]["superseded_by"] == 3
    assert not dbcfg.object_path(f"orgs/{org}/clips/{c['id']}/preview-r2.mp4").exists()

    # Revision 3 renders and becomes the preview; the old render file stays for exports/history.
    assert run_one(dbcfg, db, ["clip.preview"])
    row = db.execute("SELECT * FROM clips WHERE id=%s", (c["id"],)).fetchone()
    assert row["preview_state"] == "READY" and row["preview"]["revision"] == 3

    # A queued job for an older revision is skipped without rendering.
    db.execute("""INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash)
                  VALUES (%s,%s,'clip.preview',%s,'QUEUED',%s,'h')""", (org, f"clip.preview:{c['id']}:old", c["id"], json.dumps({"revision": 2})))
    assert run_one(dbcfg, db, ["clip.preview"])
    assert db.execute("SELECT preview FROM clips WHERE id=%s", (c["id"],)).fetchone()["preview"]["revision"] == 3


def test_split_layout_preview_and_export_jobs_use_saved_revision(db, dbcfg, media_dir):
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    layout = {"mode": "stacked", "panels": [{"x": 0, "y": 0, "width": 0.5, "height": 1},
                                           {"x": 0.5, "y": 0, "width": 0.5, "height": 1}]}
    r2 = add_revision(db, org, c["id"], lambda comp: comp.update(schema_version=2, layout=layout))
    assert run_one(dbcfg, db, ["clip.preview"])
    row = db.execute("SELECT preview_state, preview FROM clips WHERE id=%s", (c["id"],)).fetchone()
    assert row["preview_state"] == "READY" and row["preview"]["revision"] == r2
    assert row["preview"]["renderer_version"] == "render-v2-layouts"
    eid = add_export(db, org, c, revision=r2)
    # A later layout does not alter the export's queued snapshot.
    add_revision(db, org, c["id"], lambda comp: comp["layout"].update(mode="side_by_side"))
    assert run_one(dbcfg, db, ["export.render"])
    exported = export_row(db, org, eid)
    assert exported["state"] == "READY", exported["failure"]
    assert exported["revision"] == r2 and exported["renderer_version"] == "render-v2-layouts"
    assert dbcfg.object_path(exported["object_key"]).is_file()
    assert dbcfg.object_path(exported["sidecars"]["srt"]).is_file()
    drain(db, dbcfg, ("clip.preview",))


def test_failed_preview_of_an_edit_keeps_the_last_good_render(db, dbcfg, media_dir, monkeypatch):
    from ulixes_media import render
    from ulixes_media.media import MediaError
    org, pid, c = ready_clip(db, dbcfg, media_dir)
    add_revision(db, org, c["id"], lambda comp: comp["audio"].update({"gain_db": -3}))

    def broken(*a, **k):
        raise MediaError("render.verification_failed", "The rendered file failed verification: test")

    monkeypatch.setattr(render, "verify", broken)
    assert run_one(dbcfg, db, ["clip.preview"])
    row = db.execute("SELECT * FROM clips WHERE id=%s", (c["id"],)).fetchone()
    assert row["preview_state"] == "FAILED"
    assert row["preview"]["revision"] == 1 and row["preview"]["object_key"].endswith("preview-r1.mp4")
    assert row["preview"]["error"]["revision"] == 2
    assert project(db, org, pid)["state"] == "READY"
