import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Sql } from "postgres";
import type { Config } from "./config.js";
import { AppError, forbidden, unauthenticated } from "./errors.js";
import { bearer, SCOPE_ROLE } from "./apikeys.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number, opts: object) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
export const SESSION_COOKIE = "uc_session";
export const CSRF_HEADER = "x-ulixes-csrf";
export const ORG_HEADER = "x-ulixes-org";

export type Role = "owner" | "admin" | "editor" | "viewer";
const RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2, owner: 3 };

declare module "fastify" {
  interface FastifyRequest {
    user?: { id: string; email: string; display_name: string };
    membership?: { orgId: string; role: Role; canPublish: boolean };
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const got = await scrypt(password, Buffer.from(salt, "base64url"), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Dummy hash so unknown-email logins take the same time as wrong-password logins. */
let dummyHash: Promise<string> | undefined;
export const timingDummy = () => (dummyHash ??= hashPassword("timing-dummy-password"));

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export async function createSession(sql: Sql, cfg: Config, userId: string, reply: FastifyReply): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + cfg.sessionTtlHours * 3600_000);
  await sql`INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (${userId}, ${sha256(token)}, ${expires})`;
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: cfg.env === "production",
    path: "/",
    expires,
  });
}

export async function destroySession(sql: Sql, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = req.cookies[SESSION_COOKIE];
  if (token) await sql`UPDATE sessions SET revoked_at = now() WHERE token_hash = ${sha256(token)} AND revoked_at IS NULL`;
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

/** Resolves the session cookie to a user. Runs on every request; does not reject. */
export function sessionResolver(sql: Sql) {
  return async (req: FastifyRequest) => {
    const token = req.cookies[SESSION_COOKIE];
    if (!token || (req.url.startsWith("/v1/") && bearer(req) !== null)) return; // a Bearer key always wins over a cookie
    const [row] = await sql<{ id: string; email: string; display_name: string }[]>`
      SELECT u.id, u.email, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ${sha256(token)} AND s.revoked_at IS NULL AND s.expires_at > now()`;
    if (row) req.user = row;
  };
}

/**
 * CSRF defence for cookie-authenticated mutations: require a custom header (cannot be sent
 * cross-site without a CORS preflight, which we never grant) and, when present, a matching Origin.
 */
export function csrfGuard(cfg: Config) {
  return async (req: FastifyRequest) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
    if (req.url.startsWith("/storage/")) return; // signed-URL routes authenticate by signature, not cookie
    if (req.url.split("?")[0] === "/v1/webhooks/stripe") return; // only the provider callback authenticates by signature
    // Bearer API keys carry no ambient authority (a browser never attaches them cross-site), and a Bearer request
    // ignores cookies entirely, so it cannot be used to ride a session.
    if (bearer(req) !== null) return;
    if (req.headers[CSRF_HEADER] !== "1") throw new AppError(403, "auth.csrf", "Missing CSRF header.");
    const origin = req.headers.origin;
    if (origin && origin !== cfg.appOrigin) throw new AppError(403, "auth.csrf", "Cross-origin request rejected.");
  };
}

/** What a guard demands, read by the route inventory (OpenAPI generation, isolation sweep). */
export interface RouteAccess {
  org: boolean;
  minRole?: Role;
}

export async function requireUser(req: FastifyRequest): Promise<void> {
  if (req.apiKey) throw new AppError(403, "api_key.route_not_allowed", "API keys cannot call this endpoint; sign in instead.");
  if (!req.user) throw unauthenticated();
}

/**
 * Resolves the active workspace from the x-ulixes-org header and verifies membership
 * from the authenticated identity. A workspace id the caller is not a member of is
 * treated exactly like a nonexistent one.
 */
export function requireOrg(sql: Sql, minRole: Role = "viewer") {
  const guard = async (req: FastifyRequest): Promise<void> => {
    if (!req.user) throw unauthenticated();
    const key = req.apiKey;
    // A key is bound to its workspace; the header is optional for keys but must match when sent.
    const orgId = key ? (req.headers[ORG_HEADER] ?? key.orgId) : req.headers[ORG_HEADER];
    if (typeof orgId !== "string" || !/^[0-9a-f-]{36}$/i.test(orgId)) {
      throw new AppError(400, "org.missing", `Select a workspace (${ORG_HEADER} header).`);
    }
    if (key && orgId !== key.orgId) throw new AppError(404, "org.not_found", "Workspace not found.");
    const [m] = await sql<{ role: Role; can_publish: boolean }[]>`SELECT role, can_publish FROM memberships WHERE organization_id = ${orgId} AND user_id = ${req.user.id}`;
    if (!m) {
      // The member who created this key left the workspace: the key stops working with them.
      if (key) throw new AppError(401, "api_key.invalid", "The API key is invalid, expired or revoked.");
      throw new AppError(404, "org.not_found", "Workspace not found.");
    }
    if (key) {
      const role = RANK[m.role] < RANK[SCOPE_ROLE[key.scope]] ? m.role : SCOPE_ROLE[key.scope];
      if (RANK[role] < RANK[minRole])
        throw RANK[SCOPE_ROLE[key.scope]] < RANK[minRole]
          ? new AppError(403, "api_key.insufficient_scope", `This key's scope (${key.scope}) does not allow this action.`)
          : forbidden("The member who created this key no longer has a role that allows this action.");
      req.membership = { orgId, role, canPublish: false };
      return;
    }
    if (RANK[m.role] < RANK[minRole]) throw forbidden();
    // Publishing: owners/admins always; editors only when separately granted (spec §11).
    req.membership = { orgId, role: m.role, canPublish: RANK[m.role] >= RANK.admin || (m.role === "editor" && m.can_publish) };
  };
  return Object.assign(guard, { access: { org: true, minRole } as RouteAccess });
}

export const hasRole = (role: Role, min: Role) => RANK[role] >= RANK[min];
(requireUser as unknown as { access: RouteAccess }).access = { org: false };
