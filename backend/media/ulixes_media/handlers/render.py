"""clip.preview and export.render jobs.

Both render an exact, immutable clip revision with the same compiler, fonts and subtitle renderer; only the
preset (size/quality) differs. Every result is probed and fully decoded before it becomes visible, and
the commit re-checks the clip/project/export rows under lock: deletion and cancellation win over a late
render, whose files are then removed.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
from pathlib import Path
from typing import Any

import psycopg
from psycopg.types.json import Jsonb

from .. import captions, render
from ..config import Config
from ..faults import point
from ..jobs import Heartbeat, Job, emit, finish
from ..media import Cancelled, MediaError

ALIVE_PROJECT = ("ANALYZING", "CURATING", "PREVIEWING", "READY")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _load_clip(conn: psycopg.Connection, org: str, clip_id: str, revision: int) -> dict[str, Any] | None:
    return conn.execute(
        """SELECT c.id, c.project_id, c.title, c.current_revision, c.deleted_at, c.preview_state, c.preview,
                  p.state AS project_state, p.deleted_at AS project_deleted,
                  r.composition, r.content_hash,
                  a.object_key, a.sha256, a.width, a.height, a.has_audio, a.deleted_at AS asset_deleted,
                  t.words_object_key
           FROM clips c
           JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
           JOIN clip_revisions r ON r.organization_id = c.organization_id AND r.clip_id = c.id AND r.revision = %s
           JOIN assets a ON a.organization_id = p.organization_id AND a.id = p.asset_id
           LEFT JOIN transcript_versions t ON t.organization_id = c.organization_id AND t.id = c.transcript_version_id
           WHERE c.organization_id = %s AND c.id = %s""",
        (revision, org, clip_id),
    ).fetchone()


def _words(cfg: Config, row: dict[str, Any]) -> list[dict[str, Any]]:
    if not row["words_object_key"]:
        return []
    return json.loads(cfg.object_path(row["words_object_key"]).read_text("utf8"))["words"]


def _source(cfg: Config, row: dict[str, Any]) -> render.Source:
    return render.Source(cfg.object_path(row["object_key"]), row["width"], row["height"], row["has_audio"], row["sha256"])


def _gone(row: dict[str, Any] | None) -> bool:
    return (row is None or row["deleted_at"] is not None or row["project_deleted"] is not None
            or row["asset_deleted"] is not None or row["project_state"] not in ALIVE_PROJECT)


def _settle_project(cur: psycopg.Cursor, org: str, project_id: str) -> None:
    """PREVIEWING -> READY once no preview is pending."""
    p = cur.execute("SELECT state FROM projects WHERE organization_id=%s AND id=%s FOR UPDATE", (org, project_id)).fetchone()
    if not p or p["state"] != "PREVIEWING":
        return
    left = cur.execute(
        """SELECT count(*) FILTER (WHERE preview_state IN ('PENDING','RENDERING')) AS pending,
                  count(*) FILTER (WHERE preview_state = 'FAILED') AS failed, count(*) AS total
           FROM clips WHERE organization_id=%s AND project_id=%s AND deleted_at IS NULL""",
        (org, project_id),
    ).fetchone()
    if left["pending"]:
        return
    cur.execute(
        """UPDATE projects SET state='READY', stage_detail = stage_detail || %s, updated_at=now()
           WHERE organization_id=%s AND id=%s""",
        (Jsonb({"previews_failed": left["failed"]}), org, project_id),
    )
    emit(cur, org, "project.ready", "project", project_id, {"state": "READY", "previews_failed": left["failed"]})


# ---------------------------------------------------------------- previews

def handle_preview(cfg: Config, conn: psycopg.Connection, job: Job, hb: Heartbeat) -> None:
    org, clip_id, revision = job.organization_id, job.resource_id, int(job.input["revision"])
    row = _load_clip(conn, org, clip_id, revision)
    if _gone(row):
        with conn.transaction(), conn.cursor() as cur:
            finish(cur, job, "CANCELED", result={"reason": "clip, project or source no longer available"})
        return
    if row["preview_state"] == "READY" and (row["preview"] or {}).get("revision") == revision:
        with conn.transaction(), conn.cursor() as cur:
            finish(cur, job, "SUCCEEDED", result={"already_ready": True})
        return
    if row["current_revision"] != revision:
        # An edit landed after this job was queued; the newer revision has its own preview job.
        with conn.transaction(), conn.cursor() as cur:
            finish(cur, job, "SUCCEEDED", result={"superseded_by": row["current_revision"]})
        return
    with conn.transaction():
        conn.execute("""UPDATE clips SET preview_state='RENDERING', updated_at=now()
                        WHERE organization_id=%s AND id=%s AND deleted_at IS NULL AND current_revision=%s""",
                     (org, clip_id, revision))
    work = cfg.object_path(f"orgs/{org}/clips/{clip_id}/.work-{job.id}")
    try:
        plan = render.compile_plan(row["composition"], _source(cfg, row), _words(cfg, row), preset="preview")
        out = render.execute(cfg, plan, work, lambda us: hb.update("rendering_preview", us, plan.duration_us))
        hb.update("verifying", plan.duration_us, plan.duration_us)
        checks = render.verify(cfg, out, plan)
        key = f"orgs/{org}/clips/{clip_id}/preview-r{revision}.mp4"
        final = cfg.object_path(key)
        final.parent.mkdir(parents=True, exist_ok=True)
        with conn.transaction(), conn.cursor() as cur:
            c = cur.execute(
                """SELECT c.deleted_at, c.current_revision, p.state, p.deleted_at AS pdel FROM clips c
                   JOIN projects p ON p.organization_id=c.organization_id AND p.id=c.project_id
                   WHERE c.organization_id=%s AND c.id=%s FOR UPDATE OF c, p""", (org, clip_id)).fetchone()
            if c["deleted_at"] is not None or c["pdel"] is not None or c["state"] not in ALIVE_PROJECT:
                finish(cur, job, "CANCELED", result={"reason": "deleted or canceled during render"})
                return
            if c["current_revision"] != revision:
                # Edited while rendering: never let an older render replace the preview of a newer revision.
                finish(cur, job, "SUCCEEDED", result={"superseded_by": c["current_revision"]})
                return
            os.replace(out, final)
            point("preview.after_publish")
            preview = {"revision": revision, "object_key": key, "renderer_version": render.RENDERER_VERSION,
                       "sha256": _sha256(final), **checks}
            cur.execute("UPDATE clips SET preview_state='READY', preview=%s, updated_at=now() WHERE organization_id=%s AND id=%s",
                        (Jsonb(preview), org, clip_id))
            emit(cur, org, "clip.preview_ready", "project", row["project_id"], {"clip_id": clip_id, "revision": revision})
            _settle_project(cur, org, row["project_id"])
            if not finish(cur, job, "SUCCEEDED", result=preview):
                raise Cancelled()
    except MediaError as e:
        _preview_failed(conn, job, row["project_id"], {"code": e.code, "message": str(e)})
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _preview_failed(conn: psycopg.Connection, job: Job, project_id: str, error: dict[str, Any], finish_job: bool = True) -> None:
    """Marks the clip's preview FAILED only if the failed revision is still current; the last good render is kept (as stale)."""
    revision = int(job.input.get("revision", 0))
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """UPDATE clips SET preview_state='FAILED', preview = COALESCE(preview, '{}'::jsonb) || %s, updated_at=now()
               WHERE organization_id=%s AND id=%s AND deleted_at IS NULL AND current_revision=%s""",
            (Jsonb({"error": {**error, "revision": revision}}), job.organization_id, job.resource_id, revision))
        _settle_project(cur, job.organization_id, project_id)
        if finish_job:
            finish(cur, job, "FAILED", error={**error, "retryable": False})


def preview_final_failure(conn: psycopg.Connection, job: Job) -> None:
    row = conn.execute("SELECT project_id FROM clips WHERE organization_id=%s AND id=%s", (job.organization_id, job.resource_id)).fetchone()
    if row:
        _preview_failed(conn, job, str(row["project_id"]), {"code": "worker.error", "message": "Preview rendering failed after several attempts."},
                        finish_job=False)


# ---------------------------------------------------------------- exports

def _slug(title: str) -> str:
    s = re.sub(r"[^A-Za-z0-9]+", "-", title).strip("-").lower()[:50]
    return s or "clip"


def _load_export(conn: psycopg.Connection, org: str, export_id: str) -> dict[str, Any] | None:
    return conn.execute("SELECT * FROM exports WHERE organization_id=%s AND id=%s", (org, export_id)).fetchone()


def _set_export(conn: psycopg.Connection, job: Job, state: str) -> bool:
    with conn.transaction():
        cur = conn.execute(
            """UPDATE exports SET state=%s, updated_at=now() WHERE organization_id=%s AND id=%s
               AND deleted_at IS NULL AND state IN ('QUEUED','RENDERING','VALIDATING')""",
            (state, job.organization_id, job.resource_id))
        if cur.rowcount:
            emit(conn.cursor(), job.organization_id, f"export.{state.lower()}", "export", job.resource_id, {"state": state})
        return cur.rowcount == 1


def handle_export(cfg: Config, conn: psycopg.Connection, job: Job, hb: Heartbeat) -> None:
    org, export_id = job.organization_id, job.resource_id
    ex = _load_export(conn, org, export_id)
    row = _load_clip(conn, org, str(ex["clip_id"]), ex["revision"]) if ex else None
    if ex is None or ex["deleted_at"] is not None or ex["state"] not in ("QUEUED", "RENDERING", "VALIDATING") or _gone(row):
        with conn.transaction(), conn.cursor() as cur:
            if ex is not None and ex["state"] in ("QUEUED", "RENDERING", "VALIDATING"):
                cur.execute("UPDATE exports SET state='CANCELED', updated_at=now() WHERE organization_id=%s AND id=%s", (org, export_id))
            finish(cur, job, "CANCELED", result={"reason": "export, clip or project no longer available"})
        return
    burn = ex["preset"].get("captions", "burn") == "burn"
    comp = row["composition"]
    key = render.cache_key(org, comp, row["sha256"], "final", burn)
    base = f"orgs/{org}/exports/{export_id}"
    name = _slug(row["title"])
    work = cfg.object_path(f"{base}/.work-{job.id}")
    work.mkdir(parents=True, exist_ok=True)
    try:
        words = _words(cfg, row)
        sidecar_cues = captions.build_cues(words, {**comp, "captions": {**comp["captions"], "enabled": True}})
        (work / "clip.srt").write_text(captions.to_srt(sidecar_cues), "utf8")
        (work / "clip.vtt").write_text(captions.to_vtt(sidecar_cues), "utf8")

        hit = conn.execute(
            """SELECT id, object_key, sha256, duration_us, verification FROM exports
               WHERE organization_id=%s AND cache_key=%s AND state='READY' AND deleted_at IS NULL
               ORDER BY created_at DESC LIMIT 1""", (org, key)).fetchone()
        reused = None
        if hit and cfg.object_path(hit["object_key"]).exists():
            out = work / "out.mp4"
            shutil.copyfile(cfg.object_path(hit["object_key"]), out)
            if _sha256(out) != hit["sha256"]:
                raise RuntimeError("cached export failed its checksum")
            checks, reused = hit["verification"], hit["id"]
        else:
            if not _set_export(conn, job, "RENDERING"):
                return _stop_canceled(conn, job)
            plan = render.compile_plan(comp, _source(cfg, row), words, preset="final", burn_captions=burn)
            out = render.execute(cfg, plan, work, lambda us: hb.update("rendering", us, plan.duration_us))
            if not _set_export(conn, job, "VALIDATING"):
                return _stop_canceled(conn, job)
            hb.update("verifying", plan.duration_us, plan.duration_us)
            checks = render.verify(cfg, out, plan)
        digest = _sha256(out)

        with conn.transaction(), conn.cursor() as cur:
            cur_ex = cur.execute("SELECT state, deleted_at FROM exports WHERE organization_id=%s AND id=%s FOR UPDATE", (org, export_id)).fetchone()
            alive = cur.execute(
                """SELECT 1 FROM clips c JOIN projects p ON p.organization_id=c.organization_id AND p.id=c.project_id
                   WHERE c.organization_id=%s AND c.id=%s AND c.deleted_at IS NULL AND p.deleted_at IS NULL""",
                (org, ex["clip_id"])).fetchone()
            if cur_ex["deleted_at"] is not None or cur_ex["state"] not in ("QUEUED", "RENDERING", "VALIDATING") or not alive:
                if cur_ex["state"] in ("QUEUED", "RENDERING", "VALIDATING"):
                    cur.execute("UPDATE exports SET state='CANCELED', updated_at=now() WHERE organization_id=%s AND id=%s", (org, export_id))
                finish(cur, job, "CANCELED", result={"reason": "deleted or canceled during render"})
                return
            keys = {"mp4": f"{base}/{name}.mp4", "srt": f"{base}/{name}.srt", "vtt": f"{base}/{name}.vtt"}
            for ext, k in keys.items():
                dest = cfg.object_path(k)
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.replace(out if ext == "mp4" else work / f"clip.{ext}", dest)
            point("export.after_publish")  # files in place, row not yet committed
            cur.execute(
                """UPDATE exports SET state='READY', object_key=%s, sidecars=%s, sha256=%s, duration_us=%s, renderer_version=%s,
                          cache_key=%s, verification=%s, reused_from=%s, failure=NULL, updated_at=now()
                   WHERE organization_id=%s AND id=%s""",
                (keys["mp4"], Jsonb({"srt": keys["srt"], "vtt": keys["vtt"]}), digest, checks["duration_us"], render.RENDERER_VERSION,
                 key, Jsonb(checks), reused, org, export_id))
            emit(cur, org, "export.ready", "export", export_id, {"state": "READY", "clip_id": str(ex["clip_id"]), "revision": ex["revision"]})
            if not finish(cur, job, "SUCCEEDED", result={"sha256": digest, "reused_from": str(reused) if reused else None, **checks}):
                raise Cancelled()
    except MediaError as e:
        _export_failed(conn, job, {"code": e.code, "message": str(e)})
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _stop_canceled(conn: psycopg.Connection, job: Job) -> None:
    """The export was canceled or deleted while we worked: close the job, publish nothing."""
    with conn.transaction(), conn.cursor() as cur:
        cur.execute("""UPDATE exports SET state='CANCELED', updated_at=now() WHERE organization_id=%s AND id=%s
                       AND state IN ('QUEUED','RENDERING','VALIDATING')""", (job.organization_id, job.resource_id))
        finish(cur, job, "CANCELED", result={"reason": "export canceled or deleted during render"})


def _export_failed(conn: psycopg.Connection, job: Job, error: dict[str, Any], finish_job: bool = True) -> None:
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """UPDATE exports SET state='FAILED', failure=%s, updated_at=now() WHERE organization_id=%s AND id=%s
               AND state IN ('QUEUED','RENDERING','VALIDATING')""",
            (Jsonb(error), job.organization_id, job.resource_id))
        if cur.rowcount:
            emit(cur, job.organization_id, "export.failed", "export", job.resource_id, {"state": "FAILED", **error})
        if finish_job:
            finish(cur, job, "FAILED", error={**error, "retryable": False})


def export_final_failure(conn: psycopg.Connection, job: Job) -> None:
    _export_failed(conn, job, {"code": "worker.error", "message": "Export failed after several attempts."}, finish_job=False)
