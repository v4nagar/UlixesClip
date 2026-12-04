"""Worker entry point: python -m ulixes_media.worker [--once] [--types asset.probe,...]"""
from __future__ import annotations

import argparse
import logging
import os
import signal
import sys
import time
import traceback

from .config import Config
from .handlers import FINAL_FAILURE, HANDLERS
from .jobs import Heartbeat, claim, connect, recover_stale, retry_or_fail, WORKER_ID  # noqa: F401
from .media import Cancelled
from .sweep import sweep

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
            if state == "FAILED" and job.type in FINAL_FAILURE:
                FINAL_FAILURE[job.type](conn, job)
    return True


def recover(cfg: Config, conn, types: list[str] | None = None) -> None:
    """Requeue jobs whose worker died; for jobs that ran out of attempts that way, settle their resource
    (e.g. mark the project FAILED) exactly as an in-process final failure would, so nothing stays stuck."""
    for job in recover_stale(conn, cfg.stale_after_seconds, types):
        log.warning("job %s %s lost its worker on the final attempt", job.type, job.id)
        if job.type in FINAL_FAILURE:
            try:
                FINAL_FAILURE[job.type](conn, job)
            except Exception:  # never let settling one job stop the worker
                log.exception("final-failure handler for %s failed", job.id)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true", help="process available jobs then exit")
    ap.add_argument("--types", default=",".join(HANDLERS), help="comma-separated job types")
    ap.add_argument("--poll", type=float, default=1.0)
    ap.add_argument("--sweep-every", type=float, default=float(os.environ.get("SWEEP_INTERVAL_SECONDS", 600)),
                    help="seconds between retention/cleanup sweeps (0 disables)")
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
    log.info("worker %s handling %s (storage %s: %s)", WORKER_ID, types, cfg.storage_driver, cfg.s3["bucket"] if cfg.s3 else cfg.storage_dir)
    last_sweep = 0.0
    parent = int(os.environ.get("ULIXES_PARENT_PID", "0") or 0)
    while not stopping:
        if parent and not _alive(parent):
            # The launcher (scripts/run-py.mjs) was killed without passing a signal on, which Windows does not do for
            # child processes. Stop instead of running on as an orphan; a job cut short is recovered by its heartbeat.
            log.warning("launcher process %s is gone; stopping", parent)
            break
        recover(cfg, conn, types)
        if args.sweep_every and time.monotonic() - last_sweep >= args.sweep_every:
            last_sweep = time.monotonic()
            try:
                sweep(cfg, conn)
            except Exception:
                log.exception("sweep failed")
        worked = run_one(cfg, conn, types)
        if not worked:
            if args.once:
                break
            time.sleep(args.poll)
    conn.close()


def _alive(pid: int) -> bool:
    if sys.platform == "win32":
        import ctypes

        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not h:
            return False
        try:
            return k.WaitForSingleObject(h, 0) == 0x102  # WAIT_TIMEOUT: still running
        finally:
            k.CloseHandle(h)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


if __name__ == "__main__":
    main()
