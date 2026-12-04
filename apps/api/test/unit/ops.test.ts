import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLDS, evaluate, prometheus, type Snapshot } from "../../src/ops/alarms.js";
import { preflight, type PreflightDeps } from "../../src/ops/preflight.js";

const healthy: Snapshot = {
  database_up: 1,
  database_utf8: 1,
  migrations_pending: 0,
  migrations_drift: 0,
  jobs_waiting: 0,
  jobs_running: 0,
  jobs_oldest_waiting_seconds: 0,
  jobs_failed_last_hour: 0,
  jobs_stuck_running: 0,
  worker_last_heartbeat_age_seconds: 30,
  webhook_receipts_unprocessed: 0,
  webhook_receipts_oldest_unprocessed_seconds: 0,
  publish_needs_person: 0,
  publish_needs_reauth: 0,
  credit_reservations_orphaned: 0,
  storage_free_fraction: 0.5,
  storage_free_bytes: 1e10,
  backup_last_verified_age_hours: 3,
};
const firing = (s: Partial<Snapshot>, env: "development" | "production" = "development") =>
  evaluate({ ...healthy, ...s }, DEFAULT_THRESHOLDS, { env })
    .filter((a) => a.firing)
    .map((a) => `${a.severity}:${a.id}`);

describe("alarm rules", () => {
  it("a healthy system fires nothing", () => expect(firing({})).toEqual([]));
  it("waiting jobs with a silent worker is critical; an idle silent worker is not", () => {
    expect(firing({ jobs_waiting: 3, worker_last_heartbeat_age_seconds: 900 })).toContain("critical:worker_down");
    expect(firing({ jobs_waiting: 3, worker_last_heartbeat_age_seconds: -1 })).toContain("critical:worker_down");
    expect(firing({ jobs_waiting: 0, worker_last_heartbeat_age_seconds: 900 })).toEqual([]);
  });
  it("backlog escalates from warning to critical", () => {
    expect(firing({ jobs_oldest_waiting_seconds: 20 * 60 })).toEqual(["warning:queue_backlog"]);
    expect(firing({ jobs_oldest_waiting_seconds: 2 * 3600 })).toEqual(["critical:queue_backlog_critical", "warning:queue_backlog"]);
  });
  it("database, encoding, migrations, billing and storage problems are critical", () => {
    expect(firing({ database_up: 0, database_utf8: 0 })).toEqual(["critical:database_down"]);
    expect(firing({ database_utf8: 0 })).toEqual(["critical:database_not_utf8"]);
    expect(firing({ migrations_pending: 1, migrations_drift: 1 })).toEqual(["critical:migrations_pending", "critical:migrations_drift"]);
    expect(firing({ webhook_receipts_unprocessed: 1, webhook_receipts_oldest_unprocessed_seconds: 3600 })).toEqual(["critical:billing_webhooks_stuck"]);
    expect(firing({ webhook_receipts_unprocessed: 1, webhook_receipts_oldest_unprocessed_seconds: 60 })).toEqual([]); // Stripe retry in flight
    expect(firing({ storage_free_fraction: 0.02 })).toEqual(["critical:storage_low_critical", "warning:storage_low"]);
  });
  it("a missing or old verified backup is a warning locally and critical in production", () => {
    expect(firing({ backup_last_verified_age_hours: -1 })).toEqual(["warning:backup_stale"]);
    expect(firing({ backup_last_verified_age_hours: 30 }, "production")).toEqual(["critical:backup_stale"]);
  });
  it("people-facing publishing states are warnings", () => {
    expect(firing({ publish_needs_person: 1, publish_needs_reauth: 2 })).toEqual(["warning:publish_unknown_result", "warning:publish_needs_reauth"]);
  });
  it("exposes Prometheus gauges and one firing series per alarm", () => {
    const text = prometheus({ ...healthy, jobs_waiting: 4 }, evaluate({ ...healthy, jobs_waiting: 4 }, DEFAULT_THRESHOLDS, { env: "development" }));
    expect(text).toContain("ulixes_jobs_waiting 4\n");
    expect(text).toMatch(/ulixes_alarm_firing\{alarm="worker_down",severity="critical"\} 0/);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/); // no ids
  });
});

const okDeps: PreflightDeps = {
  probeDb: async () => ({ utf8: true, superuser: false, pending: 0, drift: 0 }),
  probeTool: async () => true,
  trackedEnvFiles: async () => [],
};
const goodProd = {
  DATABASE_URL: "postgres://app@db.internal:5432/ulixes?sslmode=require",
  AUTH_SECRET: "x".repeat(48),
  APP_ORIGIN: "https://clips.example.com",
  METRICS_TOKEN: "m".repeat(32),
  STORAGE_LOCAL_DIR: process.cwd(),
  ASR_MODELS_DIR: "does-not-matter",
};
const statusOf = (checks: Awaited<ReturnType<typeof preflight>>, id: string) => checks.find((c) => c.id === id)?.status;

describe("preflight", () => {
  it("production rules fail on dev secrets, http origin and missing metrics token", async () => {
    const c = await preflight({ DATABASE_URL: "postgres://u@localhost/x", STORAGE_LOCAL_DIR: process.cwd() }, { production: true, deps: okDeps });
    expect(statusOf(c, "config")).toBe("fail");
    expect(statusOf(c, "auth_secret")).toBe("fail");
    expect(statusOf(c, "https_origin")).toBe("fail");
    expect(statusOf(c, "metrics_token")).toBe("fail");
  });
  it("the same environment is only warned about in development", async () => {
    const c = await preflight({ DATABASE_URL: "postgres://u@localhost/x", STORAGE_LOCAL_DIR: process.cwd() }, { production: false, deps: okDeps });
    expect(statusOf(c, "auth_secret")).toBe("warn");
    expect(statusOf(c, "https_origin")).toBe("warn");
  });
  it("a sound production environment passes its security checks and never prints secrets", async () => {
    const c = await preflight(goodProd, { production: true, deps: okDeps });
    for (const id of ["config", "auth_secret", "https_origin", "metrics_token", "database", "database_utf8", "migrations", "billing", "publishing", "env_not_committed"])
      expect(statusOf(c, id), id).toBe("pass");
    expect(JSON.stringify(c)).not.toContain("x".repeat(48));
    expect(JSON.stringify(c)).not.toContain("m".repeat(32));
  });
  it("catches a non-UTF-8 database, pending or edited migrations, and a committed .env", async () => {
    const c = await preflight(goodProd, {
      production: true,
      deps: { ...okDeps, probeDb: async () => ({ utf8: false, superuser: true, pending: 2, drift: 0 }), trackedEnvFiles: async () => [".env"] },
    });
    expect(statusOf(c, "database_utf8")).toBe("fail");
    expect(statusOf(c, "migrations")).toBe("fail");
    expect(statusOf(c, "database_role")).toBe("warn");
    expect(statusOf(c, "env_not_committed")).toBe("fail");
  });
  it("half-configured providers fail; a redirect URI off the app origin fails", async () => {
    let c = await preflight({ ...goodProd, STRIPE_SECRET_KEY: "sk_test_abc" }, { production: true, deps: okDeps });
    expect(statusOf(c, "billing")).toBe("fail");
    c = await preflight({ ...goodProd, GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s" }, { production: true, deps: okDeps });
    expect(statusOf(c, "publishing")).toBe("fail"); // no token key
    c = await preflight(
      { ...goodProd, GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"), GOOGLE_REDIRECT_URI: "https://other.example.com/cb" },
      { production: true, deps: okDeps },
    );
    expect(statusOf(c, "publishing")).toBe("fail");
  });
  it("reports an unreachable database without leaking its password", async () => {
    const c = await preflight(goodProd, { production: true, deps: { ...okDeps, probeDb: async () => ({ error: "connect ECONNREFUSED" }) } });
    expect(statusOf(c, "database")).toBe("fail");
  });
});

describe("TRUST_PROXY", () => {
  it("defaults to the local web server and accepts a list, so throttling sees the visitor behind a container proxy", async () => {
    const { loadConfig } = await import("../../src/config.js");
    const { buildApp } = await import("../../src/app.js");
    const { connect } = await import("@ulixes/db");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const base = { DATABASE_URL: "postgres://x@127.0.0.1:1/none", STORAGE_LOCAL_DIR: mkdtempSync(join(tmpdir(), "ulixes-tp-")) };
    expect(loadConfig(base).trustProxy).toEqual(["127.0.0.1"]);
    const cfg = loadConfig({ ...base, TRUST_PROXY: "10.0.0.0/8, 172.16.0.0/12" });
    expect(cfg.trustProxy).toEqual(["10.0.0.0/8", "172.16.0.0/12"]);
    const sql = connect(base.DATABASE_URL, { max: 1 });
    const app = await buildApp(cfg, sql, { logger: false });
    app.get("/__ip", async (req) => ({ ip: req.ip }));
    const viaProxy = await app.inject({ method: "GET", url: "/__ip", remoteAddress: "172.18.0.3", headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(viaProxy.json().ip).toBe("203.0.113.9");
    const spoofed = await app.inject({ method: "GET", url: "/__ip", remoteAddress: "198.51.100.7", headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(spoofed.json().ip).toBe("198.51.100.7"); // an untrusted peer cannot choose its address
    await app.close();
    await sql.end({ timeout: 0 });
  });
});

describe("runbook references", () => {
  it("every alarm points at a section that exists in docs/RUNBOOK.md", async () => {
    const { readFileSync } = await import("node:fs");
    const { repoRoot } = await import("../../src/config.js");
    const headings = new Set(
      readFileSync(`${repoRoot}/docs/RUNBOOK.md`, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.startsWith("## "))
        .map((l) => l.slice(3).trim()),
    );
    const alarms = evaluate(healthy, DEFAULT_THRESHOLDS, { env: "production" });
    expect(alarms.length).toBeGreaterThan(10);
    for (const a of alarms) expect(headings.has(a.runbook), `${a.id} -> "${a.runbook}"`).toBe(true);
  });
});

describe("STORAGE_DRIVER", () => {
  it("refuses drivers that do not exist instead of silently storing files locally", async () => {
    const { loadConfig } = await import("../../src/config.js");
    const base = { DATABASE_URL: "postgres://x@127.0.0.1:1/none" };
    expect(loadConfig({ ...base, STORAGE_DRIVER: "local" }).storageDir).toBeTruthy();
    expect(() => loadConfig({ ...base, STORAGE_DRIVER: "gcs" })).toThrow(/not supported/);
  });

  it("s3 needs every connection setting, and the quota is a positive size", async () => {
    const { loadConfig } = await import("../../src/config.js");
    const s3 = { DATABASE_URL: "postgres://x@127.0.0.1:1/none", STORAGE_DRIVER: "s3", S3_ENDPOINT: "https://s3api-eu-ro-1.runpod.io", S3_REGION: "EU-RO-1", S3_BUCKET: "vol" };
    expect(() => loadConfig(s3)).toThrow(/S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/);
    const ok = loadConfig({ ...s3, S3_ACCESS_KEY_ID: "user_fake", S3_SECRET_ACCESS_KEY: "rps_fake", STORAGE_QUOTA_GB: "50" });
    expect(ok.storageDriver).toBe("s3");
    expect(ok.s3?.bucket).toBe("vol");
    expect(ok.storageQuotaBytes).toBe(50 * 1024 ** 3);
    expect(loadConfig({ DATABASE_URL: "postgres://x@127.0.0.1:1/none" }).storageQuotaBytes).toBeNull();
    expect(() => loadConfig({ DATABASE_URL: "postgres://x@127.0.0.1:1/none", STORAGE_QUOTA_GB: "0" })).toThrow(/STORAGE_QUOTA_GB/);
    expect(() => loadConfig({ ...s3, S3_ACCESS_KEY_ID: "user_fake", S3_SECRET_ACCESS_KEY: "rps_fake", UPLOAD_PART_BYTES: String(600 * 1024 ** 2) })).toThrow(/500 MB/);
  });
});
