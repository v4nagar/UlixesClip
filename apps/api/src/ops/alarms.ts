import { existsSync } from "node:fs";
import { readdir, readFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { Sql } from "postgres";
import { loadMigrations } from "@ulixes/db";
import type { Config } from "../config.js";
import { storageInUse } from "../quota.js";

/**
 * Operational alarms (spec §16 M8). One evaluation feeds both `GET /metrics` (Prometheus text) and `pnpm ops:alarms`
 * (exit code for a scheduler / monitoring agent). Every alarm names the RUNBOOK section that handles it.
 * Values are operational counts only — never tenant names, ids or content.
 */
export type Severity = "critical" | "warning";
export interface Alarm {
  id: string;
  severity: Severity;
  firing: boolean;
  value: number;
  threshold: number;
  summary: string;
  runbook: string;
}
export interface Thresholds {
  queueOldestWarnSeconds: number;
  queueOldestCritSeconds: number;
  workerSilentSeconds: number;
  failedJobsPerHour: number;
  stuckRunningSeconds: number;
  webhookStuckSeconds: number;
  diskFreeWarnFraction: number;
  diskFreeCritFraction: number;
  backupMaxAgeHours: number;
}
export const DEFAULT_THRESHOLDS: Thresholds = {
  queueOldestWarnSeconds: 15 * 60,
  queueOldestCritSeconds: 60 * 60,
  workerSilentSeconds: 5 * 60,
  failedJobsPerHour: 5,
  stuckRunningSeconds: 10 * 60,
  webhookStuckSeconds: 15 * 60,
  diskFreeWarnFraction: 0.15,
  diskFreeCritFraction: 0.05,
  backupMaxAgeHours: 26,
};

export interface Snapshot {
  database_up: number;
  database_utf8: number;
  migrations_pending: number;
  migrations_drift: number;
  jobs_waiting: number;
  jobs_running: number;
  jobs_oldest_waiting_seconds: number;
  jobs_failed_last_hour: number;
  jobs_stuck_running: number;
  worker_last_heartbeat_age_seconds: number;
  /** -1 when the type has never run. */
  webhook_receipts_unprocessed: number;
  webhook_receipts_oldest_unprocessed_seconds: number;
  publish_needs_person: number;
  publish_needs_reauth: number;
  credit_reservations_orphaned: number;
  storage_free_fraction: number;
  storage_free_bytes: number;
  /** Bytes stored (last measurement + uploads since) and the configured cap (0 = no cap). */
  storage_used_bytes: number;
  storage_quota_bytes: number;
  backup_last_verified_age_hours: number;
}

async function newestVerifiedBackupAgeHours(dir: string, now: number): Promise<number> {
  if (!existsSync(dir)) return -1;
  let newest = 0;
  for (const name of await readdir(dir)) {
    const marker = join(dir, name, "verified.json");
    if (!existsSync(marker)) continue;
    try {
      const v = JSON.parse(await readFile(marker, "utf8")) as { ok: boolean; backup_created_at: string };
      if (v.ok) newest = Math.max(newest, Date.parse(v.backup_created_at));
    } catch {
      /* unreadable marker: ignore */
    }
  }
  return newest ? (now - newest) / 3_600_000 : -1;
}

export async function snapshot(sql: Sql, cfg: Config, opts: { backupDir: string; t: Thresholds; now?: number }): Promise<Snapshot> {
  const now = opts.now ?? Date.now();
  const s: Snapshot = {
    database_up: 0,
    database_utf8: 0,
    migrations_pending: 0,
    migrations_drift: 0,
    jobs_waiting: 0,
    jobs_running: 0,
    jobs_oldest_waiting_seconds: 0,
    jobs_failed_last_hour: 0,
    jobs_stuck_running: 0,
    worker_last_heartbeat_age_seconds: -1,
    webhook_receipts_unprocessed: 0,
    webhook_receipts_oldest_unprocessed_seconds: 0,
    publish_needs_person: 0,
    publish_needs_reauth: 0,
    credit_reservations_orphaned: 0,
    storage_free_fraction: 1,
    storage_free_bytes: 0,
    storage_used_bytes: 0,
    storage_quota_bytes: cfg.storageQuotaBytes ?? 0,
    backup_last_verified_age_hours: await newestVerifiedBackupAgeHours(opts.backupDir, now),
  };
  if (cfg.storageDriver === "local") {
    try {
      const fs = await statfs(cfg.storageDir);
      s.storage_free_bytes = Number(fs.bavail) * Number(fs.bsize);
      s.storage_free_fraction = Number(fs.blocks) ? Number(fs.bavail) / Number(fs.blocks) : 0;
    } catch {
      s.storage_free_fraction = 0;
    }
  }
  try {
    const [e] = await sql<{ enc: string }[]>`SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = current_database()`;
    s.database_up = 1;
    s.database_utf8 = e?.enc === "UTF8" ? 1 : 0;
  } catch {
    return s;
  }
  // The storage cap (STORAGE_QUOTA_GB) is the limit that matters for a fixed-size volume such as RunPod's.
  s.storage_used_bytes = await storageInUse(sql);
  if (cfg.storageQuotaBytes) {
    const free = Math.max(0, cfg.storageQuotaBytes - s.storage_used_bytes);
    const frac = free / cfg.storageQuotaBytes;
    if (cfg.storageDriver !== "local" || frac < s.storage_free_fraction) {
      s.storage_free_fraction = frac;
      s.storage_free_bytes = free;
    }
  }
  const applied = new Map((await sql<{ version: string; checksum: string }[]>`SELECT version, checksum FROM schema_migrations`).map((r) => [r.version, r.checksum]));
  for (const m of loadMigrations()) {
    const c = applied.get(m.version);
    if (c === undefined) s.migrations_pending++;
    else if (c !== m.checksum) s.migrations_drift++;
  }
  const [q] = await sql<Record<string, number>[]>`
    SELECT count(*) FILTER (WHERE state IN ('QUEUED','RETRY_WAIT') AND run_after <= now())::int AS waiting,
           count(*) FILTER (WHERE state = 'RUNNING')::int AS running,
           coalesce(extract(epoch FROM now() - min(run_after) FILTER (WHERE state IN ('QUEUED','RETRY_WAIT') AND run_after <= now())), 0)::int AS oldest,
           count(*) FILTER (WHERE state = 'FAILED' AND finished_at > now() - interval '1 hour')::int AS failed,
           count(*) FILTER (WHERE state = 'RUNNING' AND heartbeat_at < now() - make_interval(secs => ${opts.t.stuckRunningSeconds}))::int AS stuck,
           coalesce(extract(epoch FROM now() - max(heartbeat_at)), -1)::int AS hb
    FROM jobs`;
  s.jobs_waiting = q!.waiting!;
  s.jobs_running = q!.running!;
  s.jobs_oldest_waiting_seconds = q!.oldest!;
  s.jobs_failed_last_hour = q!.failed!;
  s.jobs_stuck_running = q!.stuck!;
  s.worker_last_heartbeat_age_seconds = q!.hb!;
  const [w] = await sql<{ n: number; oldest: number }[]>`
    SELECT count(*)::int AS n, coalesce(extract(epoch FROM now() - min(received_at)), 0)::int AS oldest
    FROM webhook_receipts WHERE status IN ('received','failed')`;
  s.webhook_receipts_unprocessed = w!.n;
  s.webhook_receipts_oldest_unprocessed_seconds = w!.oldest;
  const [p] = await sql<{ person: number; reauth: number }[]>`
    SELECT count(*) FILTER (WHERE state = 'UNKNOWN_EXTERNAL_RESULT')::int AS person, count(*) FILTER (WHERE state = 'NEEDS_REAUTH')::int AS reauth
    FROM publish_tasks`;
  s.publish_needs_person = p!.person;
  s.publish_needs_reauth = p!.reauth;
  const [c] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM credit_reservations r JOIN projects p ON p.organization_id = r.organization_id AND p.id = r.resource_id
    WHERE r.state = 'reserved' AND (p.state IN ('READY','PREVIEWING','FAILED','CANCELED','DELETED') OR p.deleted_at IS NOT NULL)
      AND r.created_at < now() - interval '15 minutes'`;
  s.credit_reservations_orphaned = c!.n;
  return s;
}

export function evaluate(s: Snapshot, t: Thresholds, cfg: Pick<Config, "env">): Alarm[] {
  const a = (id: string, severity: Severity, firing: boolean, value: number, threshold: number, summary: string, runbook: string): Alarm => ({
    id,
    severity,
    firing,
    value,
    threshold,
    summary,
    runbook,
  });
  const workerSilent = s.worker_last_heartbeat_age_seconds < 0 || s.worker_last_heartbeat_age_seconds > t.workerSilentSeconds;
  return [
    a("database_down", "critical", !s.database_up, s.database_up, 1, "Database unreachable", "Health"),
    a("database_not_utf8", "critical", !!s.database_up && !s.database_utf8, s.database_utf8, 1, "Database is not UTF-8 (Hindi text cannot be stored)", "Database encoding"),
    a("migrations_pending", "critical", s.migrations_pending > 0, s.migrations_pending, 0, "Migrations not applied (run pnpm db:migrate)", "Upgrades and migrations"),
    a("migrations_drift", "critical", s.migrations_drift > 0, s.migrations_drift, 0, "An applied migration file was edited", "Upgrades and migrations"),
    a("worker_down", "critical", s.jobs_waiting > 0 && workerSilent, s.worker_last_heartbeat_age_seconds, t.workerSilentSeconds, "Jobs are waiting and no worker has heartbeated recently", "The worker is saturated"),
    a("queue_backlog_critical", "critical", s.jobs_oldest_waiting_seconds > t.queueOldestCritSeconds, s.jobs_oldest_waiting_seconds, t.queueOldestCritSeconds, "Oldest due job waited over an hour", "The worker is saturated"),
    a("queue_backlog", "warning", s.jobs_oldest_waiting_seconds > t.queueOldestWarnSeconds, s.jobs_oldest_waiting_seconds, t.queueOldestWarnSeconds, "Oldest due job waited over 15 minutes", "The worker is saturated"),
    a("jobs_failing", "warning", s.jobs_failed_last_hour > t.failedJobsPerHour, s.jobs_failed_last_hour, t.failedJobsPerHour, "Many jobs failed in the last hour", "A render failed"),
    a("jobs_stuck", "warning", s.jobs_stuck_running > 0, s.jobs_stuck_running, 0, "Running jobs stopped heartbeating (recovery should requeue them)", "A project or export looks stuck"),
    a("billing_webhooks_stuck", "critical", s.webhook_receipts_unprocessed > 0 && s.webhook_receipts_oldest_unprocessed_seconds > t.webhookStuckSeconds, s.webhook_receipts_oldest_unprocessed_seconds, t.webhookStuckSeconds, "Billing webhooks unprocessed for over 15 minutes", "Billing looks wrong (plan or units)"),
    a("publish_unknown_result", "warning", s.publish_needs_person > 0, s.publish_needs_person, 0, "Posts need a person to confirm whether they reached YouTube", "A YouTube post needs attention"),
    a("publish_needs_reauth", "warning", s.publish_needs_reauth > 0, s.publish_needs_reauth, 0, "Posts wait for a channel to be reconnected", "A YouTube post needs attention"),
    a("credit_reservations_orphaned", "warning", s.credit_reservations_orphaned > 0, s.credit_reservations_orphaned, 0, "Unit reservations outlived their project (the sweeper should settle them)", "Processing units (credits)"),
    a("storage_low_critical", "critical", s.storage_free_fraction < t.diskFreeCritFraction, s.storage_free_fraction, t.diskFreeCritFraction, "Storage almost full", "Storage is full or S3 storage fails"),
    a("storage_low", "warning", s.storage_free_fraction < t.diskFreeWarnFraction, s.storage_free_fraction, t.diskFreeWarnFraction, "Storage low on space", "Storage is full or S3 storage fails"),
    a(
      "backup_stale",
      cfg.env === "production" ? "critical" : "warning",
      s.backup_last_verified_age_hours < 0 || s.backup_last_verified_age_hours > t.backupMaxAgeHours,
      s.backup_last_verified_age_hours,
      t.backupMaxAgeHours,
      "No verified backup in the last 26 hours",
      "Back up and restore",
    ),
  ];
}

/** Prometheus text exposition (gauges only). */
export function prometheus(s: Snapshot, alarms: Alarm[]): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(s)) {
    lines.push(`# TYPE ulixes_${k} gauge`, `ulixes_${k} ${Number.isFinite(v) ? v : 0}`);
  }
  lines.push("# TYPE ulixes_alarm_firing gauge");
  for (const al of alarms) lines.push(`ulixes_alarm_firing{alarm="${al.id}",severity="${al.severity}"} ${al.firing ? 1 : 0}`);
  return lines.join("\n") + "\n";
}
