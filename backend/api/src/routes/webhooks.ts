import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { requireOrg } from "../auth.js";
import { AppError, conflict, invalid, notFound } from "../errors.js";
import { seal } from "../integrations/seal.js";
import { webhookUrl } from "../integrations/webhook-http.js";
import { WEBHOOK_EVENTS, webhookAAD } from "../integrations/webhooks.js";

const params = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } as const;

export async function webhookRoutes(app: FastifyInstance, { sql, cfg }: Deps) {
  const columns = sql`id, url, events, created_at, disabled_at`;
  app.get("/v1/webhooks", { preHandler: requireOrg(sql, "admin") }, async (req) => ({
    configured: !!cfg.tokenKey, supported_events: WEBHOOK_EVENTS,
    items: await sql`SELECT ${columns} FROM webhook_endpoints WHERE organization_id = ${req.membership!.orgId} ORDER BY created_at DESC LIMIT 200`,
  }));
  app.post<{ Body: { url: string; events: string[] } }>("/v1/webhooks", {
    preHandler: requireOrg(sql, "admin"),
    schema: { body: { type: "object", additionalProperties: false, required: ["url", "events"], properties: {
      url: { type: "string", minLength: 1, maxLength: 2048 },
      events: { type: "array", minItems: 1, maxItems: 6, uniqueItems: true, items: { enum: [...WEBHOOK_EVENTS] } },
    } } },
  }, async (req, reply) => {
    if (!cfg.tokenKey) throw new AppError(503, "webhook.not_configured", "Configure TOKEN_ENCRYPTION_KEY on the API and integrations worker first.");
    let url: string;
    try { url = webhookUrl(req.body.url).href; } catch { throw invalid("webhook.destination", "Use a public IPv4 HTTPS destination on port 443 without query parameters, credentials or a fragment."); }
    const org = req.membership!.orgId;
    const id = randomUUID();
    const secret = randomBytes(32).toString("base64url");
    const sealed = seal(cfg.tokenKey, secret, webhookAAD(org, id));
    const row = await sql.begin(async (tx) => {
      await tx`SELECT id FROM organizations WHERE id = ${org} FOR UPDATE`;
      const [count] = await tx`SELECT count(*)::int AS n FROM webhook_endpoints WHERE organization_id = ${org} AND disabled_at IS NULL`;
      if (count!.n >= 20) throw conflict("webhook.limit", "Disable an endpoint before adding more than 20 active endpoints.");
      const [endpoint] = await tx`INSERT INTO webhook_endpoints (organization_id, id, url, events, secret_ciphertext, created_by)
        VALUES (${org}, ${id}, ${url}, ${req.body.events}, ${sealed}, ${req.user!.id}) RETURNING ${columns}`;
      await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id)
        VALUES (${org}, ${req.user!.id}, 'webhook.create', 'webhook', ${id})`;
      return endpoint;
    });
    return reply.header("cache-control", "no-store").status(201).send({ ...row, secret });
  });
  app.post<{ Params: { id: string } }>("/v1/webhooks/:id/disable", { preHandler: requireOrg(sql, "admin"), schema: { params } }, async (req) => {
    const org = req.membership!.orgId;
    return sql.begin(async (tx) => {
      const [endpoint] = await tx`SELECT ${columns} FROM webhook_endpoints WHERE organization_id = ${org} AND id = ${req.params.id} FOR UPDATE`;
      if (!endpoint) throw notFound("Webhook");
      if (!endpoint.disabled_at) {
        await tx`UPDATE webhook_endpoints SET disabled_at = now() WHERE organization_id = ${org} AND id = ${endpoint.id}`;
        await tx`UPDATE webhook_deliveries SET state = 'CANCELED', finished_at = now(), lease_id = NULL, lease_until = NULL
          WHERE organization_id = ${org} AND endpoint_id = ${endpoint.id} AND state IN ('QUEUED','RETRY_WAIT','RUNNING')`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id)
          VALUES (${org}, ${req.user!.id}, 'webhook.disable', 'webhook', ${endpoint.id})`;
      }
      const [result] = await tx`SELECT ${columns} FROM webhook_endpoints WHERE organization_id = ${org} AND id = ${endpoint.id}`;
      return result;
    });
  });
  app.get<{ Params: { id: string } }>("/v1/webhooks/:id/deliveries", { preHandler: requireOrg(sql, "admin"), schema: { params } }, async (req) => {
    const org = req.membership!.orgId;
    const [endpoint] = await sql`SELECT id FROM webhook_endpoints WHERE organization_id = ${org} AND id = ${req.params.id}`;
    if (!endpoint) throw notFound("Webhook");
    return { items: await sql`SELECT id, event_id, event_type, state, attempts, status_code, error_code, created_at, finished_at, available_at
      FROM webhook_deliveries WHERE organization_id = ${org} AND endpoint_id = ${endpoint.id} ORDER BY created_at DESC, id DESC LIMIT 100` };
  });
  app.post<{ Params: { id: string } }>("/v1/webhook-deliveries/:id/retry", { preHandler: requireOrg(sql, "admin"), schema: { params } }, async (req) => {
    const org = req.membership!.orgId;
    return sql.begin(async (tx) => {
      const [d] = await tx`SELECT d.id, d.state, e.disabled_at FROM webhook_deliveries d
        JOIN webhook_endpoints e ON e.organization_id = d.organization_id AND e.id = d.endpoint_id
        WHERE d.organization_id = ${org} AND d.id = ${req.params.id} FOR UPDATE OF e, d`;
      if (!d) throw notFound("Delivery");
      if (d.disabled_at || d.state !== "FAILED") throw conflict("webhook.not_retryable", "Only failed deliveries to active endpoints can be retried.");
      await tx`UPDATE webhook_deliveries SET state = 'QUEUED', attempts = 0, status_code = NULL, error_code = NULL,
        finished_at = NULL, available_at = now() WHERE organization_id = ${org} AND id = ${d.id}`;
      await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id)
        VALUES (${org}, ${req.user!.id}, 'webhook.retry', 'webhook_delivery', ${d.id})`;
      return { id: d.id, state: "QUEUED" };
    });
  });
}
