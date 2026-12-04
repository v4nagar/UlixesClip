import { connect } from "@ulixes/db";
import { loadConfig } from "../config.js";
import { LocalStorage } from "../storage.js";
import { reconcileAll } from "./billing.js";
import { finalFailure, runPublishJob } from "./publisher.js";
import { claim, recoverStale, WORKER_ID } from "./queue.js";
import { StripeClient } from "./stripe.js";
import { GoogleClient } from "./youtube.js";
import { runWebhookOnce } from "./webhooks.js";

/**
 * Integrations worker: `pnpm dev:integrations` (or `node dist/integrations/worker.js`).
 * Runs publish.upload jobs, outbound webhook deliveries and periodic billing reconciliation.
 * Holds provider/signing secrets; the media worker does not.
 * Flags: --once (process what is due, then exit), --reconcile-only.
 */
const TYPES = ["publish.upload"];
const STALE_AFTER_S = Number(process.env.STALE_AFTER_SECONDS ?? 120);
const RECONCILE_EVERY_MS = Number(process.env.BILLING_RECONCILE_MINUTES ?? 60) * 60_000;

export async function runOnce(deps: { sql: ReturnType<typeof connect>; cfg: ReturnType<typeof loadConfig>; storage: LocalStorage; google: GoogleClient }): Promise<boolean> {
  const { sql, cfg, storage, google } = deps;
  for (const j of await recoverStale(sql, TYPES, STALE_AFTER_S)) {
    await finalFailure(sql, j.organization_id, j.resource_id, { code: "worker.lost", message: "The publishing worker stopped while uploading." });
  }
  const job = await claim(sql, TYPES);
  if (!job) return false;
  try {
    const state = await runPublishJob(sql, cfg, storage, google, job);
    console.log(`[integrations] ${job.type} ${job.id} → ${state}`);
  } catch (e) {
    console.error(`[integrations] ${job.type} ${job.id} crashed`, e);
  }
  return true;
}

async function main() {
  const cfg = loadConfig();
  const sql = connect(cfg.databaseUrl);
  const storage = new LocalStorage(cfg.storageDir, cfg.authSecret, cfg.publicApiBase);
  const google = new GoogleClient(cfg.google);
  const stripe = new StripeClient(cfg.billing);
  const once = process.argv.includes("--once");
  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));
  console.log(
    `[integrations] ${WORKER_ID}: publishing ${google.configured && cfg.tokenKey ? "configured" : "NOT configured"}, billing ${stripe.configured ? "configured" : "NOT configured"}`,
  );
  if (process.argv.includes("--reconcile-only")) {
    console.log("[integrations] reconcile", await reconcileAll(sql, cfg, stripe));
    await sql.end();
    return;
  }
  let lastReconcile = 0;
  while (!stopping) {
    if (stripe.configured && Date.now() - lastReconcile >= RECONCILE_EVERY_MS) {
      lastReconcile = Date.now();
      try {
        const r = await reconcileAll(sql, cfg, stripe);
        if (r.customers || r.receipts_retried || r.failed) console.log("[integrations] reconcile", r);
      } catch (e) {
        console.error("[integrations] reconcile failed", e);
      }
    }
    const delivered = await runWebhookOnce(sql, cfg);
    const worked = await runOnce({ sql, cfg, storage, google });
    if (!worked && !delivered) {
      if (once) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await sql.end({ timeout: 5 });
}

if (process.argv[1] && /integrations[\/]worker\.(ts|js)$/.test(process.argv[1])) await main();
