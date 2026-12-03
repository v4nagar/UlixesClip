import type { FastifyInstance } from "fastify";
import { generateKey, type Scope } from "../apikeys.js";
import { requireOrg } from "../auth.js";
import type { Deps } from "../app.js";
import { conflict, notFound } from "../errors.js";
import { pageLimit } from "../pagination.js";

/**
 * Key management for workspace admins (browser session only: keys cannot manage keys). The full key is returned once,
 * at creation; afterwards only its prefix is shown.
 */
const MAX_ACTIVE_KEYS = 20;
const idParams = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } } as const;
const view = (k: Record<string, unknown>) => ({
  id: k.id,
  name: k.name,
  prefix: `ulx_${k.prefix}_…`,
  scope: k.scope,
  rate_limit_per_minute: k.rate_limit_per_minute,
  created_by_email: k.created_by_email,
  created_at: k.created_at,
  expires_at: k.expires_at,
  last_used_at: k.last_used_at,
  revoked_at: k.revoked_at,
  state: k.revoked_at ? "revoked" : k.expires_at && (k.expires_at as Date) <= new Date() ? "expired" : "active",
});

export async function apiKeyRoutes(app: FastifyInstance, { sql }: Deps) {
  const cols = sql`k.id, k.name, k.prefix, k.scope, k.rate_limit_per_minute, k.created_at, k.expires_at, k.last_used_at, k.revoked_at, u.email AS created_by_email`;

  app.get("/v1/api-keys", { preHandler: requireOrg(sql, "admin") }, async (req) => {
    const rows = await sql`SELECT ${cols} FROM api_keys k JOIN users u ON u.id = k.created_by
                           WHERE k.organization_id = ${req.membership!.orgId} ORDER BY k.created_at DESC LIMIT 200`;
    return { items: rows.map(view) };
  });

  app.post<{ Body: { name: string; scope: Scope; rate_limit_per_minute?: number; expires_in_days?: number } }>(
    "/v1/api-keys",
    {
      preHandler: requireOrg(sql, "admin"),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["name", "scope"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 80 },
            scope: { enum: ["read", "write"] },
            rate_limit_per_minute: { type: "integer", minimum: 1, maximum: 6000 },
            expires_in_days: { type: "integer", minimum: 1, maximum: 730 },
          },
        },
      },
    },
    async (req, reply) => {
      const { orgId } = req.membership!;
      const { key, prefix, secretHash } = generateKey();
      const row = await sql.begin(async (tx) => {
        // Serialise creations per workspace so the cap cannot be raced past.
        await tx`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
        const [{ n }] = (await tx`SELECT count(*)::int AS n FROM api_keys WHERE organization_id = ${orgId} AND revoked_at IS NULL
                                    AND (expires_at IS NULL OR expires_at > now())`) as unknown as [{ n: number }];
        if (n >= MAX_ACTIVE_KEYS) throw conflict("api_key.limit", `A workspace can have at most ${MAX_ACTIVE_KEYS} active keys; revoke one first.`);
        const days = req.body.expires_in_days;
        const [k] = await tx`
          INSERT INTO api_keys (organization_id, name, prefix, secret_hash, scope, rate_limit_per_minute, created_by, expires_at)
          VALUES (${orgId}, ${req.body.name.trim()}, ${prefix}, ${secretHash}, ${req.body.scope}, ${req.body.rate_limit_per_minute ?? 120},
                  ${req.user!.id}, ${days ? sql`now() + make_interval(days => ${days})` : null})
          RETURNING id, name, prefix, scope, rate_limit_per_minute, created_at, expires_at, last_used_at, revoked_at`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
                 VALUES (${orgId}, ${req.user!.id}, 'api_key.create', 'api_key', ${k!.id}, ${tx.json({ scope: req.body.scope, prefix })})`;
        return k!;
      });
      // The only time the secret leaves the server.
      return reply.status(201).send({ ...view({ ...row, created_by_email: req.user!.email }), key });
    },
  );

  app.post<{ Params: { id: string } }>("/v1/api-keys/:id/revoke", { preHandler: requireOrg(sql, "admin"), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [k] = await sql`SELECT id FROM api_keys WHERE organization_id = ${orgId} AND id = ${req.params.id}`;
    if (!k) throw notFound("API key");
    // Revoking twice is harmless; only the first revocation is recorded.
    const revoked = await sql`UPDATE api_keys SET revoked_at = now(), revoked_by = ${req.user!.id}
                              WHERE organization_id = ${orgId} AND id = ${k.id} AND revoked_at IS NULL RETURNING id`;
    if (revoked.length) await sql`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id) VALUES (${orgId}, ${req.user!.id}, 'api_key.revoke', 'api_key', ${k.id})`;
    const [row] = await sql`SELECT ${cols} FROM api_keys k JOIN users u ON u.id = k.created_by WHERE k.organization_id = ${orgId} AND k.id = ${k.id}`;
    return view(row!);
  });

  app.get<{ Params: { id: string }; Querystring: { before?: string; limit?: string } }>(
    "/v1/api-keys/:id/requests",
    {
      preHandler: requireOrg(sql, "admin"),
      schema: { params: idParams, querystring: { type: "object", additionalProperties: false, properties: { before: { type: "string", pattern: "^[0-9]{1,18}$" }, limit: { type: "string", pattern: "^[0-9]{1,3}$" } } } },
    },
    async (req) => {
      const { orgId } = req.membership!;
      const [k] = await sql`SELECT id FROM api_keys WHERE organization_id = ${orgId} AND id = ${req.params.id}`;
      if (!k) throw notFound("API key");
      const limit = pageLimit(req.query.limit, 50, 200);
      const before = req.query.before ? Number(req.query.before) : null;
      const rows = await sql<{ id: string; request_id: string; method: string; route: string; status: number; error_code: string | null; duration_ms: number; occurred_at: Date }[]>`
        SELECT id::text, request_id, method, route, status, error_code, duration_ms, occurred_at FROM api_key_requests
        WHERE organization_id = ${orgId} AND key_id = ${k.id} ${before ? sql`AND id < ${before}` : sql``}
        ORDER BY id DESC LIMIT ${limit + 1}`;
      const page = rows.slice(0, limit);
      return { items: page, next_before: rows.length > limit ? page.at(-1)!.id : null };
    },
  );
}
