import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import type { Sql } from "postgres";
import { csrfGuard, sessionResolver } from "./auth.js";
import type { Config } from "./config.js";
import { registerErrorHandler } from "./errors.js";
import { authRoutes } from "./routes/auth.js";
import { orgRoutes } from "./routes/orgs.js";
import { clipRoutes } from "./routes/clips.js";
import { presetRoutes } from "./routes/presets.js";
import { billingRoutes } from "./routes/billing.js";
import { publishingRoutes } from "./routes/publishing.js";
import { projectRoutes } from "./routes/projects.js";
import { storageRoutes } from "./routes/storage.js";
import { uploadRoutes } from "./routes/uploads.js";
import { LocalStorage } from "./storage.js";

export interface Deps {
  cfg: Config;
  sql: Sql;
  storage: LocalStorage;
}

export async function buildApp(cfg: Config, sql: Sql, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  await mkdir(cfg.storageDir, { recursive: true });
  const storage = new LocalStorage(cfg.storageDir, cfg.authSecret, cfg.publicApiBase);
  const deps: Deps = { cfg, sql, storage };

  const app = Fastify({
    logger: opts.logger === false ? false : { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.cookie", "req.query.sig"] },
    genReqId: (req) => (typeof req.headers["x-request-id"] === "string" && req.headers["x-request-id"].length <= 64 ? req.headers["x-request-id"] : randomUUID()),
    bodyLimit: 1024 * 1024,
    trustProxy: "127.0.0.1",
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, allErrors: false } },
  });
  registerErrorHandler(app);
  // Route inventory, used by the tenant-isolation sweep test to prove every route was checked.
  const routes: Array<{ method: string; url: string }> = [];
  app.addHook("onRoute", (r) => {
    for (const m of [r.method].flat()) if (m !== "HEAD") routes.push({ method: m, url: r.url });
  });
  app.decorate("routeInventory", routes);
  await app.register(cookie);
  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });
  // CSRF runs before body parsing/validation so forged requests learn nothing about payload rules.
  app.addHook("onRequest", csrfGuard(cfg));
  app.addHook("preHandler", sessionResolver(sql));

  app.get("/health", async () => ({ status: "alive" }));
  app.get("/ready", async (_req, reply) => {
    const checks: Record<string, string> = {};
    try {
      await sql`SELECT 1`;
      checks.database = "ok";
    } catch {
      checks.database = "unavailable";
    }
    try {
      await access(cfg.storageDir, constants.W_OK);
      checks.storage = "ok";
    } catch {
      checks.storage = "unavailable";
    }
    const ok = Object.values(checks).every((v) => v === "ok");
    // Operational queue metrics (no tenant data): backlog, age of the oldest waiting job, recent failures, last worker heartbeat.
    let queue: Record<string, unknown> | null = null;
    if (checks.database === "ok") {
      const [q] = await sql`
        SELECT count(*) FILTER (WHERE state IN ('QUEUED','RETRY_WAIT'))::int AS waiting,
               count(*) FILTER (WHERE state = 'RUNNING')::int AS running,
               coalesce(extract(epoch FROM now() - min(created_at) FILTER (WHERE state IN ('QUEUED','RETRY_WAIT'))), 0)::int AS oldest_waiting_seconds,
               count(*) FILTER (WHERE state = 'FAILED' AND finished_at > now() - interval '1 hour')::int AS failed_last_hour,
               max(heartbeat_at) AS last_heartbeat_at
        FROM jobs`;
      queue = q ?? null;
    }
    return reply.status(ok ? 200 : 503).send({ status: ok ? "ready" : "degraded", checks, queue });
  });

  for (const r of [authRoutes, orgRoutes, uploadRoutes, projectRoutes, clipRoutes, presetRoutes, billingRoutes, publishingRoutes, storageRoutes]) {
    await app.register(async (scope) => r(scope, deps));
  }
  return app;
}
