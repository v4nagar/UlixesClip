"""Durable job queue on PostgreSQL (docs/DECISIONS.md D-002).

Claim with FOR UPDATE SKIP LOCKED, heartbeat while running, bounded retries with backoff,
stale-heartbeat recovery. Handlers must be idempotent: a job may run more than once.
"""
from __future__ import annotations

import json
import socket
import threading
import os
import hashlib
from dataclasses import dataclass
from typing import Any

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

WORKER_ID = f"{socket.gethostname()}:{os.getpid()}"


@dataclass
class Job:
    organization_id: str
    id: str
    type: str
    resource_id: str
    attempt: int
    max_attempts: int
    input: dict[str, Any]


def connect(url: str) -> psycopg.Connection:
    return psycopg.connect(url, row_factory=dict_row, autocommit=True)


def emit(cur: psycopg.Cursor, org_id: str, topic: str, resource_type: str, resource_id: str, payload: dict[str, Any]) -> None:
    cur.execute(
        "INSERT INTO outbox_events (organization_id, topic, resource_type, resource_id, payload) VALUES (%s,%s,%s,%s,%s)",
        (org_id, topic, resource_type, resource_id, Jsonb(payload)),
    )


def recover_stale(conn: psycopg.Connection, stale_after_seconds: int, types: list[str] | None = None) -> list[Job]:
    """Running jobs whose worker stopped heartbeating go back to the queue (or fail when out of attempts).
    Returns the jobs that FAILED this way so the caller can run their type's final-failure handler."""
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """
            UPDATE jobs SET
              state = CASE WHEN attempt >= max_attempts THEN 'FAILED' ELSE 'RETRY_WAIT' END,
              error = jsonb_build_object('code','worker.lost','message','The worker processing this job stopped responding.','retryable', attempt < max_attempts),
              finished_at = CASE WHEN attempt >= max_attempts THEN now() END,
              locked_by = NULL, updated_at = now(), run_after = now()
            WHERE state = 'RUNNING' AND heartbeat_at < now() - make_interval(secs => %s)
              AND (%s::text[] IS NULL OR type = ANY(%s::text[]))  -- other job types belong to other workers (M7 integrations worker)
            RETURNING organization_id, id, state, type, resource_id, attempt, max_attempts, input
            """,
            (stale_after_seconds, types, types),
        )
        rows = cur.fetchall()
        for r in rows:
            emit(cur, r["organization_id"], f"job.{r['state'].lower()}", "job", r["id"], {"reason": "worker.lost"})
        return [Job(str(r["organization_id"]), str(r["id"]), r["type"], str(r["resource_id"]), r["attempt"], r["max_attempts"], r["input"])
                for r in rows if r["state"] == "FAILED"]


ANALYZE_PER_ORG = int(os.environ.get("ANALYZE_CONCURRENCY_PER_ORG", "2"))


def claim(conn: psycopg.Connection, types: list[str]) -> Job | None:
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(
            """
            UPDATE jobs j SET state = 'RUNNING', attempt = j.attempt + 1, locked_by = %s,
                   heartbeat_at = now(), updated_at = now(), error = NULL
            FROM (
              SELECT organization_id, id FROM jobs
              WHERE state IN ('QUEUED','RETRY_WAIT') AND run_after <= now() AND type = ANY(%s)
                AND (type <> 'project.analyze' OR (
                  SELECT count(*) FROM jobs r WHERE r.organization_id = jobs.organization_id
                    AND r.type = 'project.analyze' AND r.state = 'RUNNING') < COALESCE(
                  -- plan entitlement (reconciled from billing, M7); the env default applies to the free plan
                  (SELECT (o.entitlements->>'analyze_concurrency')::int FROM organizations o WHERE o.id = jobs.organization_id), %s))
              ORDER BY run_after, created_at
              FOR UPDATE SKIP LOCKED LIMIT 1
            ) c
            WHERE j.organization_id = c.organization_id AND j.id = c.id
            RETURNING j.organization_id, j.id, j.type, j.resource_id, j.attempt, j.max_attempts, j.input
            """,
            (WORKER_ID, types, ANALYZE_PER_ORG),
        )
        row = cur.fetchone()
        if not row:
            return None
        emit(cur, row["organization_id"], "job.running", "job", row["id"], {"type": row["type"], "attempt": row["attempt"]})
        return Job(**{k: (str(v) if k in ("organization_id", "id", "resource_id") else v) for k, v in row.items()})


def progress(conn: psycopg.Connection, job: Job, stage: str, done: int, total: int | None) -> bool:
    """Heartbeat + progress. Returns False if the job was canceled or lost its lock (stop working)."""
    with conn.cursor() as cur:
        cur.execute(
            """UPDATE jobs SET heartbeat_at = now(), stage = %s, progress_done = %s, progress_total = %s, updated_at = now()
               WHERE organization_id = %s AND id = %s AND state = 'RUNNING' AND locked_by = %s""",
            (stage, done, total, job.organization_id, job.id, WORKER_ID),
        )
        return cur.rowcount == 1


def finish(cur: psycopg.Cursor, job: Job, state: str, result: dict[str, Any] | None = None, error: dict[str, Any] | None = None) -> bool:
    """Terminal transition, only if this worker still owns the job. Call inside the handler's commit transaction."""
    cur.execute(
        """UPDATE jobs SET state = %s, result = %s, error = %s, finished_at = now(), updated_at = now(), locked_by = NULL
           WHERE organization_id = %s AND id = %s AND state = 'RUNNING' AND locked_by = %s""",
        (state, Jsonb(result) if result is not None else None, Jsonb(error) if error is not None else None, job.organization_id, job.id, WORKER_ID),
    )
    if cur.rowcount == 1:
        emit(cur, job.organization_id, f"job.{state.lower()}", "job", job.id, {"type": job.type, **({"error": error} if error else {})})
        return True
    return False


def retry_or_fail(conn: psycopg.Connection, job: Job, error: dict[str, Any]) -> str:
    with conn.transaction(), conn.cursor() as cur:
        if job.attempt < job.max_attempts:
            delay = min(600, 10 * 2 ** (job.attempt - 1))
            cur.execute(
                """UPDATE jobs SET state = 'RETRY_WAIT', error = %s, run_after = now() + make_interval(secs => %s), locked_by = NULL, updated_at = now()
                   WHERE organization_id = %s AND id = %s AND state = 'RUNNING' AND locked_by = %s""",
                (Jsonb({**error, "retryable": True}), delay, job.organization_id, job.id, WORKER_ID),
            )
            if cur.rowcount:
                emit(cur, job.organization_id, "job.retry_wait", "job", job.id, {"type": job.type, "error": error, "retry_in_s": delay})
            return "RETRY_WAIT"
        finish(cur, job, "FAILED", error={**error, "retryable": False})
        return "FAILED"


class Heartbeat:
    """Background heartbeat on its own connection so long ffmpeg runs keep the lock fresh."""

    def __init__(self, url: str, job: Job, interval: float):
        self.job, self.interval = job, interval
        self.stage, self.done, self.total = "starting", 0, None
        self.alive = True
        self._stop = threading.Event()
        self._conn = connect(url)
        self._t = threading.Thread(target=self._run, daemon=True)

    def __enter__(self) -> "Heartbeat":
        self._t.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._stop.set()
        self._t.join(timeout=5)
        self._conn.close()

    def update(self, stage: str, done: int, total: int | None) -> bool:
        self.stage, self.done, self.total = stage, done, total
        return self.alive

    def _run(self) -> None:
        while not self._stop.wait(self.interval):
            try:
                self.alive = progress(self._conn, self.job, self.stage, self.done, self.total)
            except psycopg.Error:
                pass  # transient; stale recovery handles a truly dead worker


def dumps(v: Any) -> str:
    return json.dumps(v, separators=(",", ":"), sort_keys=True)


def enqueue(cur: psycopg.Cursor, org: str, operation_id: str, type_: str, resource_id: str, input_: dict[str, Any],
            max_attempts: int = 3) -> None:
    """Idempotent job creation from inside a worker transaction (same contract as the API's enqueueJob)."""
    body = json.dumps(input_, sort_keys=True, separators=(",", ":"))
    cur.execute(
        """INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash, max_attempts)
           VALUES (%s,%s,%s,%s,'QUEUED',%s,%s,%s) ON CONFLICT (organization_id, operation_id) DO NOTHING RETURNING id""",
        (org, operation_id, type_, resource_id, Jsonb(input_), hashlib.sha256(body.encode()).hexdigest(), max_attempts),
    )
    row = cur.fetchone()
    if row:
        emit(cur, org, "job.queued", "job", row["id"], {"type": type_, "resource_id": str(resource_id)})
