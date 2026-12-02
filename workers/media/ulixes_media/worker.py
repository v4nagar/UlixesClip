"""Worker entry point: python -m ulixes_media.worker [--once] [--types asset.probe,...]"""
from __future__ import annotations

import argparse
import logging
import signal
import time
import traceback

from .config import Config
from .handlers import HANDLERS
from .jobs import Heartbeat, claim, connect, recover_stale, retry_or_fail, WORKER_ID
from .media import Cancelled

log = logging.getLogger("ulixes.worker")


def run_one(cfg: Config, conn, types: list[str]) -> bool:
    """Claims and runs at most one job. Returns True if a job was processed."""
    job = claim(conn, types)
    if job is None:
        return False
    log.info("job %s %s attempt %d", job.type, job.id, job.attempt)
    with Heartbeat(cfg.database_url, job, cfg.heartbeat_seconds) as hb:
        try:
            HANDLERS[job.type](cfg, conn, job, hb)
        except Cancelled:
            log.info("job %s stopped: canceled or lost ownership", job.id)
        except Exception as e:  # infrastructure/unexpected: bounded retry
            log.error("job %s failed: %s\n%s", job.id, e, traceback.format_exc())
            state = retry_or_fail(conn, job, {"code": "worker.error", "message": "Processing failed unexpectedly."})
            if state == "FAILED" and job.type == "asset.probe":
                with conn.transaction(), conn.cursor() as cur:
                    cur.execute(
                        """UPDATE assets SET state='FAILED', failure='{"code":"worker.error","message":"Processing failed after several attempts."}'::jsonb,
                               updated_at=now() WHERE organization_id=%s AND id=%s AND state='VALIDATING' AND deleted_at IS NULL""",
                        (job.organization_id, job.resource_id),
                    )
    return True


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true", help="process available jobs then exit")
    ap.add_argument("--types", default=",".join(HANDLERS), help="comma-separated job types")
    ap.add_argument("--poll", type=float, default=1.0)
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    cfg = Config.from_env()
    types = [t for t in args.types.split(",") if t]
    unknown = [t for t in types if t not in HANDLERS]
    if unknown:
        raise SystemExit(f"no handler for {unknown}")
    stopping = False

    def stop(*_: object) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    conn = connect(cfg.database_url)
    log.info("worker %s handling %s (storage %s)", WORKER_ID, types, cfg.storage_dir)
    while not stopping:
        recover_stale(conn, cfg.stale_after_seconds)
        worked = run_one(cfg, conn, types)
        if not worked:
            if args.once:
                break
            time.sleep(args.poll)
    conn.close()


if __name__ == "__main__":
    main()
