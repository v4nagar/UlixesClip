import { createHash } from "node:crypto";
import type { TransactionSql } from "postgres";
import { canonicalJson } from "./idempotency.js";

/** Transactional outbox: events are written in the same transaction as the state change they describe. */
export async function emit(
  tx: TransactionSql,
  e: { orgId: string; topic: string; resourceType: string; resourceId: string; payload: Record<string, unknown> },
): Promise<void> {
  await tx`
    INSERT INTO outbox_events (organization_id, topic, resource_type, resource_id, payload)
    VALUES (${e.orgId}, ${e.topic}, ${e.resourceType}, ${e.resourceId}, ${tx.json(e.payload as never)})`;
}

export interface JobRow {
  id: string;
  organization_id: string;
  operation_id: string;
  type: string;
  state: string;
  resource_id: string;
}

/**
 * Enqueues a job exactly once per (tenant, operation_id). Retried API calls return the
 * existing job instead of starting duplicate processing.
 */
export async function enqueueJob(
  tx: TransactionSql,
  j: { orgId: string; operationId: string; type: string; resourceId: string; input: Record<string, unknown>; maxAttempts?: number },
): Promise<JobRow> {
  const inputHash = createHash("sha256").update(canonicalJson(j.input)).digest("hex");
  const [row] = await tx<JobRow[]>`
    INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash, max_attempts)
    VALUES (${j.orgId}, ${j.operationId}, ${j.type}, ${j.resourceId}, 'QUEUED', ${tx.json(j.input as never)}, ${inputHash}, ${j.maxAttempts ?? 3})
    ON CONFLICT (organization_id, operation_id) DO NOTHING
    RETURNING id, organization_id, operation_id, type, state, resource_id`;
  if (row) {
    await emit(tx, { orgId: j.orgId, topic: "job.queued", resourceType: "job", resourceId: row.id, payload: { type: j.type, resource_id: j.resourceId } });
    return row;
  }
  const [existing] = await tx<JobRow[]>`
    SELECT id, organization_id, operation_id, type, state, resource_id FROM jobs
    WHERE organization_id = ${j.orgId} AND operation_id = ${j.operationId}`;
  return existing!;
}

/** Cancels queued/waiting jobs for a resource; running jobs see the resource state and stop cooperatively. */
export async function cancelPendingJobs(tx: TransactionSql, orgId: string, resourceId: string): Promise<void> {
  await tx`
    UPDATE jobs SET state = 'CANCELED', finished_at = now(), updated_at = now()
    WHERE organization_id = ${orgId} AND resource_id = ${resourceId} AND state IN ('QUEUED','RETRY_WAIT')`;
}

/** Pending preview/export jobs of a project's clips (cancel/delete of the project). */
export async function cancelPendingClipJobs(tx: TransactionSql, orgId: string, projectId: string): Promise<void> {
  await tx`
    UPDATE jobs SET state = 'CANCELED', finished_at = now(), updated_at = now()
    WHERE organization_id = ${orgId} AND state IN ('QUEUED','RETRY_WAIT') AND (
      (type = 'clip.preview' AND resource_id IN (SELECT id FROM clips WHERE organization_id = ${orgId} AND project_id = ${projectId}))
      OR (type = 'export.render' AND resource_id IN (
        SELECT e.id FROM exports e JOIN clips c ON c.organization_id = e.organization_id AND c.id = e.clip_id
        WHERE e.organization_id = ${orgId} AND c.project_id = ${projectId})))`;
}
