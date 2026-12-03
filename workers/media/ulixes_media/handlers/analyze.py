"""project.analyze: transcribe the selected interval and produce clip suggestions.

Stages (project.state): ANALYZING (audio + ASR) -> CURATING (candidates, compositions) -> PREVIEWING -> READY.
Clips are created with preview_state PENDING and one clip.preview job each.
Cancellation and deletion win over late completion: every commit re-checks the project row under lock.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
from pathlib import Path
from typing import Any

import psycopg
from psycopg.types.json import Jsonb

from .. import curation, curation_model, reframe
from ..compose import CANVAS
from ..asr import AsrProvider, extract_audio, provider_from_env
from ..compose import initial_composition, padded_bounds
from ..config import Config
from ..faults import point
from ..contracts import schema_issues
from ..jobs import Heartbeat, Job, emit, enqueue, finish
from ..media import Cancelled, MediaError
from ..models import ModelMissing, model_path

ACTIVE = ("QUEUED", "ANALYZING", "CURATING", "PREVIEWING")
_provider: AsrProvider | None = None


def asr() -> AsrProvider:
    global _provider
    if _provider is None:
        _provider = provider_from_env()
    return _provider


def _load(conn: psycopg.Connection, job: Job) -> dict[str, Any] | None:
    return conn.execute(
        """SELECT p.id, p.state, p.deleted_at, p.source_start_us, p.source_end_us, p.recipe_snapshot, p.brand_kit_snapshot,
                  a.id AS asset_id, a.object_key, a.sha256, a.duration_us, a.has_audio, a.width, a.height, a.state AS asset_state, a.deleted_at AS asset_deleted
           FROM projects p JOIN assets a ON a.organization_id = p.organization_id AND a.id = p.asset_id
           WHERE p.organization_id = %s AND p.id = %s""",
        (job.organization_id, job.resource_id),
    ).fetchone()


def _transition(conn: psycopg.Connection, job: Job, state: str, detail: dict[str, Any] | None = None) -> bool:
    """Moves an active project to `state`; returns False (and settles cancellation) if it is no longer active."""
    with conn.transaction(), conn.cursor() as cur:
        p = cur.execute(
            "SELECT state, deleted_at FROM projects WHERE organization_id=%s AND id=%s FOR UPDATE",
            (job.organization_id, job.resource_id),
        ).fetchone()
        if p["deleted_at"] is not None or p["state"] not in ACTIVE:
            if p["state"] == "CANCEL_REQUESTED":
                cur.execute("UPDATE projects SET state='CANCELED', updated_at=now() WHERE organization_id=%s AND id=%s",
                            (job.organization_id, job.resource_id))
                emit(cur, job.organization_id, "project.canceled", "project", job.resource_id, {"state": "CANCELED"})
            finish(cur, job, "CANCELED", result={"reason": f"project is {p['state']}"})
            return False
        cur.execute(
            "UPDATE projects SET state=%s, stage_detail=%s, updated_at=now() WHERE organization_id=%s AND id=%s",
            (state, Jsonb(detail or {}), job.organization_id, job.resource_id),
        )
        emit(cur, job.organization_id, f"project.{state.lower()}", "project", job.resource_id, {"state": state, **(detail or {})})
        return True


def _fail_project(conn: psycopg.Connection, job: Job, code: str, message: str) -> None:
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """UPDATE projects SET state='FAILED', failure=%s, updated_at=now()
               WHERE organization_id=%s AND id=%s AND deleted_at IS NULL AND state IN ('QUEUED','ANALYZING','CURATING','PREVIEWING')""",
            (Jsonb({"code": code, "message": message}), job.organization_id, job.resource_id),
        )
        if cur.rowcount:
            emit(cur, job.organization_id, "project.failed", "project", job.resource_id, {"state": "FAILED", "code": code, "message": message})
        finish(cur, job, "FAILED", error={"code": code, "message": message, "retryable": False})


def on_final_failure(conn: psycopg.Connection, job: Job) -> None:
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """UPDATE projects SET state='FAILED', failure='{"code":"worker.error","message":"Processing failed after several attempts."}'::jsonb,
                   updated_at=now() WHERE organization_id=%s AND id=%s AND deleted_at IS NULL AND state IN ('QUEUED','ANALYZING','CURATING','PREVIEWING')""",
            (job.organization_id, job.resource_id),
        )
        if cur.rowcount:
            emit(cur, job.organization_id, "project.failed", "project", job.resource_id, {"state": "FAILED"})


def _cached_transcript(conn: psycopg.Connection, job: Job, input_hash: str) -> dict[str, Any] | None:
    return conn.execute(
        """SELECT t.id, t.words_object_key, t.checksum FROM analysis_runs r
           JOIN transcript_versions t ON t.organization_id = r.organization_id AND t.analysis_run_id = r.id
           WHERE r.organization_id = %s AND r.input_hash = %s AND r.status = 'SUCCEEDED'
           ORDER BY r.created_at DESC LIMIT 1""",
        (job.organization_id, input_hash),
    ).fetchone()


def handle(cfg: Config, conn: psycopg.Connection, job: Job, hb: Heartbeat) -> None:
    p = _load(conn, job)
    if p is None or p["deleted_at"] is not None or p["asset_deleted"] is not None:
        with conn.transaction(), conn.cursor() as cur:
            finish(cur, job, "CANCELED", result={"reason": "project or asset deleted"})
        return
    if p["state"] == "READY":
        with conn.transaction(), conn.cursor() as cur:
            finish(cur, job, "SUCCEEDED", result={"already_ready": True})
        return
    recipe = p["recipe_snapshot"]
    language = None if recipe.get("language") in (None, "auto") else recipe["language"]
    start, end = p["source_start_us"], p["source_end_us"]
    provider = asr()
    if provider.provider == "faster-whisper":
        try:
            model_path(provider.model)  # fail fast with an actionable message, never a retry loop
        except ModelMissing as e:
            _fail_project(conn, job, "asr.model_missing", str(e))
            return

    mode = os.environ.get("CURATION_MODE", "baseline")
    versions = {"asr_provider": provider.provider, "asr_model": provider.model, "curation": curation.METHOD, "transcript_schema": 1}
    if mode == "model":
        versions |= {"curation_model": os.environ.get("CURATION_MODEL", curation_model.DEFAULT_MODEL), "curation_prompt": curation_model.PROMPT_VERSION}
    input_hash = hashlib.sha256(json.dumps([p["sha256"], start, end, provider.provider, provider.model, language], separators=(",", ":")).encode()).hexdigest()

    if not _transition(conn, job, "ANALYZING", {"stage": "transcribing", "progress": 0}):
        return
    run_id = conn.execute(
        """INSERT INTO analysis_runs (organization_id, project_id, attempt, versions, input_hash, status)
           VALUES (%s,%s,%s,%s,%s,'RUNNING')
           ON CONFLICT (organization_id, project_id, attempt) DO UPDATE SET status='RUNNING'
           RETURNING id""",
        (job.organization_id, job.resource_id, job.attempt, Jsonb(versions), input_hash),
    ).fetchone()["id"]

    base_key = p["object_key"].rsplit("/", 1)[0]
    cached = _cached_transcript(conn, job, input_hash)
    work = cfg.object_path(f"{base_key}/.work-{job.id}")
    work.mkdir(parents=True, exist_ok=True)
    try:
        if cached and cfg.object_path(cached["words_object_key"]).exists():
            transcript = json.loads(cfg.object_path(cached["words_object_key"]).read_text("utf8"))
            words_key = cached["words_object_key"]
        else:
            if not p["has_audio"]:
                transcript = {"schema_version": 1, "language": language or "und", "provider": provider.provider, "model": provider.model, "words": []}
            else:
                wav = work / "asr.wav"
                hb.update("extracting_audio", 0, end - start)
                extract_audio(cfg, cfg.object_path(p["object_key"]), wav, start, end)
                hb.update("transcribing", 0, end - start)
                transcript = provider.transcribe(wav, language=language, offset_us=start, duration_us=end - start,
                                                 on_progress=lambda us: hb.update("transcribing", us, end - start))
            issues = schema_issues("transcript", transcript)
            if issues:
                raise RuntimeError(f"ASR output failed transcript schema: {issues[:3]}")
            words_key = f"{base_key}/transcripts/{run_id}.json"
            dest = cfg.object_path(words_key)
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(".tmp")
            tmp.write_text(json.dumps(transcript, ensure_ascii=False, separators=(",", ":")), "utf8")
            os.replace(tmp, dest)
            point("analyze.after_transcript")
        payload = cfg.object_path(words_key).read_bytes()
        checksum = hashlib.sha256(payload).hexdigest()
        words = transcript["words"]

        if not _transition(conn, job, "CURATING", {"stage": "finding_clips", "words": len(words), "language": transcript["language"]}):
            return
        hb.update("curating", 0, None)
        min_us, max_us = recipe["clip_min_s"] * 1_000_000, recipe["clip_max_s"] * 1_000_000
        candidates, message, method_note = None, None, None
        if mode == "model" and words:
            try:
                candidates, message = curation_model.generate(words, min_us=min_us, max_us=max_us, prompt=recipe.get("prompt"),
                                                              max_clips=recipe.get("max_clips", 10), interval=(start, end))
            except curation_model.Unavailable as e:
                method_note = f"Model-assisted curation unavailable ({e}); used baseline rules."
        if candidates is None:
            candidates, message = curation.generate(words, min_us=min_us, max_us=max_us, interval=(start, end),
                                                    prompt=recipe.get("prompt"), max_clips=recipe.get("max_clips", 10))

        # Framing: automatic face framing per suggestion when the output aspect differs from the source.
        out_w, out_h = CANVAS[recipe["aspect"]]
        framed: list[tuple[int, int, list[dict[str, Any]], dict[str, Any]]] = []
        for i, c in enumerate(candidates):
            s_us, e_us = padded_bounds(words, c.first_word, c.last_word, (start, end))
            tracks: list[dict[str, Any]] = []
            summary: dict[str, Any] = {"method": "none", "reason": "source already matches the output aspect ratio"}
            if reframe.needs_crop(p["width"], p["height"], out_w, out_h):
                hb.update("framing", i, len(candidates))
                try:
                    shots = reframe.analyse(cfg, cfg.object_path(p["object_key"]), s_us, e_us, p["width"], p["height"])
                    track, summary = reframe.auto_track(shots, {"id": "span-1", "source_start_us": s_us, "source_end_us": e_us},
                                                        p["width"], p["height"], out_w, out_h)
                    tracks = [track] if track else []
                except Exception as e:  # framing is an enhancement: fall back to fit, record why
                    summary = {"method": reframe.FRAMING_METHOD, "fallback": "fit", "error": type(e).__name__}
            framed.append((s_us, e_us, tracks, summary))

        with conn.transaction(), conn.cursor() as cur:
            pr = cur.execute("SELECT state, deleted_at FROM projects WHERE organization_id=%s AND id=%s FOR UPDATE",
                             (job.organization_id, job.resource_id)).fetchone()
            if pr["deleted_at"] is not None or pr["state"] not in ACTIVE:
                if pr["state"] == "CANCEL_REQUESTED":
                    cur.execute("UPDATE projects SET state='CANCELED', updated_at=now() WHERE organization_id=%s AND id=%s", (job.organization_id, job.resource_id))
                    emit(cur, job.organization_id, "project.canceled", "project", job.resource_id, {"state": "CANCELED"})
                finish(cur, job, "CANCELED", result={"reason": f"project is {pr['state']}"})
                return
            tv = cur.execute(
                """INSERT INTO transcript_versions (organization_id, analysis_run_id, language, words_object_key, word_count, checksum)
                   VALUES (%s,%s,%s,%s,%s,%s) RETURNING id""",
                (job.organization_id, run_id, transcript["language"], words_key, len(words), checksum),
            ).fetchone()["id"]
            # A retried attempt replaces suggestions from an earlier partial attempt of this project.
            cur.execute("UPDATE clips SET deleted_at=now() WHERE organization_id=%s AND project_id=%s AND deleted_at IS NULL",
                        (job.organization_id, job.resource_id))
            for rank, c in enumerate(candidates):
                s_us, e_us, tracks, framing = framed[rank]
                comp = initial_composition(asset_id=str(p["asset_id"]), transcript_version_id=str(tv), aspect=recipe["aspect"],
                                           fps_num=30, fps_den=1, start_us=s_us, end_us=e_us, asset_duration_us=p["duration_us"],
                                           crop_tracks=tracks, brand=p["brand_kit_snapshot"])
                clip_id = cur.execute(
                    """INSERT INTO clips (organization_id, project_id, title, rank, score, score_method, explanation,
                           source_start_us, source_end_us, score_details, transcript_version_id)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
                    (job.organization_id, job.resource_id, c.title, rank, c.score, c.method, c.explanation, s_us, e_us,
                     Jsonb({"features": c.features, "weights": curation.WEIGHTS if c.method == curation.METHOD else None, "evidence": c.evidence,
                            "framing": framing}), tv),
                ).fetchone()["id"]
                content_hash = hashlib.sha256(json.dumps(comp, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
                cur.execute(
                    """INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type)
                       VALUES (%s,%s,1,%s,%s,'initial')""",
                    (job.organization_id, clip_id, Jsonb(comp), content_hash),
                )
                enqueue(cur, job.organization_id, f"clip.preview:{clip_id}:1", "clip.preview", clip_id, {"revision": 1})
            detail = {"clip_count": len(candidates), "method": candidates[0].method if candidates else curation.METHOD,
                      "language": transcript["language"], "words": len(words)}
            if message:
                detail["message"] = message
            if method_note:
                detail["note"] = method_note
            next_state = "PREVIEWING" if candidates else "READY"
            cur.execute("UPDATE projects SET state=%s, stage_detail=%s, failure=NULL, updated_at=now() WHERE organization_id=%s AND id=%s",
                        (next_state, Jsonb(detail), job.organization_id, job.resource_id))
            cur.execute("UPDATE analysis_runs SET status='SUCCEEDED', finished_at=now(), artifacts=%s WHERE organization_id=%s AND id=%s",
                        (Jsonb({"transcript": words_key, "reused": bool(cached)}), job.organization_id, run_id))
            point("analyze.before_commit")  # clips inserted, transaction not committed
            if not finish(cur, job, "SUCCEEDED", result=detail):
                raise Cancelled()
            emit(cur, job.organization_id, f"project.{next_state.lower()}", "project", job.resource_id, {"state": next_state, **detail})
    except MediaError as e:
        _fail_project(conn, job, e.code, str(e))
    finally:
        shutil.rmtree(work, ignore_errors=True)
