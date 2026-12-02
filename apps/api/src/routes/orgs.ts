import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { requireOrg, requireUser } from "../auth.js";
import { notFound } from "../errors.js";

export async function orgRoutes(app: FastifyInstance, { sql }: Deps) {
  app.post<{ Body: { name: string } }>(
    "/v1/orgs",
    {
      preHandler: requireUser,
      schema: { body: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 120 } } } },
    },
    async (req, reply) => {
      const org = await sql.begin(async (tx) => {
        const [o] = await tx`INSERT INTO organizations (name) VALUES (${req.body.name.trim()}) RETURNING id, name`;
        await tx`INSERT INTO memberships (organization_id, user_id, role) VALUES (${o!.id}, ${req.user!.id}, 'owner')`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action) VALUES (${o!.id}, ${req.user!.id}, 'org.create')`;
        return o!;
      });
      return reply.status(201).send({ ...org, role: "owner" });
    },
  );

  app.get("/v1/orgs/current/members", { preHandler: requireOrg(sql, "viewer") }, async (req) => {
    const members = await sql`
      SELECT u.id, u.email, u.display_name, m.role, m.created_at FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = ${req.membership!.orgId} ORDER BY m.created_at`;
    return { members };
  });

  /** Adds an existing account to the workspace. Invitations by email arrive with M6. */
  app.post<{ Body: { email: string; role: "admin" | "editor" | "viewer" } }>(
    "/v1/orgs/current/members",
    {
      preHandler: requireOrg(sql, "admin"),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "role"],
          properties: { email: { type: "string", maxLength: 254 }, role: { enum: ["admin", "editor", "viewer"] } },
        },
      },
    },
    async (req, reply) => {
      const [u] = await sql`SELECT id FROM users WHERE email = ${req.body.email.trim().toLowerCase()}`;
      if (!u) throw notFound("account");
      await sql.begin(async (tx) => {
        await tx`
          INSERT INTO memberships (organization_id, user_id, role) VALUES (${req.membership!.orgId}, ${u.id}, ${req.body.role})
          ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role WHERE memberships.role <> 'owner'`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
          VALUES (${req.membership!.orgId}, ${req.user!.id}, 'member.upsert', 'user', ${u.id}, ${tx.json({ role: req.body.role })})`;
      });
      return reply.status(201).send({ ok: true });
    },
  );
}
