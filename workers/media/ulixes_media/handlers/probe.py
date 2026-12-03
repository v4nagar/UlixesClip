"""asset.probe: validate uploaded bytes and build playback derivatives.

Steps: load asset -> verify checksum of stored bytes -> ffprobe -> decode check -> proxy MP4 + thumbnail
-> commit metadata/artifacts atomically, unless the asset was deleted meanwhile (deletion wins).
"""
from __future__ import annotations

import hashlib
import os
import shutil
from pathlib import Path

import psycopg
from psycopg.types.json import Jsonb

from ..config import Config
from ..faults import point
from ..jobs import Heartbeat, Job, emit, finish
from ..media import Cancelled, MediaError, decode_check, make_proxy, make_thumbnail, probe


def _sha256(path: Path, hb: Heartbeat, size: int) -> str:
    h = hashlib.sha256()
    done = 0
    with path.open("rb") as f:
        while chunk := f.read(8 * 1024 * 1024):
            h.update(chunk)
            done += len(chunk)
            if not hb.update("verifying", done, size):
                raise Cancelled()
    return h.hexdigest()


def _fail_asset(conn: psycopg.Connection, job: Job, err: MediaError) -> None:
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """UPDATE assets SET state = 'FAILED', failure = %s, updated_at = now()
               WHERE organization_id = %s AND id = %s AND deleted_at IS NULL AND state = 'VALIDATING'""",
            (Jsonb({"code": err.code, "message": str(err)}), job.organization_id, job.resource_id),
        )
        if cur.rowcount:
            emit(cur, job.organization_id, "asset.failed", "asset", job.resource_id, {"state": "FAILED", "code": err.code, "message": str(err)})
        finish(cur, job, "FAILED", error={"code": err.code, "message": str(err), "retryable": False})


def handle(cfg: Config, conn: psycopg.Connection, job: Job, hb: Heartbeat) -> None:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT object_key, size_bytes, sha256, state, deleted_at FROM assets WHERE organization_id = %s AND id = %s",
            (job.organization_id, job.resource_id),
        )
        a = cur.fetchone()
    if a is None or a["deleted_at"] is not None or a["state"] not in ("VALIDATING", "READY"):
        with conn.transaction(), conn.cursor() as cur:
            finish(cur, job, "CANCELED", result={"reason": "asset deleted or not awaiting validation"})
        return
    if a["state"] == "READY":  # an earlier attempt already committed
        with conn.transaction(), conn.cursor() as cur:
            finish(cur, job, "SUCCEEDED", result={"already_ready": True})
        return

    src = cfg.object_path(a["object_key"])
    try:
        if not src.exists() or src.stat().st_size != a["size_bytes"]:
            raise MediaError("media.missing_bytes", "The uploaded file is missing or incomplete. Upload it again.")
        if _sha256(src, hb, a["size_bytes"]) != a["sha256"]:
            raise MediaError("media.checksum_mismatch", "The stored file does not match what was uploaded. Upload it again.")
        hb.update("probing", 0, None)
        info = probe(cfg, src)
        if info.duration_us > cfg.max_source_duration_us:
            raise MediaError("media.too_long", f"The video is longer than the {cfg.max_source_duration_us // 60_000_000} minute limit.")
        hb.update("decode_check", 0, None)
        decode_check(cfg, src)
    except MediaError as e:
        _fail_asset(conn, job, e)
        return

    # Derivatives go to a temp dir and are moved into place only after they are complete.
    base_key = a["object_key"].rsplit("/", 1)[0]
    work = cfg.object_path(f"{base_key}/.work-{job.id}")
    work.mkdir(parents=True, exist_ok=True)
    try:
        proxy_tmp, thumb_tmp = work / "proxy.mp4", work / "thumb.jpg"
        make_proxy(cfg, src, proxy_tmp, info.duration_us, lambda us: hb.update("proxy", us, info.duration_us))
        hb.update("thumbnail", 0, None)
        make_thumbnail(cfg, src, thumb_tmp, info.duration_us)
        proxy_check = probe(cfg, proxy_tmp)  # verify the derivative is itself a readable video
        if abs(proxy_check.duration_us - info.duration_us) > 500_000:
            raise RuntimeError(f"proxy duration {proxy_check.duration_us} differs from source {info.duration_us}")

        artifacts = {"proxy": f"{base_key}/proxy.mp4", "thumbnail": f"{base_key}/thumb.jpg"}
        with conn.transaction(), conn.cursor() as cur:
            cur.execute(
                "SELECT deleted_at, state FROM assets WHERE organization_id = %s AND id = %s FOR UPDATE",
                (job.organization_id, job.resource_id),
            )
            cur_a = cur.fetchone()
            if cur_a["deleted_at"] is not None or cur_a["state"] != "VALIDATING":
                finish(cur, job, "CANCELED", result={"reason": "asset deleted during validation"})
                return
            os.replace(proxy_tmp, cfg.object_path(artifacts["proxy"]))
            os.replace(thumb_tmp, cfg.object_path(artifacts["thumbnail"]))
            point("probe.after_publish")
            cur.execute(
                """UPDATE assets SET state = 'READY', duration_us = %s, width = %s, height = %s, rotation = %s,
                       fps_num = %s, fps_den = %s, has_audio = %s, probe = %s, artifacts = %s, failure = NULL, updated_at = now()
                   WHERE organization_id = %s AND id = %s""",
                (info.duration_us, info.width, info.height, info.rotation, info.fps_num, info.fps_den, info.has_audio,
                 Jsonb({**info.summary, "variable_frame_rate": info.variable_frame_rate}), Jsonb(artifacts),
                 job.organization_id, job.resource_id),
            )
            if not finish(cur, job, "SUCCEEDED", result={"duration_us": info.duration_us}):
                raise Cancelled()  # lost ownership: roll back so another attempt owns the outcome
            emit(cur, job.organization_id, "asset.ready", "asset", job.resource_id, {"state": "READY", "duration_us": info.duration_us})
    finally:
        shutil.rmtree(work, ignore_errors=True)


def on_final_failure(conn: psycopg.Connection, job: Job) -> None:
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """UPDATE assets SET state='FAILED', failure='{"code":"worker.error","message":"Processing failed after several attempts."}'::jsonb,
                   updated_at=now() WHERE organization_id=%s AND id=%s AND state='VALIDATING' AND deleted_at IS NULL""",
            (job.organization_id, job.resource_id),
        )
