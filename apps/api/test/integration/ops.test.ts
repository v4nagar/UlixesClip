/**
 * M8 operations against real PostgreSQL: /metrics access rules and alarms that fire on real database states.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, migrate } from "@ulixes/db";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { DEFAULT_THRESHOLDS, evaluate, snapshot } from "../../src/ops/alarms.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL is required (integration tests are a failure, not a skip, without it)");
if (!/test/i.test(url)) throw new Error("refusing to reset a non-test database");

const dir = mkdtempSync(join(tmpdir(), "ulixes-ops-"));
const backups = join(dir, "backups");
const sql = connect(url, { max: 4 });
const base = { DATABASE_URL: url, STORAGE_LOCAL_DIR: join(dir, "objects"), BACKUP_DIR: backups };
const apps: FastifyInstance[] = [];
async function appWith(env: Record<string, string>) {
  const cfg = loadConfig({ ...base, ...env });
  const a = await buildApp(cfg, sql, { logger: false });
  apps.push(a);
  return { app: a, cfg };
}

beforeAll(async () => {
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(sql, undefined, () => {});
});
afterAll(async () => {
  for (const a of apps) await a.close();
  await sql.end();
  rmSync(dir, { recursive: true, force: true });
});

const prodEnv = { NODE_ENV: "production", AUTH_SECRET: "s".repeat(40), APP_ORIGIN: "https://clips.example.com" };

describe("GET /metrics", () => {
  it("is open locally, disabled in production without a token, and needs the exact bearer token when one is set", async () => {
    const dev = await appWith({ NODE_ENV: "development" });
    const r = await dev.app.inject({ method: "GET", url: "/metrics" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^text\/plain/);
    expect(r.body).toContain("ulixes_database_up 1");

    const prodNoToken = await appWith(prodEnv);
    expect((await prodNoToken.app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(404);

    const prod = await appWith({ ...prodEnv, METRICS_TOKEN: "t".repeat(32) });
    expect((await prod.app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(401);
    expect((await prod.app.inject({ method: "GET", url: "/metrics", headers: { authorization: `Bearer ${"t".repeat(31)}x` } })).statusCode).toBe(401);
    expect((await prod.app.inject({ method: "GET", url: "/metrics", headers: { authorization: `Bearer ${"t".repeat(32)}` } })).statusCode).toBe(200);
  });
});

describe("alarms on real states", () => {
  it("fire for a stalled queue with no worker, a stuck billing webhook and an unverified backup, then clear", async () => {
    const { cfg } = await appWith({ NODE_ENV: "development" });
    const run = async () => {
      const s = await snapshot(sql, cfg, { backupDir: backups, t: DEFAULT_THRESHOLDS });
      // Storage alarms depend on the machine's disk (covered by unit tests), not on database state.
      return { s, ids: evaluate(s, DEFAULT_THRESHOLDS, cfg).filter((a) => a.firing && !a.id.startsWith("storage_")).map((a) => a.id) };
    };
    let { ids } = await run();
    expect(ids).toEqual(["backup_stale"]); // fresh database: only "no verified backup yet"

    const [o] = await sql`INSERT INTO organizations (name) VALUES ('ops') RETURNING id`;
    await sql`INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash, run_after)
              VALUES (${o!.id}, ${randomUUID()}, 'asset.probe', ${randomUUID()}, 'QUEUED', '{}', 'h', now() - interval '20 minutes')`;
    await sql`INSERT INTO webhook_receipts (provider, event_id, event_type, payload_hash, payload, status, attempts, received_at)
              VALUES ('stripe', 'evt_ops', 'invoice.paid', 'h', '{}', 'failed', 3, now() - interval '1 hour')`;
    const r = await run();
    expect(r.s.jobs_waiting).toBe(1);
    expect(r.ids).toEqual(expect.arrayContaining(["worker_down", "queue_backlog", "billing_webhooks_stuck", "backup_stale"]));
    expect(r.ids).not.toContain("queue_backlog_critical");

    // The worker heartbeats, the job runs, the receipt is processed, a verified backup exists: everything clears.
    await sql`UPDATE jobs SET state = 'RUNNING', heartbeat_at = now(), locked_by = 'w' WHERE organization_id = ${o!.id}`;
    await sql`UPDATE webhook_receipts SET status = 'processed' WHERE event_id = 'evt_ops'`;
    mkdirSync(join(backups, "b1"), { recursive: true });
    writeFileSync(join(backups, "b1", "verified.json"), JSON.stringify({ ok: true, backup_created_at: new Date().toISOString() }));
    ({ ids } = await run());
    expect(ids).toEqual([]);
  });
});
