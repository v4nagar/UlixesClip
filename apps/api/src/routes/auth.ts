import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { createSession, destroySession, hashPassword, requireUser, timingDummy, verifyPassword } from "../auth.js";
import { AppError, conflict } from "../errors.js";

const email = { type: "string", minLength: 3, maxLength: 254, pattern: "^[^\\s@]+@[^\\s@]+$" } as const;
const password = { type: "string", minLength: 10, maxLength: 200 } as const;

/** Naive in-process login throttle (per email+IP). Replace with shared store when running >1 API instance. */
const attempts = new Map<string, { n: number; until: number }>();
function throttle(key: string, max: number): void {
  const now = Date.now();
  const a = attempts.get(key);
  if (a && a.until > now && a.n >= max) throw new AppError(429, "auth.throttled", "Too many attempts. Try again in a few minutes.", {}, true);
  if (!a || a.until <= now) attempts.set(key, { n: 1, until: now + 10 * 60_000 });
  else a.n++;
}

export async function authRoutes(app: FastifyInstance, { sql, cfg }: Deps) {
  app.post<{ Body: { email: string; password: string; display_name?: string; workspace_name?: string } }>(
    "/v1/auth/signup",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password"],
          properties: { email, password, display_name: { type: "string", maxLength: 80 }, workspace_name: { type: "string", minLength: 1, maxLength: 120 } },
        },
      },
    },
    async (req, reply) => {
      if (process.env.ALLOW_SIGNUP === "false") throw new AppError(403, "auth.signup_disabled", "Sign-up is disabled.");
      const mail = req.body.email.trim().toLowerCase();
      throttle(`signup:${req.ip}`, cfg.authThrottleMax);
      const hash = await hashPassword(req.body.password);
      const name = req.body.display_name?.trim() || mail.split("@")[0]!;
      const result = await sql.begin(async (tx) => {
        const [u] = await tx`
          INSERT INTO users (email, display_name, password_hash) VALUES (${mail}, ${name}, ${hash})
          ON CONFLICT (email) DO NOTHING RETURNING id`;
        if (!u) return null;
        const [org] = await tx`INSERT INTO organizations (name) VALUES (${req.body.workspace_name?.trim() || `${name}'s workspace`}) RETURNING id`;
        await tx`INSERT INTO memberships (organization_id, user_id, role) VALUES (${org!.id}, ${u.id}, 'owner')`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action) VALUES (${org!.id}, ${u.id}, 'user.signup')`;
        return { userId: u.id as string };
      });
      if (!result) throw conflict("auth.email_taken", "An account with this email already exists.");
      await createSession(sql, cfg, result.userId, reply);
      return reply.status(201).send({ ok: true });
    },
  );

  app.post<{ Body: { email: string; password: string } }>(
    "/v1/auth/login",
    { schema: { body: { type: "object", additionalProperties: false, required: ["email", "password"], properties: { email, password: { type: "string", maxLength: 200 } } } } },
    async (req, reply) => {
      const mail = req.body.email.trim().toLowerCase();
      throttle(`login:${mail}:${req.ip}`, cfg.authThrottleMax);
      const [u] = await sql<{ id: string; password_hash: string | null }[]>`SELECT id, password_hash FROM users WHERE email = ${mail}`;
      const ok = u?.password_hash ? await verifyPassword(req.body.password, u.password_hash) : (await verifyPassword(req.body.password, await timingDummy()), false);
      if (!u || !ok) throw new AppError(401, "auth.invalid_credentials", "Email or password is incorrect.");
      attempts.delete(`login:${mail}:${req.ip}`);
      await createSession(sql, cfg, u.id, reply);
      return { ok: true };
    },
  );

  app.post("/v1/auth/logout", async (req, reply) => {
    await destroySession(sql, req, reply);
    return { ok: true };
  });

  app.get("/v1/me", { preHandler: requireUser }, async (req) => {
    const orgs = await sql`
      SELECT o.id, o.name, m.role FROM memberships m JOIN organizations o ON o.id = m.organization_id
      WHERE m.user_id = ${req.user!.id} ORDER BY o.created_at`;
    return {
      user: req.user,
      workspaces: orgs,
      limits: {
        max_source_bytes: cfg.limits.maxSourceBytes,
        max_source_duration_us: cfg.limits.maxSourceDurationUs,
        upload_part_bytes: cfg.limits.partSizeBytes,
        accepted_mime_types: ACCEPTED_MIME,
      },
    };
  });
}

export const ACCEPTED_MIME = ["video/mp4", "video/quicktime", "video/webm", "video/x-matroska", "video/x-m4v"];
