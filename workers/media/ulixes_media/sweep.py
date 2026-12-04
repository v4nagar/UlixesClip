"""Retention and cleanup sweeper: python -m ulixes_media.sweep [--grace SECONDS]

Soft deletion removes access immediately (API/DB); this sweeper does what must happen later, idempotently:

1. expire upload sessions past their TTL (asset -> DELETED/upload_expired) and remove multipart staging
   directories that no open session owns;
2. delete sources past `retention_until` (deletion_reason 'retention') and settle what depended on them;
3. finish projects stuck in CANCEL_REQUESTED once no job for them is running, and settle/release credit reservations
   whose project already has an outcome;
4. purge bytes: deleted projects (clip previews, exports), deleted sources (original/proxy/thumbnail; transcripts too
   once no live project uses the source), FAILED/CANCELED exports, superseded preview renders, orphaned `.work-*`
   directories of jobs that are no longer running, and object directories with no database row.

5. measure how much the storage holds (storage_usage), which the API uses to enforce STORAGE_QUOTA_GB.

Storage is reached through cfg.store (local directory or S3 bucket, store.py). Every storage decision is re-derived from
the database each run, so a crash mid-sweep is harmless. One sweeper runs at a time (Postgres advisory lock). Keys are
built from database UUIDs only, never from user input.
"""
from __future__ import annotations

import argparse
import logging
import re
import time
from typing import Any

import psycopg

from .config import Config
from .jobs import connect

log = logging.getLogger("ulixes.sweep")
LOCK_KEY = 0x5E1C_C1EA  # pg advisory lock id for the sweeper
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
WORK = re.compile(r"^\.work-([0-9a-f-]{36})$")
PREVIEW = re.compile(r"^preview-r(\d+)\.mp4$")


def _rm(store: Any, key: str, counts: dict[str, int], name: str) -> None:
    if store.delete_prefix(key):
        counts[name] = counts.get(name, 0) + 1


def _old(entry: Any, grace_s: float) -> bool:
    return time.time() - entry.mtime > grace_s


def sweep(cfg: Config, conn: psycopg.Connection, *, grace_s: float = 3600.0) -> dict[str, int]:
    """Runs one sweep. Returns counts of what changed (empty when another sweeper holds the lock)."""
    if not conn.execute("SELECT pg_try_advisory_lock(%s) AS ok", (LOCK_KEY,)).fetchone()["ok"]:
        return {}
    try:
        counts: dict[str, int] = {}
        _expire_uploads(cfg, conn, counts)
        _expire_sources(conn, counts)
        _finish_stuck_cancels(conn, counts, grace_s)
        _reconcile_credits(conn, counts)
        _trim_api_key_logs(conn, counts)
        _purge(cfg, conn, counts, grace_s)
        _measure(cfg, conn)
        if counts:
            log.info("sweep: %s", counts)
        return counts
    finally:
        conn.execute("SELECT pg_advisory_unlock(%s)", (LOCK_KEY,))


# ---------------------------------------------------------------- database state

def _expire_uploads(cfg: Config, conn: psycopg.Connection, counts: dict[str, int]) -> None:
    with conn.transaction(), conn.cursor() as cur:
        rows = cur.execute(
            """UPDATE upload_sessions SET status = 'EXPIRED'
               WHERE status IN ('OPEN', 'COMPLETING') AND expires_at < now()
               RETURNING organization_id, asset_id""").fetchall()
        for r in rows:
            cur.execute(
                """UPDATE assets SET state = 'DELETED', deleted_at = now(), deletion_reason = 'upload_expired', updated_at = now()
                   WHERE organization_id = %s AND id = %s AND state = 'UPLOADING' AND deleted_at IS NULL""",
                (r["organization_id"], r["asset_id"]))
        if rows:
            counts["uploads_expired"] = len(rows)
    # Staged parts: keep only those of sessions that can still receive parts.
    live = conn.execute("SELECT id, storage_upload_id FROM upload_sessions WHERE status IN ('OPEN', 'COMPLETING')").fetchall()
    n = cfg.store.discard_stale_multipart({str(r["id"]) for r in live}, {r["storage_upload_id"] for r in live}, 3600.0)
    if n:
        counts["multipart_dirs_removed"] = n


API_KEY_LOG_DAYS = 30


def _trim_api_key_logs(conn: psycopg.Connection, counts: dict[str, int]) -> None:
    """Developer API request logs are kept 30 days; quota windows only matter for the current minute."""
    with conn.transaction(), conn.cursor() as cur:
        n = cur.execute("DELETE FROM api_key_requests WHERE occurred_at < now() - make_interval(days => %s)", (API_KEY_LOG_DAYS,)).rowcount
        w = cur.execute("DELETE FROM api_key_usage WHERE window_start < now() - interval '1 hour'").rowcount
        if n:
            counts["api_key_requests_trimmed"] = n
        if w:
            counts["api_key_usage_windows_trimmed"] = w


def _expire_sources(conn: psycopg.Connection, counts: dict[str, int]) -> None:
    with conn.transaction(), conn.cursor() as cur:
        rows = cur.execute(
            """UPDATE assets SET state = 'DELETED', deleted_at = now(), deletion_reason = 'retention', updated_at = now()
               WHERE deleted_at IS NULL AND retention_until IS NOT NULL AND retention_until < now()
               RETURNING organization_id, id""").fetchall()
        for r in rows:
            cur.execute("SELECT settle_after_source_deleted(%s, %s, 'retention')", (r["organization_id"], r["id"]))
        if rows:
            counts["sources_expired"] = len(rows)


def _finish_stuck_cancels(conn: psycopg.Connection, counts: dict[str, int], grace_s: float) -> None:
    """CANCEL_REQUESTED waits for the running job to notice; if that job is gone (crashed, out of attempts), finish it."""
    with conn.transaction(), conn.cursor() as cur:
        rows = cur.execute(
            """UPDATE projects p SET state = 'CANCELED', updated_at = now()
               WHERE p.state = 'CANCEL_REQUESTED' AND p.updated_at < now() - make_interval(secs => %s)
                 AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.organization_id = p.organization_id AND j.resource_id = p.id
                                 AND j.state IN ('RUNNING', 'QUEUED', 'RETRY_WAIT'))
               RETURNING organization_id, id""", (min(grace_s, 300),)).fetchall()
        for r in rows:
            cur.execute("""INSERT INTO outbox_events (organization_id, topic, resource_type, resource_id, payload)
                           VALUES (%s, 'project.canceled', 'project', %s, '{"state":"CANCELED","reason":"sweeper"}')""",
                        (r["organization_id"], r["id"]))
        if rows:
            counts["stuck_cancels_finished"] = len(rows)


def _reconcile_credits(conn: psycopg.Connection, counts: dict[str, int]) -> None:
    """Backstop for the projects_credit_outcome trigger: a reservation still 'reserved' whose project already reached
    an outcome is settled or released now (credit_resolve is exactly-once, so this can never double-charge)."""
    with conn.transaction(), conn.cursor() as cur:
        rows = cur.execute(
            """SELECT r.organization_id, r.id,
                      CASE WHEN p.state IN ('PREVIEWING', 'READY') THEN 'settled' ELSE 'released' END AS outcome
               FROM credit_reservations r JOIN projects p ON p.organization_id = r.organization_id AND p.reservation_id = r.id
               WHERE r.state = 'reserved'
                 AND (p.state IN ('PREVIEWING', 'READY', 'FAILED', 'CANCELED', 'DELETED') OR p.deleted_at IS NOT NULL)""").fetchall()
        n = 0
        for r in rows:
            n += bool(cur.execute("SELECT credit_resolve(%s, %s, %s) AS changed", (r["organization_id"], r["id"], r["outcome"])).fetchone()["changed"])
        if n:
            counts["credit_reservations_reconciled"] = n


# ---------------------------------------------------------------- bytes

def _purge(cfg: Config, conn: psycopg.Connection, counts: dict[str, int], grace_s: float) -> None:
    store = cfg.store

    # Deleted projects: their clips' previews and their exports.
    for p in conn.execute("SELECT organization_id, id FROM projects WHERE deleted_at IS NOT NULL AND purged_at IS NULL").fetchall():
        org = str(p["organization_id"])
        for c in conn.execute("SELECT id FROM clips WHERE organization_id = %s AND project_id = %s", (org, p["id"])).fetchall():
            _rm(store, f"orgs/{org}/clips/{c['id']}", counts, "clip_dirs_removed")
            for e in conn.execute("SELECT id FROM exports WHERE organization_id = %s AND clip_id = %s", (org, c["id"])).fetchall():
                _rm(store, f"orgs/{org}/exports/{e['id']}", counts, "export_dirs_removed")
        with conn.transaction():
            conn.execute("""UPDATE exports e SET purged_at = now() FROM clips c
                            WHERE c.organization_id = %s AND c.project_id = %s AND e.organization_id = c.organization_id
                              AND e.clip_id = c.id AND e.purged_at IS NULL""", (org, p["id"]))
            conn.execute("UPDATE projects SET purged_at = now() WHERE organization_id = %s AND id = %s", (org, p["id"]))
        counts["projects_purged"] = counts.get("projects_purged", 0) + 1

    # Deleted sources: media always; the directory (incl. transcripts) once no live project uses the source.
    for a in conn.execute("SELECT organization_id, id FROM assets WHERE deleted_at IS NOT NULL AND purged_at IS NULL").fetchall():
        org, aid = str(a["organization_id"]), str(a["id"])
        d = f"orgs/{org}/assets/{aid}"
        live = conn.execute("SELECT 1 FROM projects WHERE organization_id = %s AND asset_id = %s AND deleted_at IS NULL LIMIT 1",
                            (org, aid)).fetchone()
        if live:
            for f in store.children(d):
                if f.name != "transcripts" and not WORK.match(f.name):
                    _rm(store, f"{d}/{f.name}", counts, "source_files_removed")
            continue  # transcripts stay readable for the live project; revisited each sweep
        _rm(store, d, counts, "asset_dirs_removed")
        if not store.children(d):
            with conn.transaction():
                conn.execute("UPDATE assets SET purged_at = now() WHERE organization_id = %s AND id = %s", (org, aid))
            counts["assets_purged"] = counts.get("assets_purged", 0) + 1

    # Exports that will never be delivered (failed/canceled) and exports deleted on their own.
    for e in conn.execute(
        """SELECT organization_id, id FROM exports
           WHERE purged_at IS NULL AND (deleted_at IS NOT NULL OR state IN ('FAILED', 'CANCELED'))
             AND updated_at < now() - make_interval(secs => %s)""", (grace_s,)).fetchall():
        _rm(store, f"orgs/{e['organization_id']}/exports/{e['id']}", counts, "export_dirs_removed")
        with conn.transaction():
            conn.execute("UPDATE exports SET purged_at = now() WHERE organization_id = %s AND id = %s", (e["organization_id"], e["id"]))

    running = {str(r["id"]) for r in conn.execute("SELECT id FROM jobs WHERE state = 'RUNNING'").fetchall()}
    n = store.sweep_scratch(running, min(grace_s, 600))
    if n:
        counts["work_dirs_removed"] = counts.get("work_dirs_removed", 0) + n
    for org_dir in store.children("orgs"):
        if not UUID.match(org_dir.name):
            continue
        org = org_dir.name
        known: dict[str, set[str]] = {
            "assets": {str(r["id"]) for r in conn.execute("SELECT id FROM assets WHERE organization_id = %s", (org,)).fetchall()},
            "clips": {str(r["id"]) for r in conn.execute("SELECT id FROM clips WHERE organization_id = %s", (org,)).fetchall()},
            "exports": {str(r["id"]) for r in conn.execute("SELECT id FROM exports WHERE organization_id = %s", (org,)).fetchall()},
        }
        current_preview: dict[str, Any] = {
            str(r["id"]): (r["preview"] or {}).get("revision")
            for r in conn.execute("SELECT id, preview FROM clips WHERE organization_id = %s AND deleted_at IS NULL", (org,)).fetchall()
        }
        kinds = {k.name for k in store.children(f"orgs/{org}") if k.is_dir}
        for kind, ids in known.items():
            if kind not in kinds:
                continue
            for d in store.children(f"orgs/{org}/{kind}"):
                if not UUID.match(d.name):
                    continue
                key = f"orgs/{org}/{kind}/{d.name}"
                if d.name not in ids:
                    # Written by a job whose row never committed (or was removed): orphan after the grace period.
                    if _old(d, grace_s):
                        _rm(store, key, counts, "orphan_dirs_removed")
                    continue
                for f in store.children(key):
                    m = WORK.match(f.name)
                    if m and m.group(1) not in running and _old(f, min(grace_s, 600)):
                        _rm(store, f"{key}/{f.name}", counts, "work_dirs_removed")  # crashed or killed job left its scratch directory
                    pm = PREVIEW.match(f.name) if kind == "clips" else None
                    if pm and d.name in current_preview and int(pm.group(1)) != current_preview[d.name] and _old(f, grace_s):
                        _rm(store, f"{key}/{f.name}", counts, "superseded_previews_removed")


def _measure(cfg: Config, conn: psycopg.Connection) -> None:
    """Records how much the storage holds; the API adds uploads started since then (STORAGE_QUOTA_GB)."""
    started = conn.execute("SELECT now() AS t").fetchone()["t"]  # uploads from here on are counted by the API
    used, count = cfg.store.usage()
    with conn.transaction():
        conn.execute(
            """INSERT INTO storage_usage (id, driver, used_bytes, object_count, measured_at) VALUES (1, %s, %s, %s, %s)
               ON CONFLICT (id) DO UPDATE SET driver = EXCLUDED.driver, used_bytes = EXCLUDED.used_bytes,
                 object_count = EXCLUDED.object_count, measured_at = EXCLUDED.measured_at""",
            (cfg.store.driver, used, count, started))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--grace", type=float, default=3600.0, help="seconds before orphaned files are removed")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    cfg = Config.from_env()
    conn = connect(cfg.database_url)
    print(sweep(cfg, conn, grace_s=args.grace))
    conn.close()


if __name__ == "__main__":
    main()
