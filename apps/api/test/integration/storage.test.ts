/**
 * Storage cap (STORAGE_QUOTA_GB, D-042) against real PostgreSQL: uploads that would go past the cap are refused before
 * any byte is stored, counting the sweeper's last measurement plus every upload started since.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, migrate } from "@ulixes/db";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { storageInUse } from "../../src/quota.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL is required (integration tests are a failure, not a skip, without it)");
if (!/test/i.test(url)) throw new Error("refusing to reset a non-test database");

const MB = 1024 * 1024;
const storageDir = mkdtempSync(join(tmpdir(), "ulixes-quota-"));
// 0.0001 GB ≈ 107 KB: small enough to fill with a few fake upload sessions.
const cfg = loadConfig({ DATABASE_URL: url, STORAGE_LOCAL_DIR: storageDir, APP_ORIGIN: "http://localhost:3000", NODE_ENV: "test", STORAGE_QUOTA_GB: "0.0001" });
const quota = cfg.storageQuotaBytes!;
const sql = connect(url, { max: 5 });
let app: FastifyInstance;
let cookie = "";
let org = "";

beforeAll(async () => {
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(sql, undefined, () => {});
  app = await buildApp(cfg, sql, { logger: false });
  const r = await app.inject({ method: "POST", url: "/v1/auth/signup", headers: { "x-ulixes-csrf": "1" }, payload: { email: `quota-${Date.now()}@example.test`, password: "correct horse battery" } });
  cookie = String(r.headers["set-cookie"]).split(";")[0]!;
  org = (await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } })).json().workspaces[0].id;
});
afterAll(async () => {
  await app.close();
  await sql.end();
  rmSync(storageDir, { recursive: true, force: true });
});

const startUpload = (size: number) =>
  app.inject({
    method: "POST",
    url: "/v1/uploads",
    headers: { cookie, "x-ulixes-csrf": "1", "x-ulixes-org": org, "idempotency-key": `q-${crypto.randomUUID()}` },
    payload: { filename: "talk.mp4", mime_type: "video/mp4", size_bytes: size },
  });

describe("storage cap", () => {
  it("counts the last measurement plus uploads started since, and refuses what would exceed the cap", async () => {
    expect(quota).toBe(Math.floor(0.0001 * 1024 ** 3));
    expect(await storageInUse(sql)).toBe(0);

    const first = await startUpload(40_000);
    expect(first.statusCode, first.body).toBe(201);
    expect(await storageInUse(sql)).toBe(40_000);

    // A measurement taken now replaces the uploads that were started before it.
    await sql`INSERT INTO storage_usage (id, driver, used_bytes, object_count, measured_at) VALUES (1, 'local', 60000, 3, now())`;
    expect(await storageInUse(sql)).toBe(60_000);

    const second = await startUpload(40_000);
    expect(second.statusCode, second.body).toBe(201);
    expect(await storageInUse(sql)).toBe(100_000);

    const refused = await startUpload(quota - 100_000 + 1);
    expect(refused.statusCode).toBe(507);
    expect(refused.json()).toMatchObject({ code: "storage.quota_exceeded", retryable: false, details: { quota_bytes: quota, used_bytes: 100_000 } });
    // Nothing was created for the refused upload.
    expect(Number((await sql`SELECT count(*) FROM upload_sessions`)[0]!.count)).toBe(2);

    const fits = await startUpload(quota - 100_000);
    expect(fits.statusCode, fits.body).toBe(201);
  });

  it("aborted and expired uploads do not count", async () => {
    await sql`UPDATE upload_sessions SET status = 'ABORTED'`;
    await sql`UPDATE storage_usage SET used_bytes = 0, measured_at = now() - interval '1 hour'`;
    expect(await storageInUse(sql)).toBe(0);
    const r = await startUpload(Math.min(quota, 5 * MB));
    expect(r.statusCode, r.body).toBe(201);
  });

  it("alarms report usage against the cap", async () => {
    const { snapshot, DEFAULT_THRESHOLDS, evaluate } = await import("../../src/ops/alarms.js");
    await sql`UPDATE upload_sessions SET status = 'ABORTED'`;
    await sql`UPDATE storage_usage SET used_bytes = ${Math.floor(quota * 0.97)}, measured_at = now()`;
    const s = await snapshot(sql, cfg, { backupDir: join(storageDir, "none"), t: DEFAULT_THRESHOLDS });
    expect(s.storage_used_bytes).toBe(Math.floor(quota * 0.97));
    expect(s.storage_quota_bytes).toBe(quota);
    expect(s.storage_free_fraction).toBeLessThan(0.05);
    expect(evaluate(s, DEFAULT_THRESHOLDS, cfg).find((a) => a.id === "storage_low_critical")?.firing).toBe(true);
  });
});
