/**
 * Developer API keys (spec §13 "Developer API": scoped keys stored hashed, quotas, documentation, delivery logs).
 *
 * Format: ulx_<prefix 12 [a-z0-9]>_<secret 43 base64url>. The prefix is stored for lookup; only sha256(secret) is
 * stored. A key belongs to one workspace and acts for the member who created it with
 * effective role = min(creator's current role, scope role): read → viewer, write → editor. It can never reach
 * member, billing, publishing, key-management or account routes (allowlist below), and it is not a session: no
 * cookie, no CSRF header, and an Authorization header always wins over a cookie on the same request.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Sql } from "postgres";
import { AppError } from "./errors.js";
import type { Role } from "./auth.js";

export type Scope = "read" | "write";
export const SCOPE_ROLE: Record<Scope, Role> = { read: "viewer", write: "editor" };
export const KEY_RE = /^ulx_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/**
 * Route patterns a key may call (method-independent; the scope and role checks still apply). Everything else is
 * refused with 403 api_key.route_not_allowed, so a new route is closed to keys until it is added here on purpose.
 */
export const KEY_ROUTES = [
  /^\/v1\/uploads(\/|$)/,
  /^\/v1\/assets(\/|$)/,
  /^\/v1\/projects(\/|$)/,
  /^\/v1\/clips(\/|$)/,
  /^\/v1\/exports(\/|$)/,
  /^\/v1\/jobs(\/|$)/,
  /^\/v1\/recipes(\/|$)/,
  /^\/v1\/brand-kits(\/|$)/,
  /^\/v1\/usage$/,
];
export const keyRouteAllowed = (route: string) => KEY_ROUTES.some((re) => re.test(route));

declare module "fastify" {
  interface FastifyRequest {
    apiKey?: { id: string; orgId: string; scope: Scope; createdBy: string };
  }
}

export function generateKey(): { key: string; prefix: string; secretHash: string } {
  const bytes = randomBytes(12);
  const prefix = Array.from(bytes, (b) => ALPHABET[b % 36]).join("");
  const secret = randomBytes(32).toString("base64url");
  return { key: `ulx_${prefix}_${secret}`, prefix, secretHash: hashSecret(secret) };
}
export const hashSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");

const invalidKey = () => new AppError(401, "api_key.invalid", "The API key is invalid, expired or revoked.");

/** Bearer token on the request, if any (any scheme other than Bearer is ignored like an absent header). */
export function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (typeof h !== "string") return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1]! : null;
}

/**
 * App-level preHandler (after the session resolver). Authenticates a Bearer key, enforces the route allowlist and the
 * per-key quota, and sets req.user to the key's creator plus req.apiKey. Membership and role are checked by requireOrg.
 */
export function apiKeyResolver(sql: Sql) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    // Only the versioned API takes keys: /metrics has its own bearer token, /storage authenticates by signature.
    if (!req.url.startsWith("/v1/")) return;
    const token = bearer(req);
    if (token === null) return;
    req.user = undefined; // a key request never borrows a browser session
    const m = KEY_RE.exec(token);
    if (!m) throw invalidKey();
    const [row] = await sql<{ id: string; organization_id: string; scope: Scope; created_by: string; secret_hash: string; rate_limit_per_minute: number; email: string; display_name: string }[]>`
      SELECT k.id, k.organization_id, k.scope, k.created_by, k.secret_hash, k.rate_limit_per_minute, u.email, u.display_name
      FROM api_keys k JOIN users u ON u.id = k.created_by
      WHERE k.prefix = ${m[1]!} AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())`;
    const given = Buffer.from(hashSecret(m[2]!), "hex");
    // Compare even when no row matched, so a wrong prefix and a wrong secret take the same time.
    const stored = Buffer.from(row?.secret_hash ?? "0".repeat(64), "hex");
    if (!timingSafeEqual(given, stored) || !row) throw invalidKey();
    req.apiKey = { id: row.id, orgId: row.organization_id, scope: row.scope, createdBy: row.created_by };
    req.user = { id: row.created_by, email: row.email, display_name: row.display_name };

    // Quota: one shared counter per key per minute (all API processes see the same row).
    const [u] = await sql<{ requests: number; window_start: Date }[]>`
      INSERT INTO api_key_usage (organization_id, key_id, window_start, requests)
      VALUES (${row.organization_id}, ${row.id}, date_trunc('minute', now()), 1)
      ON CONFLICT (organization_id, key_id, window_start) DO UPDATE SET requests = api_key_usage.requests + 1
      RETURNING requests, window_start`;
    const reset = Math.ceil((u!.window_start.getTime() + 60_000) / 1000);
    reply.header("x-ratelimit-limit", row.rate_limit_per_minute);
    reply.header("x-ratelimit-remaining", Math.max(0, row.rate_limit_per_minute - u!.requests));
    reply.header("x-ratelimit-reset", reset);
    await sql`UPDATE api_keys SET last_used_at = now()
              WHERE organization_id = ${row.organization_id} AND id = ${row.id} AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`;
    if (u!.requests > row.rate_limit_per_minute) {
      reply.header("retry-after", Math.max(1, reset - Math.floor(Date.now() / 1000)));
      throw new AppError(429, "api_key.rate_limited", `This key is limited to ${row.rate_limit_per_minute} requests per minute.`, { limit: row.rate_limit_per_minute });
    }
    const route = req.routeOptions.url;
    if (route && !keyRouteAllowed(route)) throw new AppError(403, "api_key.route_not_allowed", "API keys cannot call this endpoint; sign in instead.");
  };
}

/** Logs every request made with an authenticated key (refused ones too). Never blocks or fails the response. */
const ERROR_CODE = Symbol("ulxErrorCode");
export function registerKeyRequestLog(app: FastifyInstance, sql: Sql) {
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.apiKey && reply.statusCode >= 400 && typeof payload === "string") {
      try {
        const code = (JSON.parse(payload) as { code?: unknown }).code;
        if (typeof code === "string") (reply as unknown as Record<symbol, string>)[ERROR_CODE] = code.slice(0, 80);
      } catch {
        /* not JSON */
      }
    }
    return payload;
  });
  app.addHook("onResponse", async (req, reply) => {
    const k = req.apiKey;
    if (!k) return;
    const code = (reply as unknown as Record<symbol, string | undefined>)[ERROR_CODE] ?? null;
    sql`INSERT INTO api_key_requests (organization_id, key_id, request_id, method, route, status, error_code, duration_ms)
        VALUES (${k.orgId}, ${k.id}, ${req.id}, ${req.method}, ${req.routeOptions.url ?? "(no route)"}, ${reply.statusCode}, ${code}, ${Math.round(reply.elapsedTime)})`.catch((e) =>
      req.log.warn({ err: e }, "api key request log failed"),
    );
  });
}
