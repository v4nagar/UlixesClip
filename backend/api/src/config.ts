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
  /** Bearer token for GET /metrics; required in production (no token = endpoint disabled there). */
  metricsToken: string | null;
  /** Where `pnpm backup` writes and where the backup alarm looks for verified backups. */
  backupDir: string;
  /** Proxies whose X-Forwarded-For is believed (Fastify trustProxy): addresses, CIDRs, comma-separated. */
  trustProxy: string[];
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
  /** Entitlements for a workspace without an active paid subscription. */
  freePlan: Entitlements;
  billing: BillingConfig;
  google: GoogleConfig;
  /** 32-byte AES-256-GCM key for OAuth tokens and webhook secrets (base64); null disables creation/delivery. */
  tokenKey: { id: string; key: Buffer } | null;
}

export interface Entitlements {
  /** Longest selectable interval per project, in minutes. */
  max_source_minutes: number;
  /** Analyses running at once in the workspace (enforced by the worker's job claim). */
  analyze_concurrency: number;
  /** Units granted for each paid billing period (0 for free). */
  period_units: number;
}
export interface Plan extends Entitlements {
  id: string;
  name: string;
  /** Stripe test-mode Price id; plans without one are listed but cannot be bought. */
  stripe_price_id: string | null;
}
export interface BillingConfig {
  /** Stripe secret key (test mode only unless BILLING_ALLOW_LIVE=1 in production); null = billing not configured. */
  stripeSecretKey: string | null;
  stripeWebhookSecret: string | null;
  stripeApiBase: string;
  stripeApiVersion: string;
  /** Webhook timestamp tolerance (Stripe's documented default is 5 minutes). */
  webhookToleranceSeconds: number;
  /** Days paid units stay usable after the billing period ends. */
  graceDays: number;
  plans: Plan[];
}
export interface GoogleConfig {
  clientId: string | null;
  clientSecret: string | null;
  redirectUri: string;
  authUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  youtubeApiBase: string;
  youtubeUploadBase: string;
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
  // Only the local driver exists; anything else would silently store files on local disk (D-040).
  if ((env.STORAGE_DRIVER ?? "local") !== "local") throw new Error(`STORAGE_DRIVER=${env.STORAGE_DRIVER} is not implemented; only "local" is supported`);
  const storageDir = env.STORAGE_LOCAL_DIR ?? ".data/objects";
  const GiB = 1024 ** 3;
  const live = (env.STRIPE_SECRET_KEY ?? "").startsWith("sk_live_") || (env.STRIPE_SECRET_KEY ?? "").startsWith("rk_live_");
  if (live && !(mode === "production" && env.BILLING_ALLOW_LIVE === "1"))
    throw new Error("STRIPE_SECRET_KEY is a live key; only test-mode keys are allowed (spec: no unapproved charges)");
  const overrides = ["STRIPE_API_BASE", "GOOGLE_AUTH_URL", "GOOGLE_TOKEN_URL", "GOOGLE_REVOKE_URL", "YOUTUBE_API_BASE", "YOUTUBE_UPLOAD_BASE"].filter((k) => env[k]);
  if (mode === "production" && overrides.length) throw new Error(`provider endpoint overrides are for tests only: ${overrides.join(", ")}`);
  let tokenKey: Config["tokenKey"] = null;
  if (env.TOKEN_ENCRYPTION_KEY) {
    const key = Buffer.from(env.TOKEN_ENCRYPTION_KEY, "base64");
    if (key.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 random bytes, base64-encoded");
    tokenKey = { id: env.TOKEN_ENCRYPTION_KEY_ID ?? "k1", key };
  }
  const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));
  return {
    env: mode,
    port: Number(env.API_PORT ?? 4000),
    host: env.API_HOST ?? "127.0.0.1",
    appOrigin,
    publicApiBase: env.PUBLIC_API_BASE ?? `${appOrigin}/api`,
    metricsToken: env.METRICS_TOKEN || null,
    backupDir: ((d) => (isAbsolute(d) ? d : resolve(repoRoot, d)))(env.BACKUP_DIR ?? ".data/backups"),
    trustProxy: (env.TRUST_PROXY ?? "127.0.0.1").split(",").map((x) => x.trim()).filter(Boolean),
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
    freePlan: {
      max_source_minutes: num(env.FREE_MAX_SOURCE_MINUTES, 30),
      analyze_concurrency: num(env.ANALYZE_CONCURRENCY_PER_ORG, 2),
      period_units: 0,
    },
    billing: {
      stripeSecretKey: env.STRIPE_SECRET_KEY || null,
      stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || null,
      stripeApiBase: env.STRIPE_API_BASE ?? "https://api.stripe.com",
      stripeApiVersion: env.STRIPE_API_VERSION ?? "2026-11-18.endive",
      webhookToleranceSeconds: 300,
      graceDays: num(env.BILLING_GRACE_DAYS, 3),
      plans: [
        {
          id: "creator",
          name: "Creator",
          stripe_price_id: env.STRIPE_PRICE_CREATOR || null,
          period_units: num(env.PLAN_CREATOR_UNITS, 300),
          max_source_minutes: num(env.PLAN_CREATOR_MAX_SOURCE_MINUTES, 120),
          analyze_concurrency: num(env.PLAN_CREATOR_ANALYZE_CONCURRENCY, 4),
        },
      ],
    },
    google: {
      clientId: env.GOOGLE_CLIENT_ID || null,
      clientSecret: env.GOOGLE_CLIENT_SECRET || null,
      redirectUri: env.GOOGLE_REDIRECT_URI ?? `${appOrigin}/api/v1/social/youtube/callback`,
      authUrl: env.GOOGLE_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: env.GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token",
      revokeUrl: env.GOOGLE_REVOKE_URL ?? "https://oauth2.googleapis.com/revoke",
      youtubeApiBase: env.YOUTUBE_API_BASE ?? "https://www.googleapis.com/youtube/v3",
      youtubeUploadBase: env.YOUTUBE_UPLOAD_BASE ?? "https://www.googleapis.com/upload/youtube/v3",
    },
    tokenKey,
  };
}
