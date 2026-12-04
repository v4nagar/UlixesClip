import type { FastifyInstance } from "fastify";
import type { TransactionSql } from "postgres";
import type { Deps } from "../app.js";
import { hasRole, requireOrg, requireUser, type Role } from "../auth.js";
import { chargeUnits, CREDIT_POLICY, createWorkspace } from "../credits.js";
import { AppError, conflict, forbidden, notFound } from "../errors.js";

const uuid = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } as const;
const ROLES = ["owner", "admin", "editor", "viewer"] as const;

export interface OrgSettings {
  /** Whether viewers may download finished exports. Default policy: yes (spec §11 asks for it to be explicit and visible). */
  viewer_downloads: boolean;
}
export const orgSettings = (raw: unknown): OrgSettings => ({
  viewer_downloads: (raw as Partial<OrgSettings> | null)?.viewer_downloads !== false,
});

/** Locks the workspace's memberships (serializes owner-count checks) and returns them. */
async function lockMembers(tx: TransactionSql, orgId: string) {
  return tx<{ user_id: string; role: Role }[]>`SELECT user_id, role FROM memberships WHERE organization_id = ${orgId} ORDER BY user_id FOR UPDATE`;
}
const lastOwner = () => new AppError(409, "member.last_owner", "A workspace needs at least one owner. Make someone else owner first.");

export async function orgRoutes(app: FastifyInstance, { sql, cfg }: Deps) {
  app.post<{ Body: { name: string } }>(
    "/v1/orgs",
    {
      preHandler: requireUser,
      schema: { body: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 120 } } } },
    },
    async (req, reply) => {
      const org = await sql.begin(async (tx) => {
        const o = await createWorkspace(tx, cfg, req.body.name.trim(), req.user!.id);
        await tx`INSERT INTO audit_events (organization_id, actor_id, action) VALUES (${o.id}, ${req.user!.id}, 'org.create')`;
        return o;
      });
      return reply.status(201).send({ ...org, role: "owner" });
    },
  );

  app.get("/v1/orgs/current", { preHandler: requireOrg(sql) }, async (req) => {
    const [o] = await sql`SELECT id, name, settings, created_at FROM organizations WHERE id = ${req.membership!.orgId}`;
    return { id: o!.id, name: o!.name, created_at: o!.created_at, role: req.membership!.role, settings: orgSettings(o!.settings) };
  });

  app.patch<{ Body: { name?: string; viewer_downloads?: boolean } }>(
    "/v1/orgs/current",
    {
      preHandler: requireOrg(sql, "admin"),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: { name: { type: "string", minLength: 1, maxLength: 120 }, viewer_downloads: { type: "boolean" } },
        },
      },
    },
    async (req) => {
      const { orgId } = req.membership!;
      const b = req.body;
      const o = await sql.begin(async (tx) => {
        const [cur] = await tx`SELECT name, settings FROM organizations WHERE id = ${orgId} FOR UPDATE`;
        const settings = { ...(cur!.settings as object), ...orgSettings(cur!.settings), ...(b.viewer_downloads === undefined ? {} : { viewer_downloads: b.viewer_downloads }) };
        const [o] = await tx`UPDATE organizations SET name = ${b.name?.trim() ?? cur!.name}, settings = ${tx.json(settings)}, updated_at = now()
                             WHERE id = ${orgId} RETURNING id, name, settings`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, context) VALUES (${orgId}, ${req.user!.id}, 'org.update', ${tx.json(b)})`;
        return o!;
      });
      return { id: o.id, name: o.name, role: req.membership!.role, settings: orgSettings(o.settings) };
    },
  );

  app.get("/v1/orgs/current/members", { preHandler: requireOrg(sql, "viewer") }, async (req) => {
    const members = await sql`
      SELECT u.id, u.email, u.display_name, m.role, m.can_publish, m.created_at FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = ${req.membership!.orgId} ORDER BY m.created_at`;
    return { members };
  });

  /** Adds an existing account to the workspace. Email invitations need an email provider (not configured at Level A). */
  app.post<{ Body: { email: string; role: Role } }>(
    "/v1/orgs/current/members",
    {
      preHandler: requireOrg(sql, "admin"),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "role"],
          properties: { email: { type: "string", maxLength: 254 }, role: { enum: ROLES } },
        },
      },
    },
    async (req, reply) => {
      const { orgId, role: mine } = req.membership!;
      if (req.body.role === "owner" && mine !== "owner") throw forbidden("Only an owner can add another owner.");
      const [u] = await sql`SELECT id FROM users WHERE email = ${req.body.email.trim().toLowerCase()}`;
      if (!u) throw notFound("account");
      await sql.begin(async (tx) => {
        const [row] = await tx`
          INSERT INTO memberships (organization_id, user_id, role) VALUES (${orgId}, ${u.id}, ${req.body.role})
          ON CONFLICT (organization_id, user_id) DO NOTHING RETURNING user_id`;
        if (!row) throw conflict("member.exists", "This account is already a member; change its role instead.");
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
          VALUES (${orgId}, ${req.user!.id}, 'member.add', 'user', ${u.id}, ${tx.json({ role: req.body.role })})`;
      });
      return reply.status(201).send({ ok: true });
    },
  );

  app.patch<{ Params: { userId: string }; Body: { role?: Role; can_publish?: boolean } }>(
    "/v1/orgs/current/members/:userId",
    {
      preHandler: requireOrg(sql, "admin"),
      schema: {
        params: { type: "object", required: ["userId"], properties: { userId: uuid } },
        body: { type: "object", additionalProperties: false, minProperties: 1, properties: { role: { enum: ROLES }, can_publish: { type: "boolean" } } },
      },
    },
    async (req) => {
      const { orgId, role: mine } = req.membership!;
      await sql.begin(async (tx) => {
        const members = await lockMembers(tx, orgId);
        const target = members.find((m) => m.user_id === req.params.userId);
        if (!target) throw notFound("member");
        const to = req.body.role ?? target.role;
        if (req.body.can_publish !== undefined) {
          // Publishing permission for editors (owners/admins always may publish). Same owner rule as role changes.
          if (target.role === "owner" && mine !== "owner") throw forbidden("Only an owner can change ownership.");
          await tx`UPDATE memberships SET can_publish = ${req.body.can_publish} WHERE organization_id = ${orgId} AND user_id = ${target.user_id}`;
          await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
            VALUES (${orgId}, ${req.user!.id}, 'member.can_publish', 'user', ${target.user_id}, ${tx.json({ can_publish: req.body.can_publish })})`;
          if (req.body.role === undefined) return;
        }
        // Ownership is the owner's to give or take; admins manage everyone else.
        if ((target.role === "owner" || to === "owner") && mine !== "owner") throw forbidden("Only an owner can change ownership.");
        if (target.role === "owner" && to !== "owner" && members.filter((m) => m.role === "owner").length === 1) throw lastOwner();
        await tx`UPDATE memberships SET role = ${to} WHERE organization_id = ${orgId} AND user_id = ${target.user_id}`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
          VALUES (${orgId}, ${req.user!.id}, 'member.role', 'user', ${target.user_id}, ${tx.json({ from: target.role, to })})`;
      });
      return { ok: true };
    },
  );

  app.delete<{ Params: { userId: string } }>(
    "/v1/orgs/current/members/:userId",
    { preHandler: requireOrg(sql, "viewer"), schema: { params: { type: "object", required: ["userId"], properties: { userId: uuid } } } },
    async (req, reply) => {
      const { orgId, role: mine } = req.membership!;
      const self = req.params.userId === req.user!.id;
      await sql.begin(async (tx) => {
        const members = await lockMembers(tx, orgId);
        const target = members.find((m) => m.user_id === req.params.userId);
        if (!target) throw notFound("member");
        // Anyone may leave; removing someone else needs admin, and removing an owner needs an owner.
        if (!self && !hasRole(mine, "admin")) throw forbidden();
        if (!self && target.role === "owner" && mine !== "owner") throw forbidden("Only an owner can remove an owner.");
        if (target.role === "owner" && members.filter((m) => m.role === "owner").length === 1) throw lastOwner();
        await tx`DELETE FROM memberships WHERE organization_id = ${orgId} AND user_id = ${target.user_id}`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
          VALUES (${orgId}, ${req.user!.id}, ${self ? "member.leave" : "member.remove"}, 'user', ${target.user_id}, ${tx.json({ role: target.role })})`;
      });
      return reply.status(204).send();
    },
  );

  /** Balance, reservations, expiry and consumption history for the active workspace (spec §6 GET /v1/usage). */
  app.get<{ Querystring: { duration_us?: string } }>("/v1/usage", { preHandler: requireOrg(sql) }, async (req) => {
    const { orgId } = req.membership!;
    const [totals] = await sql`
      SELECT credit_available(${orgId})::int AS available,
             COALESCE((SELECT sum(quantity) FROM credit_reservations WHERE organization_id = ${orgId} AND state = 'reserved'), 0)::int AS reserved,
             COALESCE((SELECT -sum(delta) FROM credit_entries WHERE organization_id = ${orgId} AND kind = 'settle'), 0)::int AS consumed`;
    const grants = await sql`
      SELECT id, quantity::int, credit_grant_remaining(organization_id, id)::int AS remaining, expires_at, expires_at <= now() AS expired,
             policy_version, note, created_at
      FROM credit_grants WHERE organization_id = ${orgId} ORDER BY expires_at, id`;
    const history = await sql`
      SELECT r.id, r.quantity::int, r.state, r.created_at, r.resolved_at, r.resource_type, r.resource_id,
             p.title AS project_title, (p.deleted_at IS NOT NULL) AS project_deleted, p.source_end_us - p.source_start_us AS duration_us
      FROM credit_reservations r
      LEFT JOIN projects p ON r.resource_type = 'project' AND p.organization_id = r.organization_id AND p.id = r.resource_id
      WHERE r.organization_id = ${orgId} ORDER BY r.created_at DESC, r.id DESC LIMIT 50`;
    const d = req.query.duration_us === undefined ? null : Number(req.query.duration_us);
    return {
      policy: {
        version: CREDIT_POLICY,
        description: "1 unit per started minute of the selected interval, minimum 1. Reserved when processing starts; charged when analysis succeeds; returned if it fails, is canceled or the project is deleted first. Previews and basic exports are included.",
        starter_units: cfg.limits.starterCreditUnits,
      },
      ...totals,
      estimate: d !== null && Number.isFinite(d) && d > 0 ? { duration_us: d, units: chargeUnits(d) } : null,
      grants,
      history: history.map((h) => ({ ...h, project_title: h.project_deleted ? null : h.project_title })),
    };
  });
}
