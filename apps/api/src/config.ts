import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");

export interface Config {
  env: "development" | "test" | "production";
  port: number;
  host: string;
  appOrigin: string;
  /** Base URL the browser uses to reach this API (through the web app's /api proxy by default). */
  publicApiBase: string;
  databaseUrl: string;
  authSecret: string;
  storageDir: string;
  sessionTtlHours: number;
  /** Max login/signup attempts per key per 10 minutes. */
  authThrottleMax: number;
  limits: {
    maxSourceBytes: number;
    maxSourceDurationUs: number;
    partSizeBytes: number;
    maxParts: number;
    partUrlTtlSeconds: number;
    downloadUrlTtlSeconds: number;
    uploadSessionTtlHours: number;
    /** Days an uploaded source is kept before the sweeper deletes it (spec default 30). */
    sourceRetentionDays: number;
    /** Units granted to every new workspace (local credit policy; 0 = none). */
    starterCreditUnits: number;
    starterCreditDays: number;
  };
}

const DEV_SECRET_PLACEHOLDERS = new Set(["", "change-me-dev-only"]);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = (env.NODE_ENV === "production" ? "production" : env.NODE_ENV === "test" ? "test" : "development") as Config["env"];
  const appOrigin = env.APP_ORIGIN ?? "http://localhost:3000";
  const authSecret = env.AUTH_SECRET ?? "";
  if (mode === "production") {
    if (DEV_SECRET_PLACEHOLDERS.has(authSecret) || authSecret.length < 32) throw new Error("AUTH_SECRET must be a random secret of 32+ chars in production");
    if (!appOrigin.startsWith("https://")) throw new Error("APP_ORIGIN must be https in production");
    if (env.DEV_AUTH_BYPASS) throw new Error("development bypasses are not allowed in production");
  }
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const storageDir = env.STORAGE_LOCAL_DIR ?? ".data/objects";
  const GiB = 1024 ** 3;
  return {
    env: mode,
    port: Number(env.API_PORT ?? 4000),
    host: env.API_HOST ?? "127.0.0.1",
    appOrigin,
    publicApiBase: env.PUBLIC_API_BASE ?? `${appOrigin}/api`,
    databaseUrl,
    authSecret: authSecret || "change-me-dev-only",
    storageDir: isAbsolute(storageDir) ? storageDir : resolve(repoRoot, storageDir),
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 24 * 14),
    authThrottleMax: Number(env.AUTH_THROTTLE_MAX ?? (mode === "test" ? 1000 : 10)),
    limits: {
      maxSourceBytes: Number(env.MAX_SOURCE_BYTES ?? 5 * GiB),
      maxSourceDurationUs: Number(env.MAX_SOURCE_DURATION_US ?? 2 * 3600 * 1_000_000),
      partSizeBytes: Number(env.UPLOAD_PART_BYTES ?? 8 * 1024 * 1024),
      maxParts: 10_000,
      partUrlTtlSeconds: 15 * 60,
      downloadUrlTtlSeconds: 15 * 60,
      uploadSessionTtlHours: 24,
      sourceRetentionDays: Math.max(1, Number(env.SOURCE_RETENTION_DAYS ?? 30)),
      starterCreditUnits: Math.max(0, Math.floor(Number(env.STARTER_CREDIT_UNITS ?? 120))),
      starterCreditDays: Math.max(1, Number(env.STARTER_CREDIT_DAYS ?? 365)),
    },
  };
}
