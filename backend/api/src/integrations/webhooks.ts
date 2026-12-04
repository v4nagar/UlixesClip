import { randomUUID } from "node:crypto";
import type { Sql } from "postgres";
import type { Config } from "../config.js";
import { open } from "./seal.js";
import { DestinationError, sendWebhook, webhookSignature, type WebhookSender } from "./webhook-http.js";

export const WEBHOOK_EVENTS = ["project.ready", "project.failed", "project.canceled", "export.ready", "export.failed", "export.canceled"] as const;
export const webhookAAD = (org: string, id: string) => `webhook:${org}:${id}`;
export const retrySeconds = (attempt: number) => Math.min(3600, 30 * 2 ** (attempt - 1));
const MAX_ATTEMPTS = 8;

/** Durable at-least-once delivery. Claim leases and completion fences support multiple workers. */
export async function runWebhookOnce(sql: Sql, cfg: Config, send: WebhookSender = sendWebhook): Promise<boolean> {
  if (!cfg.tokenKey) return false;
  await sql`UPDATE webhook_deliveries d SET state = 'CANCELED', finished_at = now(), lease_id = NULL, lease_until = NULL
    FROM webhook_endpoints e WHERE e.organization_id = d.organization_id AND e.id = d.endpoint_id
    AND e.disabled_at IS NOT NULL AND d.state IN ('QUEUED','RETRY_WAIT','RUNNING')`;
  await sql`UPDATE webhook_deliveries SET state = 'FAILED', error_code = 'worker.lost', finished_at = now(), lease_id = NULL, lease_until = NULL
    WHERE state = 'RUNNING' AND lease_until < now() AND attempts >= ${MAX_ATTEMPTS}`;
  const lease = randomUUID();
  const [d] = await sql`
    WITH due AS (
      SELECT organization_id, id FROM webhook_deliveries
      WHERE ((state IN ('QUEUED','RETRY_WAIT') AND available_at <= now()) OR (state = 'RUNNING' AND lease_until < now()))
        AND attempts < ${MAX_ATTEMPTS}
      ORDER BY available_at, id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE webhook_deliveries d SET state = 'RUNNING', attempts = attempts + 1,
      lease_id = ${lease}, lease_until = now() + interval '60 seconds'
      FROM due WHERE d.organization_id = due.organization_id AND d.id = due.id RETURNING d.*`;
  if (!d) return false;
  const [endpoint] = await sql`SELECT url, secret_ciphertext FROM webhook_endpoints
    WHERE organization_id = ${d.organization_id} AND id = ${d.endpoint_id} AND disabled_at IS NULL`;
  let status: number | null = null;
  let error: string | null = null;
  let state = "CANCELED";
  if (endpoint) {
    let retryable = true;
    try {
      const secret = open(cfg.tokenKey, endpoint.secret_ciphertext, webhookAAD(d.organization_id, d.endpoint_id));
      status = await send(endpoint.url, d.body, {
        "x-ulixes-event-id": d.event_id,
        "x-ulixes-delivery-id": d.id,
        "x-ulixes-signature": webhookSignature(secret, d.body, Math.floor(Date.now() / 1000)),
      });
      if (status < 200 || status >= 300) error = "receiver.http_error";
      retryable = status === 408 || status === 429 || status >= 500;
    } catch (e) {
      error = e instanceof DestinationError ? "destination.blocked" : "delivery.failed";
      retryable = !(e instanceof DestinationError);
    }
    state = !error ? "DELIVERED" : retryable && d.attempts < MAX_ATTEMPTS ? "RETRY_WAIT" : "FAILED";
  }
  await sql`UPDATE webhook_deliveries SET state = ${state}, status_code = ${status}, error_code = ${error},
    available_at = now() + make_interval(secs => ${retrySeconds(d.attempts)}),
    finished_at = ${state === "RETRY_WAIT" ? null : new Date()}, lease_id = NULL, lease_until = NULL
    WHERE organization_id = ${d.organization_id} AND id = ${d.id} AND state = 'RUNNING' AND lease_id = ${lease}`;
  return true;
}
