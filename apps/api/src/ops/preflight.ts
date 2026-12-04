import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { access, constants, statfs } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { connect, loadMigrations } from "@ulixes/db";
import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { loadConfig, repoRoot, type Config } from "../config.js";
import type { S3Settings } from "../storage.js";

/**
 * Deployment preflight (spec §16 M8: deployment config, secrets). Run before starting a deployment and after changing
 * its environment: `pnpm preflight` (checks the environment as it is) or `pnpm preflight --production` (judges it by
 * production rules). It reads configuration and probes dependencies; it never prints secret values.
 */
export type Status = "pass" | "warn" | "fail";
export interface Check {
  id: string;
  status: Status;
  detail: string;
}

const run = promisify(execFile);
const DEV_SECRETS = new Set(["", "change-me-dev-only", "changeme", "secret", "password"]);
const fromRoot = (p: string) => (isAbsolute(p) ? p : resolve(repoRoot, p));

export interface PreflightDeps {
  probeDb: (url: string) => Promise<{ utf8: boolean; superuser: boolean; pending: number; drift: number } | { error: string }>;
  probeTool: (path: string) => Promise<boolean>;
  trackedEnvFiles: () => Promise<string[]>;
  /** Reaches the S3 bucket and writes, reads and deletes one small object. */
  probeS3?: (s: S3Settings) => Promise<{ ok: true } | { error: string }>;
}

export const realDeps: PreflightDeps = {
  async probeDb(url) {
    const sql = connect(url, { max: 1, connect_timeout: 5 });
    try {
      const [r] = await sql<{ enc: string; su: boolean }[]>`
        SELECT pg_encoding_to_char(d.encoding) AS enc, r.rolsuper AS su
        FROM pg_database d, pg_roles r WHERE d.datname = current_database() AND r.rolname = current_user`;
      const [{ has }] = (await sql`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS has`) as unknown as [{ has: boolean }];
      const applied = has ? new Map((await sql<{ version: string; checksum: string }[]>`SELECT version, checksum FROM schema_migrations`).map((x) => [x.version, x.checksum])) : new Map();
      let pending = 0;
      let drift = 0;
      for (const m of loadMigrations()) {
        const c = applied.get(m.version);
        if (c === undefined) pending++;
        else if (c !== m.checksum) drift++;
      }
      return { utf8: r?.enc === "UTF8", superuser: !!r?.su, pending, drift };
    } catch (e) {
      return { error: e instanceof Error ? e.message.replace(/postgres(ql)?:\/\/[^@\s]+@/g, "postgres://***@") : String(e) };
    } finally {
      await sql.end({ timeout: 1 });
    }
  },
  async probeS3(s) {
    const c = new S3Client({
      endpoint: s.endpoint,
      region: s.region,
      forcePathStyle: true,
      credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      maxAttempts: 2,
    });
    const key = `.preflight/${Date.now()}-${process.pid}.txt`;
    try {
      await c.send(new HeadBucketCommand({ Bucket: s.bucket }));
      await c.send(new PutObjectCommand({ Bucket: s.bucket, Key: key, Body: "ulixesclip preflight", ContentType: "text/plain" }));
      const body = await (await c.send(new GetObjectCommand({ Bucket: s.bucket, Key: key }))).Body!.transformToString();
      await c.send(new DeleteObjectCommand({ Bucket: s.bucket, Key: key }));
      return body === "ulixesclip preflight" ? { ok: true } : { error: "read back different bytes than written" };
    } catch (e) {
      const m = e as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
      return { error: `${m.name ?? "error"}${m.$metadata?.httpStatusCode ? ` (HTTP ${m.$metadata.httpStatusCode})` : ""}: ${(m.message ?? "").slice(0, 160)}` };
    } finally {
      c.destroy();
    }
  },
    async probeTool(path) {
    try {
      await run(path, ["-version"], { timeout: 15_000 });
      return true;
    } catch {
      return false;
    }
  },
  async trackedEnvFiles() {
    try {
      const { stdout } = await run("git", ["ls-files", "--", ".env", "*.env", ".env.*"], { cwd: repoRoot });
      return stdout.split("\n").filter((f) => f && !f.endsWith(".env.example"));
    } catch {
      return [];
    }
  },
};

export async function preflight(envIn: NodeJS.ProcessEnv, opts: { production: boolean; deps?: PreflightDeps }): Promise<Check[]> {
  const deps = opts.deps ?? realDeps;
  const env: Record<string, string | undefined> = { ...envIn, ...(opts.production ? { NODE_ENV: "production" } : {}) };
  const prod = env.NODE_ENV === "production";
  const out: Check[] = [];
  const add = (id: string, status: Status, detail: string) => out.push({ id, status, detail });
  const strict = (bad: boolean, id: string, okDetail: string, badDetail: string) => add(id, bad ? (prod ? "fail" : "warn") : "pass", bad ? badDetail : okDetail);

  const major = Number(process.versions.node.split(".")[0]);
  add("node_version", major >= 22 ? "pass" : "fail", `Node ${process.versions.node} (need 22+)`);

  let cfg: Config | null = null;
  try {
    cfg = loadConfig(env);
    add("config", "pass", `configuration loads in ${cfg.env} mode`);
  } catch (e) {
    add("config", "fail", `configuration rejected: ${e instanceof Error ? e.message : String(e)}`);
  }

  const secret = env.AUTH_SECRET ?? "";
  strict(DEV_SECRETS.has(secret) || secret.length < 32, "auth_secret", "AUTH_SECRET is set (32+ chars, not a placeholder)", "AUTH_SECRET is a placeholder or shorter than 32 chars");
  strict(!(env.APP_ORIGIN ?? "").startsWith("https://"), "https_origin", "APP_ORIGIN is https", `APP_ORIGIN is ${env.APP_ORIGIN ?? "unset (http://localhost:3000)"}; production needs https`);
  strict(!env.METRICS_TOKEN, "metrics_token", "METRICS_TOKEN is set", "METRICS_TOKEN is not set: /metrics is disabled in production");
  if (env.DEV_AUTH_BYPASS) add("dev_bypass", prod ? "fail" : "warn", "DEV_AUTH_BYPASS is set");

  const tracked = await deps.trackedEnvFiles();
  add("env_not_committed", tracked.length ? "fail" : "pass", tracked.length ? `environment files are tracked by git: ${tracked.join(", ")}` : "no environment file is tracked by git");

  // Database
  if (env.DATABASE_URL) {
    const host = (() => {
      try {
        return new URL(env.DATABASE_URL!).hostname;
      } catch {
        return "";
      }
    })();
    const local = ["localhost", "127.0.0.1", "::1", ""].includes(host);
    if (prod && !local && !/sslmode=(require|verify-full|verify-ca)/.test(env.DATABASE_URL)) add("database_tls", "warn", "remote DATABASE_URL without sslmode=require");
    const db = await deps.probeDb(env.DATABASE_URL);
    if ("error" in db) add("database", "fail", `cannot connect: ${db.error}`);
    else {
      add("database", "pass", "database reachable");
      add("database_utf8", db.utf8 ? "pass" : "fail", db.utf8 ? "database encoding is UTF8" : "database is not UTF8: run pnpm db:convert-utf8 (RUNBOOK, Database encoding)");
      add("migrations", db.pending || db.drift ? "fail" : "pass", db.drift ? `${db.drift} applied migration(s) were edited` : db.pending ? `${db.pending} migration(s) pending: run pnpm db:migrate` : "all migrations applied");
      if (db.superuser) add("database_role", prod ? "warn" : "pass", prod ? "the app connects as a superuser; use a role that owns only its database" : "superuser role (fine for local development)");
    }
  } else add("database", "fail", "DATABASE_URL is not set");

  // Storage
  const driver = env.STORAGE_DRIVER || "local";
  const storageDir = fromRoot(env.STORAGE_LOCAL_DIR ?? ".data/objects");
  const quotaGb = Number(env.STORAGE_QUOTA_GB || 0);
  if (driver === "s3") {
    const need = ["S3_ENDPOINT", "S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"].filter((k) => !env[k]);
    if (need.length) add("storage", "fail", `STORAGE_DRIVER=s3 needs ${need.join(", ")}`);
    else {
      const r = await (deps.probeS3 ?? realDeps.probeS3!)({
        endpoint: env.S3_ENDPOINT!,
        region: env.S3_REGION!,
        bucket: env.S3_BUCKET!,
        accessKeyId: env.S3_ACCESS_KEY_ID!,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
      });
      add("storage", "ok" in r ? "pass" : "fail", "ok" in r ? `S3 bucket ${env.S3_BUCKET} at ${env.S3_ENDPOINT}: write, read and delete work` : `S3 bucket ${env.S3_BUCKET} at ${env.S3_ENDPOINT}: ${r.error}`);
    }
    add("storage_quota", quotaGb > 0 ? "pass" : "warn", quotaGb > 0 ? `storage capped at ${quotaGb} GB` : "no STORAGE_QUOTA_GB: a fixed-size volume can fill up and fail uploads mid-way");
  } else if (driver !== "local") add("storage", "fail", `STORAGE_DRIVER=${driver} is not supported (use local or s3)`);
  else try {
    await access(storageDir, constants.W_OK);
    const fs = await statfs(storageDir);
    const free = Number(fs.bavail) * Number(fs.bsize);
    const frac = Number(fs.blocks) ? Number(fs.bavail) / Number(fs.blocks) : 0;
    add("storage", frac < 0.05 ? "fail" : frac < 0.15 ? "warn" : "pass", `storage writable; ${(free / 1024 ** 3).toFixed(1)} GiB free (${Math.round(frac * 100)}%)`);
  } catch {
    add("storage", "fail", `storage directory is not writable or does not exist: ${storageDir}`);
  }

  // Media tools and models
  for (const [name, v] of [
    ["ffmpeg", env.FFMPEG_PATH],
    ["ffprobe", env.FFPROBE_PATH],
  ] as const) {
    const path = v || name;
    add(name, (await deps.probeTool(path)) ? "pass" : "fail", `${name} ${path === name ? "from PATH" : "from " + (name === "ffmpeg" ? "FFMPEG_PATH" : "FFPROBE_PATH")}`);
  }
  const model = env.ASR_MODEL ?? "small";
  const modelsDir = fromRoot(env.ASR_MODELS_DIR || ".data/models");
  const hasModel = existsSync(join(modelsDir, `faster-whisper-${model}`));
  add("asr_model", hasModel ? "pass" : "fail", hasModel ? `ASR model ${model} present` : `ASR model ${model} missing: pnpm models:download ${model}`);

  // Providers: all-or-nothing, so a half-configured provider fails here instead of at a customer's click.
  const stripe = [env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET, env.STRIPE_PRICE_CREATOR].filter(Boolean).length;
  if (stripe === 0) add("billing", "pass", "billing not configured (everyone on Free)");
  else if (stripe < 3) add("billing", "fail", "billing partly configured: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and STRIPE_PRICE_CREATOR go together");
  else {
    const live = /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY!);
    add("billing", live && !prod ? "fail" : "pass", live ? "live Stripe key" : "Stripe test mode configured (sandbox run still required: BUILD_STATUS)");
    if (!/^whsec_/.test(env.STRIPE_WEBHOOK_SECRET!)) add("billing_webhook_secret", "warn", "STRIPE_WEBHOOK_SECRET does not look like whsec_…");
  }
  const google = [env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET].filter(Boolean).length;
  if (google === 0) add("publishing", "pass", "YouTube publishing not configured");
  else if (google < 2 || !env.TOKEN_ENCRYPTION_KEY) add("publishing", "fail", "publishing needs GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and TOKEN_ENCRYPTION_KEY together");
  else {
    const origin = env.APP_ORIGIN ?? "http://localhost:3000";
    const redirect = env.GOOGLE_REDIRECT_URI || `${origin}/api/v1/social/youtube/callback`;
    add("publishing", redirect.startsWith(origin) ? "pass" : "fail", redirect.startsWith(origin) ? "YouTube configured (sandbox run still required: BUILD_STATUS)" : "GOOGLE_REDIRECT_URI is not on APP_ORIGIN; the session cookie would not reach the callback");
  }
  if (env.ANTHROPIC_API_KEY && (env.CURATION_MODE ?? "baseline") !== "model") add("curation", "warn", "ANTHROPIC_API_KEY is set but CURATION_MODE is not model");
  return out;
}
