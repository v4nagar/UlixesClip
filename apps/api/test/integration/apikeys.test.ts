/**
 * M9 Developer API against real PostgreSQL (spec §13: authorization, rate and idempotency tests).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, migrate } from "@ulixes/db";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL is required (integration tests are a failure, not a skip, without it)");
if (!/test/i.test(url)) throw new Error("refusing to reset a non-test database");

const storageDir = mkdtempSync(join(tmpdir(), "ulixes-keys-"));
const cfg = loadConfig({ DATABASE_URL: url, STORAGE_LOCAL_DIR: storageDir, APP_ORIGIN: "http://localhost:3000", NODE_ENV: "test" });
const sql = connect(url, { max: 5 });
let app: FastifyInstance;

beforeAll(async () => {
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(sql, undefined, () => {});
  app = await buildApp(cfg, sql, { logger: false });
});
afterAll(async () => {
  await app.close();
  await sql.end();
  rmSync(storageDir, { recursive: true, force: true });
});

interface Member {
  email: string;
  userId: string;
  orgId: string;
  req: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
}
let seq = 0;
async function signup(): Promise<Member> {
  const email = `keys${++seq}-${Date.now()}@example.test`;
  const r = await app.inject({ method: "POST", url: "/v1/auth/signup", headers: { "x-ulixes-csrf": "1" }, payload: { email, password: "correct horse battery" } });
  expect(r.statusCode, r.body).toBe(201);
  const cookie = String(r.headers["set-cookie"]).split(";")[0]!;
  const me = (await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } })).json();
  const m: Member = {
    email,
    userId: me.user?.id ?? me.id,
    orgId: me.workspaces[0].id,
    req: (method, path, body, headers = {}) =>
      app.inject({ method: method as never, url: path, headers: { cookie, "x-ulixes-csrf": "1", "x-ulixes-org": m.orgId, ...headers }, ...(body === undefined ? {} : { payload: body as never }) }),
  };
  const [u] = await sql`SELECT id FROM users WHERE email = ${email}`;
  m.userId = u!.id;
  return m;
}
const withKey = (key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as never, url: path, headers: { authorization: `Bearer ${key}`, ...headers }, ...(body === undefined ? {} : { payload: body as never }) });
const recipe = { language: "en", clip_min_s: 30, clip_max_s: 60, aspect: "9:16" };
const idem = () => `k-${crypto.randomUUID()}`;
async function createKey(m: Member, body: Record<string, unknown>) {
  const r = await m.req("POST", "/v1/api-keys", body);
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string; key: string; prefix: string; scope: string };
}
async function logsFor(m: Member, keyId: string, atLeast: number) {
  for (let i = 0; i < 50; i++) {
    const items = (await m.req("GET", `/v1/api-keys/${keyId}/requests`)).json().items as Array<{ route: string; status: number; error_code: string | null; method: string }>;
    if (items.length >= atLeast) return items;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("request log did not catch up");
}

describe("API keys", () => {
  it("are shown once, stored only as a hash, and listed by prefix", async () => {
    const owner = await signup();
    const k = await createKey(owner, { name: "CI", scope: "read" });
    expect(k.key).toMatch(/^ulx_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    const secret = k.key.slice(18);
    const [row] = await sql`SELECT * FROM api_keys WHERE id = ${k.id}`;
    expect(JSON.stringify(row)).not.toContain(secret);
    const list = (await owner.req("GET", "/v1/api-keys")).json();
    expect(JSON.stringify(list)).not.toContain(secret);
    expect(list.items[0]).toMatchObject({ id: k.id, scope: "read", state: "active", created_by_email: owner.email });
    expect(list.items[0].prefix).toBe(`${k.key.slice(0, 16)}_…`);
    const [audit] = await sql`SELECT action FROM audit_events WHERE resource_id = ${k.id}`;
    expect(audit!.action).toBe("api_key.create");
  });

  it("only admins manage keys, and keys cannot manage keys or reach account, member, billing or publishing routes", async () => {
    const owner = await signup();
    const editor = await signup();
    await owner.req("POST", "/v1/orgs/current/members", { email: editor.email, role: "editor" });
    editor.orgId = owner.orgId;
    expect((await editor.req("POST", "/v1/api-keys", { name: "x", scope: "read" })).statusCode).toBe(403);
    expect((await editor.req("GET", "/v1/api-keys")).statusCode).toBe(403);
    const k = await createKey(owner, { name: "all", scope: "write" });
    for (const [method, path, body] of [
      ["GET", "/v1/me"],
      ["GET", "/v1/api-keys"],
      ["POST", "/v1/api-keys", { name: "child", scope: "write" }],
      ["GET", "/v1/orgs/current/members"],
      ["POST", "/v1/orgs/current/members", { email: "x@example.test", role: "viewer" }],
      ["PATCH", "/v1/orgs/current", { name: "renamed" }],
      ["GET", "/v1/billing"],
      ["GET", "/v1/social/accounts"],
      ["POST", "/v1/orgs", { name: "new" }],
    ] as const) {
      const r = await withKey(k.key, method, path, body);
      expect([403, 404], `${method} ${path}: ${r.body}`).toContain(r.statusCode);
      if (r.statusCode === 403) expect(r.json().code).toBe("api_key.route_not_allowed");
    }
  });

  it("authenticate without cookie, CSRF header or workspace header; read scope cannot write", async () => {
    const owner = await signup();
    const read = await createKey(owner, { name: "reader", scope: "read" });
    const write = await createKey(owner, { name: "writer", scope: "write" });
    let r = await withKey(read.key, "GET", "/v1/projects");
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers["x-ratelimit-limit"]).toBe("120");
    r = await withKey(read.key, "POST", "/v1/recipes", { name: "R", params: recipe }, { "idempotency-key": idem() });
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe("api_key.insufficient_scope");
    r = await withKey(write.key, "POST", "/v1/recipes", { name: "R", params: recipe }, { "idempotency-key": idem() });
    expect(r.statusCode, r.body).toBe(201);
    // Cookie requests still need the CSRF header; the key path does not open that up.
    expect((await owner.req("POST", "/v1/recipes", { name: "R2", params: recipe }, { "idempotency-key": idem(), "x-ulixes-csrf": "" })).statusCode).toBe(403);
  });

  it("idempotency: a replay returns the stored response, a different body with the same key is 409", async () => {
    const owner = await signup();
    const write = await createKey(owner, { name: "writer", scope: "write" });
    const key = idem();
    const a = await withKey(write.key, "POST", "/v1/recipes", { name: "Once", params: recipe }, { "idempotency-key": key });
    const b = await withKey(write.key, "POST", "/v1/recipes", { name: "Once", params: recipe }, { "idempotency-key": key });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.json().id).toBe(a.json().id);
    const c = await withKey(write.key, "POST", "/v1/recipes", { name: "Different", params: recipe }, { "idempotency-key": key });
    expect(c.statusCode).toBe(409);
    const [{ n }] = (await sql`SELECT count(*)::int AS n FROM recipes WHERE organization_id = ${owner.orgId}`) as unknown as [{ n: number }];
    expect(n).toBe(1);
    // Missing Idempotency-Key is refused for keys exactly as for sessions.
    expect((await withKey(write.key, "POST", "/v1/recipes", { name: "NoKey", params: recipe })).statusCode).toBe(400);
  });

  it("are bound to their workspace: another workspace, by header or by id, is 404", async () => {
    const a = await signup();
    const b = await signup();
    const keyA = await createKey(a, { name: "a", scope: "write" });
    const recB = (await b.req("POST", "/v1/recipes", { name: "B secret", params: recipe }, { "idempotency-key": idem() })).json();
    let r = await withKey(keyA.key, "GET", "/v1/recipes", undefined, { "x-ulixes-org": b.orgId });
    expect(r.statusCode).toBe(404);
    r = await withKey(keyA.key, "GET", `/v1/recipes/${recB.id}`);
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain("B secret");
    expect((await withKey(keyA.key, "GET", "/v1/recipes", undefined, { "x-ulixes-org": a.orgId })).statusCode).toBe(200);
  });

  it("invalid, wrong-secret, revoked and expired keys are 401, and a Bearer header never falls back to the cookie", async () => {
    const owner = await signup();
    const k = await createKey(owner, { name: "k", scope: "read" });
    const wrongSecret = `${k.key.slice(0, 18)}${"A".repeat(43)}`;
    for (const bad of ["nonsense", "ulx_short_x", wrongSecret, `ulx_${"z".repeat(12)}_${"A".repeat(43)}`]) {
      const r = await withKey(bad, "GET", "/v1/projects");
      expect(r.statusCode, bad).toBe(401);
      expect(r.json().code).toBe("api_key.invalid");
    }
    // Owner's cookie + a bad key: refused, not served as the owner.
    const r = await owner.req("GET", "/v1/projects", undefined, { authorization: "Bearer nonsense" });
    expect(r.statusCode).toBe(401);

    expect((await owner.req("POST", `/v1/api-keys/${k.id}/revoke`)).json().state).toBe("revoked");
    expect((await owner.req("POST", `/v1/api-keys/${k.id}/revoke`)).statusCode).toBe(200); // harmless twice
    expect((await withKey(k.key, "GET", "/v1/projects")).statusCode).toBe(401);
    const [{ n }] = (await sql`SELECT count(*)::int AS n FROM audit_events WHERE resource_id = ${k.id} AND action = 'api_key.revoke'`) as unknown as [{ n: number }];
    expect(n).toBe(1);

    const e = await createKey(owner, { name: "short-lived", scope: "read", expires_in_days: 1 });
    expect((await withKey(e.key, "GET", "/v1/projects")).statusCode).toBe(200);
    await sql`UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id = ${e.id}`;
    expect((await withKey(e.key, "GET", "/v1/projects")).statusCode).toBe(401);
  });

  it("never exceed the creator's current role: demotion narrows the key, removal disables it", async () => {
    const owner = await signup();
    const admin = await signup();
    await owner.req("POST", "/v1/orgs/current/members", { email: admin.email, role: "admin" });
    admin.orgId = owner.orgId;
    const k = await createKey(admin, { name: "admin's", scope: "write" });
    const post = () => withKey(k.key, "POST", "/v1/recipes", { name: `R${idem()}`, params: recipe }, { "idempotency-key": idem() });
    expect((await post()).statusCode).toBe(201);
    await owner.req("PATCH", `/v1/orgs/current/members/${admin.userId}`, { role: "viewer" });
    const r = await post();
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe("auth.forbidden");
    expect((await withKey(k.key, "GET", "/v1/recipes")).statusCode).toBe(200); // still within the viewer role
    await owner.req("DELETE", `/v1/orgs/current/members/${admin.userId}`);
    expect((await withKey(k.key, "GET", "/v1/recipes")).statusCode).toBe(401);
  });

  it("rate limit: the request over the per-minute quota is 429 with Retry-After, and every request is logged without secrets", async () => {
    const owner = await signup();
    const k = await createKey(owner, { name: "limited", scope: "read", rate_limit_per_minute: 3 });
    // Pin all requests into one window so the test cannot straddle a minute boundary.
    const sec = new Date().getUTCSeconds();
    if (sec > 55) await new Promise((r) => setTimeout(r, (61 - sec) * 1000));
    const codes: number[] = [];
    let last: LightMyRequestResponse | undefined;
    for (let i = 0; i < 5; i++) {
      last = await withKey(k.key, "GET", `/v1/recipes`);
      codes.push(last.statusCode);
    }
    expect(codes).toEqual([200, 200, 200, 429, 429]);
    expect(last!.json().code).toBe("api_key.rate_limited");
    expect(Number(last!.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Number(last!.headers["retry-after"])).toBeLessThanOrEqual(60);
    expect(last!.headers["x-ratelimit-remaining"]).toBe("0");
    await withKey(k.key, "GET", "/v1/me"); // refused route, also logged (still over quota: 429)
    const logs = await logsFor(owner, k.id, 6);
    expect(logs.filter((l) => l.status === 429).map((l) => l.error_code)).toEqual(expect.arrayContaining(["api_key.rate_limited"]));
    expect(logs.every((l) => l.route.startsWith("/v1/"))).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(k.key.slice(18));
    // Another workspace cannot read this key's log.
    const other = await signup();
    expect((await other.req("GET", `/v1/api-keys/${k.id}/requests`)).statusCode).toBe(404);
  });

  it("logs record the route pattern, not the concrete URL", async () => {
    const owner = await signup();
    const k = await createKey(owner, { name: "patterns", scope: "read" });
    const rec = (await owner.req("POST", "/v1/recipes", { name: "R", params: recipe }, { "idempotency-key": idem() })).json();
    await withKey(k.key, "GET", `/v1/recipes/${rec.id}`);
    await withKey(k.key, "GET", `/v1/me`);
    const logs = await logsFor(owner, k.id, 2);
    expect(logs.map((l) => `${l.method} ${l.route} ${l.status} ${l.error_code ?? ""}`.trim())).toEqual([
      "GET /v1/me 403 api_key.route_not_allowed",
      "GET /v1/recipes/:id 200",
    ]);
  });

  it("a workspace can hold at most 20 active keys", async () => {
    const owner = await signup();
    for (let i = 0; i < 20; i++) await createKey(owner, { name: `k${i}`, scope: "read" });
    const r = await owner.req("POST", "/v1/api-keys", { name: "21st", scope: "read" });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("api_key.limit");
  });
});
