import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, migrate } from "@ulixes/db";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { runWebhookOnce } from "../../src/integrations/webhooks.js";
import { DestinationError, verifyWebhook } from "../../src/integrations/webhook-http.js";

const url = process.env.TEST_DATABASE_URL;
if (!url || !/test/i.test(url)) throw new Error("A TEST_DATABASE_URL containing test is required");
const storageDir = mkdtempSync(join(tmpdir(), "ulixes-webhooks-"));
const cfg = loadConfig({ DATABASE_URL: url, STORAGE_LOCAL_DIR: storageDir, APP_ORIGIN: "http://localhost:3000", NODE_ENV: "test", TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
const sql = connect(url, { max: 5 });
let app: FastifyInstance;
beforeAll(async () => {
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(sql, undefined, () => {});
  app = await buildApp(cfg, sql, { logger: false });
});
beforeEach(async () => { await sql`DELETE FROM webhook_deliveries`; await sql`UPDATE webhook_endpoints SET disabled_at = now()`; });
afterAll(async () => { await app?.close(); await sql.end(); rmSync(storageDir, { recursive: true, force: true }); });

async function signup() {
  const email = `${randomUUID()}@example.test`;
  const r = await app.inject({ method: "POST", url: "/v1/auth/signup", headers: { "x-ulixes-csrf": "1" }, payload: { email, password: "correct horse battery" } });
  expect(r.statusCode, r.body).toBe(201);
  const cookie = String(r.headers["set-cookie"]).split(";")[0]!;
  const me = (await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } })).json();
  const member = { email, org: me.workspaces[0].id as string, req: (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: method as never, url: path, headers: { cookie, "x-ulixes-csrf": "1", "x-ulixes-org": member.org, ...headers }, ...(payload === undefined ? {} : { payload: payload as never }) }) };
  return member;
}
async function endpoint(m: Awaited<ReturnType<typeof signup>>) {
  const r = await m.req("POST", "/v1/webhooks", { url: "https://example.com/receiver", events: ["project.ready", "export.ready"] });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string; secret: string };
}
async function project(org: string) {
  const [asset] = await sql`INSERT INTO assets (organization_id, object_key, original_filename, mime_type, size_bytes, state)
    VALUES (${org}, ${randomUUID()}, 'test.mp4', 'video/mp4', 1, 'UPLOADING') RETURNING id`;
  const [p] = await sql`INSERT INTO projects (organization_id, asset_id, state, source_start_us, source_end_us, recipe_snapshot)
    VALUES (${org}, ${asset!.id}, 'QUEUED', 0, 1000000, '{}') RETURNING id`;
  return p!.id as string;
}
async function ready(org: string) {
  const id = await project(org);
  await sql`UPDATE projects SET state = 'READY' WHERE organization_id = ${org} AND id = ${id}`;
  return id;
}
async function due() { await sql`UPDATE webhook_deliveries SET available_at = now() - interval '1 minute'`; }
async function delivery() { return (await sql`SELECT * FROM webhook_deliveries`)[0]!; }

describe("outbound webhooks", () => {
  it("requires configuration, admin role and CSRF; secrets are shown once and encrypted", async () => {
    const m = await signup();
    const e = await endpoint(m);
    expect((await m.req("GET", "/v1/webhooks")).body).not.toContain(e.secret);
    expect(JSON.stringify(await sql`SELECT * FROM webhook_endpoints`)).not.toContain(e.secret);
    expect((await m.req("POST", `/v1/webhooks/${e.id}/disable`, {}, { "x-ulixes-csrf": "" })).statusCode).toBe(403);
    const other = await signup();
    expect((await other.req("GET", `/v1/webhooks/${e.id}/deliveries`)).statusCode).toBe(404);
    expect((await other.req("POST", `/v1/webhooks/${e.id}/disable`)).statusCode).toBe(404);
    await m.req("POST", "/v1/orgs/current/members", { email: other.email, role: "editor" });
    other.org = m.org;
    expect((await other.req("POST", "/v1/webhooks", { url: "https://example.com", events: ["project.ready"] })).statusCode).toBe(403);
    const old = cfg.tokenKey; cfg.tokenKey = null;
    try { expect((await m.req("POST", "/v1/webhooks", { url: "https://example.com", events: ["project.ready"] })).statusCode).toBe(503); }
    finally { cfg.tokenKey = old; }
    for (const bad of ["https://127.0.0.1", "http://example.com", "https://169.254.169.254/latest"]) {
      expect((await m.req("POST", "/v1/webhooks", { url: bad, events: ["project.ready"] })).statusCode).toBe(422);
    }
  });
  it("captures state changes atomically, filters tenants/subscriptions, and does not duplicate unchanged states", async () => {
    const m = await signup(); await endpoint(m);
    const id = await project(m.org);
    await expect(sql.begin(async (tx) => { await tx`UPDATE projects SET state = 'READY' WHERE id = ${id}`; throw new Error("rollback"); })).rejects.toThrow("rollback");
    expect(await sql`SELECT * FROM webhook_deliveries`).toHaveLength(0);
    await sql`UPDATE projects SET state = 'READY' WHERE id = ${id}`;
    await sql`UPDATE projects SET state = 'READY' WHERE id = ${id}`;
    await sql`UPDATE projects SET state = 'FAILED' WHERE id = ${id}`;
    await ready((await signup()).org);
    const rows = await sql`SELECT * FROM webhook_deliveries`;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.body)).toMatchObject({ type: "project.ready", organization_id: m.org, data: { id, state: "READY" } });
    expect(Object.keys(JSON.parse(rows[0]!.body).data)).toEqual(["id", "state"]);
    const [clip] = await sql`INSERT INTO clips (organization_id, project_id, title, rank, score_method, explanation, source_start_us, source_end_us)
      VALUES (${m.org}, ${id}, 'C', 0, 'baseline-v1', 'test', 0, 1000000) RETURNING id`;
    await sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type)
      VALUES (${m.org}, ${clip!.id}, 1, '{}', 'hash', 'initial')`;
    await sql`INSERT INTO exports (organization_id, clip_id, revision, preset, state, object_key, sha256)
      VALUES (${m.org}, ${clip!.id}, 1, '{}', 'READY', 'private-object-key', 'test-hash')`;
    const [exp] = await sql`SELECT body FROM webhook_deliveries WHERE event_type = 'export.ready'`;
    expect(JSON.parse(exp!.body).type).toBe("export.ready");
    expect(exp!.body).not.toContain("private-object-key");
  });
  it("retries transient failures with stable IDs/body and a valid signature, then succeeds", async () => {
    const m = await signup(); const e = await endpoint(m); await ready(m.org);
    const send = vi.fn().mockResolvedValueOnce(503).mockResolvedValueOnce(204);
    await runWebhookOnce(sql, cfg, send);
    expect(await delivery()).toMatchObject({ state: "RETRY_WAIT", attempts: 1, status_code: 503 });
    expect(await runWebhookOnce(sql, cfg, send)).toBe(false);
    await due(); await runWebhookOnce(sql, cfg, send);
    expect(await delivery()).toMatchObject({ state: "DELIVERED", attempts: 2 });
    const [a, b] = send.mock.calls;
    expect(a![1]).toBe(b![1]);
    expect(a![2]["x-ulixes-event-id"]).toBe(b![2]["x-ulixes-event-id"]);
    expect(verifyWebhook(e.secret, a![1], a![2]["x-ulixes-signature"])).toBe(true);
  });
  it("bounds retries, permits admin replay, and rejects redirects/permanent errors without retrying", async () => {
    const m = await signup(); await endpoint(m); await ready(m.org);
    const send = vi.fn().mockResolvedValue(429);
    for (let i = 0; i < 8; i++) { await due(); await runWebhookOnce(sql, cfg, send); }
    const d = await delivery();
    expect(d).toMatchObject({ state: "FAILED", attempts: 8 });
    expect(await runWebhookOnce(sql, cfg, send)).toBe(false);
    const other = await signup();
    expect((await other.req("POST", `/v1/webhook-deliveries/${d.id}/retry`)).statusCode).toBe(404);
    expect((await m.req("POST", `/v1/webhook-deliveries/${d.id}/retry`)).statusCode).toBe(200);
    await runWebhookOnce(sql, cfg, async () => 302);
    expect(await delivery()).toMatchObject({ state: "FAILED", attempts: 1, event_id: d.event_id, body: d.body });
    await m.req("POST", `/v1/webhook-deliveries/${d.id}/retry`);
    await runWebhookOnce(sql, cfg, async () => { throw new DestinationError("private"); });
    expect(await delivery()).toMatchObject({ state: "FAILED", error_code: "destination.blocked" });
  });
  it("claims once across workers, recovers an expired lease, and fences stale results after disable", async () => {
    const m = await signup(); const e = await endpoint(m); await ready(m.org);
    const send = vi.fn().mockResolvedValue(204);
    const results = await Promise.all([runWebhookOnce(sql, cfg, send), runWebhookOnce(sql, cfg, send)]);
    expect(results.sort()).toEqual([false, true]); expect(send).toHaveBeenCalledTimes(1);
    await sql`UPDATE webhook_deliveries SET state = 'RUNNING', lease_until = now() - interval '1 minute', lease_id = ${randomUUID()}`;
    await runWebhookOnce(sql, cfg, async () => {
      expect((await m.req("POST", `/v1/webhooks/${e.id}/disable`)).statusCode).toBe(200);
      return 204;
    });
    expect(await delivery()).toMatchObject({ state: "CANCELED" });
    await ready(m.org);
    expect(await sql`SELECT * FROM webhook_deliveries`).toHaveLength(1);
  });
  it("settles a worker lost on its final attempt without sending again", async () => {
    const m = await signup(); await endpoint(m); await ready(m.org);
    await sql`UPDATE webhook_deliveries SET state = 'RUNNING', attempts = 8, lease_until = now() - interval '1 minute'`;
    const send = vi.fn();
    expect(await runWebhookOnce(sql, cfg, send)).toBe(false);
    expect(await delivery()).toMatchObject({ state: "FAILED", error_code: "worker.lost" });
    expect(send).not.toHaveBeenCalled();
  });
});
