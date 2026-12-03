import { hostname } from "node:os";
import type { Sql, TransactionSql } from "postgres";

/**
 * TypeScript client for the Postgres job queue (same table and rules as workers/media/ulixes_media/jobs.py, D-002):
 * claim with FOR UPDATE SKIP LOCKED, heartbeat, bounded retries with backoff, stale-heartbeat recovery.
 * The integrations worker uses it for job types that need provider credentials (publish.upload), so the media
 * worker never holds OAuth secrets (D-034).
 */
export const WORKER_ID = `${hostname()}:node:${process.pid}`;

export interface Job {
  organization_id: string;
  id: string;
  type: string;
  resource_id: string;
  attempt: number;
  max_attempts: number;
  input: Record<string, unknown>;
}

async function emit(tx: Sql | TransactionSql, orgId: string, topic: string, jobId: string, payload: object) {
  await tx`INSERT INTO outbox_events (organization_id, topic, resource_type, resource_id, payload) VALUES (${orgId}, ${topic}, 'job', ${jobId}, ${tx.json(payload as never)})`;
}

export async function claim(sql: Sql, types: string[]): Promise<Job | null> {
  return sql.begin(async (tx) => {
    const [row] = await tx<Job[]>`
      UPDATE jobs j SET state = 'RUNNING', attempt = j.attempt + 1, locked_by = ${WORKER_ID}, heartbeat_at = now(), updated_at = now(), error = NULL
      FROM (SELECT organization_id, id FROM jobs WHERE state IN ('QUEUED','RETRY_WAIT') AND run_after <= now() AND type = ANY(${types})
            ORDER BY run_after, created_at FOR UPDATE SKIP LOCKED LIMIT 1) c
      WHERE j.organization_id = c.organization_id AND j.id = c.id
      RETURNING j.organization_id, j.id, j.type, j.resource_id, j.attempt, j.max_attempts, j.input`;
    if (!row) return null;
    await emit(tx, row.organization_id, "job.running", row.id, { type: row.type, attempt: row.attempt });
    return row;
  });
}

export async function heartbeat(sql: Sql, job: Job, stage: string, done = 0, total: number | null = null): Promise<boolean> {
  const r = await sql`UPDATE jobs SET heartbeat_at = now(), stage = ${stage}, progress_done = ${done}, progress_total = ${total}, updated_at = now()
                      WHERE organization_id = ${job.organization_id} AND id = ${job.id} AND state = 'RUNNING' AND locked_by = ${WORKER_ID}`;
  return r.count === 1;
}

export async function finish(tx: Sql | TransactionSql, job: Job, state: "SUCCEEDED" | "FAILED", result: object | null, error: object | null = null): Promise<boolean> {
  const r = await tx`UPDATE jobs SET state = ${state}, result = ${result ? tx.json(result as never) : null}, error = ${error ? tx.json(error as never) : null},
                       finished_at = now(), updated_at = now(), locked_by = NULL
                     WHERE organization_id = ${job.organization_id} AND id = ${job.id} AND state = 'RUNNING' AND locked_by = ${WORKER_ID}`;
  if (r.count === 1) await emit(tx, job.organization_id, `job.${state.toLowerCase()}`, job.id, { type: job.type });
  return r.count === 1;
}

/** Waits without consuming an attempt (e.g. polling YouTube processing). */
export async function defer(tx: Sql | TransactionSql, job: Job, seconds: number, stage: string) {
  await tx`UPDATE jobs SET state = 'RETRY_WAIT', attempt = greatest(attempt - 1, 0), stage = ${stage}, run_after = now() + make_interval(secs => ${seconds}),
             locked_by = NULL, updated_at = now() WHERE organization_id = ${job.organization_id} AND id = ${job.id} AND state = 'RUNNING' AND locked_by = ${WORKER_ID}`;
}

/** Bounded retry with exponential backoff; returns the resulting job state. */
export async function retryOrFail(tx: Sql | TransactionSql, job: Job, error: { code: string; message: string }): Promise<"RETRY_WAIT" | "FAILED"> {
  if (job.attempt < job.max_attempts) {
    const delay = Math.min(600, 10 * 2 ** (job.attempt - 1));
    await tx`UPDATE jobs SET state = 'RETRY_WAIT', error = ${tx.json({ ...error, retryable: true })}, run_after = now() + make_interval(secs => ${delay}),
               locked_by = NULL, updated_at = now() WHERE organization_id = ${job.organization_id} AND id = ${job.id} AND state = 'RUNNING' AND locked_by = ${WORKER_ID}`;
    return "RETRY_WAIT";
  }
  await finish(tx, job, "FAILED", null, { ...error, retryable: false });
  return "FAILED";
}

/** Jobs of these types whose worker stopped heartbeating go back to the queue; returns the ones out of attempts. */
export async function recoverStale(sql: Sql, types: string[], staleAfterSeconds: number): Promise<Job[]> {
  return sql.begin(async (tx) => {
    const rows = await tx<(Job & { state: string })[]>`
      UPDATE jobs SET state = CASE WHEN attempt >= max_attempts THEN 'FAILED' ELSE 'RETRY_WAIT' END,
        error = jsonb_build_object('code','worker.lost','message','The worker processing this job stopped responding.','retryable', attempt < max_attempts),
        finished_at = CASE WHEN attempt >= max_attempts THEN now() END, locked_by = NULL, updated_at = now(), run_after = now()
      WHERE state = 'RUNNING' AND type = ANY(${types}) AND heartbeat_at < now() - make_interval(secs => ${staleAfterSeconds})
      RETURNING organization_id, id, state, type, resource_id, attempt, max_attempts, input`;
    for (const r of rows) await emit(tx, r.organization_id, `job.${r.state.toLowerCase()}`, r.id, { reason: "worker.lost" });
    return rows.filter((r) => r.state === "FAILED");
  });
}
