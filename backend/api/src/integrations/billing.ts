import { createHash } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import type { Config, Entitlements, Plan } from "../config.js";
import { type StripeClient, verifyStripeSignature } from "./stripe.js";

/**
 * Billing state is always derived from the provider, never from a browser return or from the order events arrive in
 * (spec §11, PAY-01). Every webhook only says "something changed for customer X": we re-read that customer's
 * subscriptions from Stripe and recompute the workspace's entitlement. Units are granted once per paid invoice,
 * keyed by the invoice id, after re-reading the invoice.
 */

/** Subscription statuses that keep paid entitlements. past_due keeps them while Stripe retries the payment. */
const ENTITLED = new Set(["active", "trialing", "past_due"]);

type Db = Sql | TransactionSql;

export function planForPrice(cfg: Config, priceId: string | null | undefined): Plan | null {
  return cfg.billing.plans.find((p) => p.stripe_price_id && p.stripe_price_id === priceId) ?? null;
}

export function entitlementsOf(cfg: Config, plan: Plan | null): Entitlements & { plan: string } {
  const e = plan ?? cfg.freePlan;
  return { plan: plan?.id ?? "free", max_source_minutes: e.max_source_minutes, analyze_concurrency: e.analyze_concurrency, period_units: e.period_units };
}

/** Effective entitlements for a workspace (reconciled value, or the free plan when none was ever written). */
export async function currentEntitlements(sql: Db, cfg: Config, orgId: string) {
  const [o] = await sql<{ entitlement_plan: string; entitlements: Partial<Entitlements>; entitlement_version: number }[]>`
    SELECT entitlement_plan, entitlements, entitlement_version FROM organizations WHERE id = ${orgId}`;
  const plan = cfg.billing.plans.find((p) => p.id === o?.entitlement_plan) ?? null;
  const base = entitlementsOf(cfg, plan);
  // Keep using the numbers stored at reconciliation time (a config change applies at the next reconciliation).
  return { ...base, ...(plan ? o!.entitlements : {}), plan: base.plan, version: o?.entitlement_version ?? 0 };
}

/** Re-reads a customer's subscriptions and writes the workspace's entitlement. Returns the org id, or null if unknown. */
export async function reconcileCustomer(tx: TransactionSql, cfg: Config, stripe: StripeClient, customerId: string): Promise<string | null> {
  const [acct] = await tx<{ organization_id: string }[]>`SELECT organization_id FROM billing_accounts WHERE provider = 'stripe' AND customer_id = ${customerId}`;
  if (!acct) return null;
  const orgId = acct.organization_id;
  const subs = await stripe.listSubscriptions(customerId);
  let best: { plan: Plan; end: number | null } | null = null;
  for (const s of subs) {
    const item = s.items?.data?.[0];
    const plan = planForPrice(cfg, item?.price?.id);
    const end = item?.current_period_end ?? null;
    await tx`
      INSERT INTO subscriptions (provider, subscription_id, organization_id, customer_id, status, price_id, plan_id, current_period_end, cancel_at_period_end, reconciled_at)
      VALUES ('stripe', ${s.id}, ${orgId}, ${customerId}, ${s.status}, ${item?.price?.id ?? null}, ${plan?.id ?? null},
              ${end ? new Date(end * 1000) : null}, ${!!s.cancel_at_period_end}, now())
      ON CONFLICT (provider, subscription_id) DO UPDATE SET status = EXCLUDED.status, price_id = EXCLUDED.price_id, plan_id = EXCLUDED.plan_id,
        current_period_end = EXCLUDED.current_period_end, cancel_at_period_end = EXCLUDED.cancel_at_period_end, reconciled_at = now()`;
    if (plan && ENTITLED.has(s.status) && (!best || plan.period_units > best.plan.period_units)) best = { plan, end };
  }
  const ent = entitlementsOf(cfg, best?.plan ?? null);
  const { plan: planId, ...numbers } = ent;
  const [cur] = await tx<{ entitlement_plan: string; entitlements: object }[]>`
    SELECT entitlement_plan, entitlements FROM organizations WHERE id = ${orgId} FOR UPDATE`;
  const stored = planId === "free" ? {} : numbers;
  if (cur!.entitlement_plan !== planId || canonical(cur!.entitlements) !== canonical(stored)) {
    await tx`UPDATE organizations SET entitlement_plan = ${planId}, entitlements = ${tx.json(stored)},
               entitlement_version = entitlement_version + 1, updated_at = now() WHERE id = ${orgId}`;
    await tx`INSERT INTO audit_events (organization_id, action, resource_type, context)
             VALUES (${orgId}, 'billing.entitlement', 'organization', ${tx.json({ from: cur!.entitlement_plan, to: planId })})`;
  }
  return orgId;
}

/** Key-order-independent JSON (jsonb does not keep insertion order). */
const canonical = (o: object) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))));

/** Grants the plan's units for one paid invoice, exactly once (credit_grant is idempotent per source event). */
export async function grantForInvoice(tx: TransactionSql, cfg: Config, stripe: StripeClient, invoiceId: string): Promise<"granted" | "not_paid" | "unknown_customer" | "no_plan"> {
  const inv = await stripe.retrieveInvoice(invoiceId);
  if (inv.status !== "paid") return "not_paid";
  const [acct] = await tx<{ organization_id: string }[]>`SELECT organization_id FROM billing_accounts WHERE provider = 'stripe' AND customer_id = ${inv.customer}`;
  if (!acct) return "unknown_customer";
  const [sub] = await tx<{ plan_id: string; current_period_end: Date | null }[]>`
    SELECT plan_id, current_period_end FROM subscriptions
    WHERE organization_id = ${acct.organization_id} AND plan_id IS NOT NULL AND status IN ('active','trialing','past_due')
    ORDER BY current_period_end DESC NULLS LAST LIMIT 1`;
  const plan = cfg.billing.plans.find((p) => p.id === sub?.plan_id);
  if (!plan || !sub) return "no_plan";
  if (plan.period_units > 0) {
    const end = sub.current_period_end ?? new Date(Date.now() + 31 * 86_400_000);
    const expires = new Date(end.getTime() + cfg.billing.graceDays * 86_400_000);
    await tx`SELECT credit_grant(${acct.organization_id}, ${plan.period_units}, ${expires}, ${"stripe-" + plan.id},
                                 ${"stripe:invoice:" + inv.id}, ${`${plan.name} plan units (invoice ${inv.id})`})`;
  }
  return "granted";
}

const RECONCILE_TYPES = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.payment_failed",
  "invoice.paid",
]);

interface StripeEvent {
  id: string;
  type: string;
  livemode: boolean;
  data: { object: { id?: string; object?: string; customer?: string | null } };
}

/** Applies one stored receipt. Network calls happen inside the transaction so receipt status and effects commit together. */
async function applyEvent(tx: TransactionSql, cfg: Config, stripe: StripeClient, ev: StripeEvent): Promise<{ status: "processed" | "ignored"; orgId: string | null; note?: string }> {
  if (ev.livemode) return { status: "ignored", orgId: null, note: "live-mode event; this deployment accepts test mode only" };
  if (!RECONCILE_TYPES.has(ev.type)) return { status: "ignored", orgId: null, note: "event type not used" };
  const customer = typeof ev.data?.object?.customer === "string" ? ev.data.object.customer : null;
  if (!customer) return { status: "ignored", orgId: null, note: "no customer on event" };
  const orgId = await reconcileCustomer(tx, cfg, stripe, customer);
  if (!orgId) return { status: "ignored", orgId: null, note: "customer not created by this deployment" };
  if (ev.type === "invoice.paid" && ev.data.object.id) {
    const r = await grantForInvoice(tx, cfg, stripe, ev.data.object.id);
    if (r === "no_plan") throw new Error("paid invoice has no subscription with a configured plan price");
    return { status: "processed", orgId, note: r };
  }
  return { status: "processed", orgId };
}

export type WebhookOutcome = { status: number; body: Record<string, unknown> };

/** POST /v1/webhooks/stripe. Verify → record receipt (dedupe by event id) → apply. Failures return 500 so Stripe retries. */
export async function handleStripeWebhook(sql: Sql, cfg: Config, stripe: StripeClient, raw: Buffer, signature: string | undefined): Promise<WebhookOutcome> {
  const secret = cfg.billing.stripeWebhookSecret;
  if (!secret || !stripe.configured) return { status: 503, body: { code: "billing.not_configured" } };
  const v = verifyStripeSignature(raw, signature, secret, cfg.billing.webhookToleranceSeconds);
  if (v !== "ok") return { status: 400, body: { code: `webhook.signature_${v}` } };
  let ev: StripeEvent;
  try {
    ev = JSON.parse(raw.toString("utf8"));
  } catch {
    return { status: 400, body: { code: "webhook.invalid_json" } };
  }
  if (typeof ev.id !== "string" || typeof ev.type !== "string") return { status: 400, body: { code: "webhook.invalid_event" } };
  const hash = createHash("sha256").update(raw).digest("hex");
  await sql`INSERT INTO webhook_receipts (provider, event_id, event_type, payload_hash, payload, livemode, status)
            VALUES ('stripe', ${ev.id}, ${ev.type}, ${hash}, ${sql.json(ev as never)}, ${!!ev.livemode}, 'received')
            ON CONFLICT (provider, event_id) DO NOTHING`;
  return processReceipt(sql, cfg, stripe, ev.id, hash);
}

/** Processes a stored receipt if it is not finished yet. Also used by the integrations worker to retry failures. */
export async function processReceipt(sql: Sql, cfg: Config, stripe: StripeClient, eventId: string, expectHash?: string): Promise<WebhookOutcome> {
  try {
    return await sql.begin(async (tx) => {
      const [r] = await tx<{ status: string; payload_hash: string; payload: StripeEvent }[]>`
        SELECT status, payload_hash, payload FROM webhook_receipts WHERE provider = 'stripe' AND event_id = ${eventId} FOR UPDATE SKIP LOCKED`;
      if (!r) return { status: 202, body: { received: true, note: "being processed by another delivery" } };
      if (expectHash && r.payload_hash !== expectHash) return { status: 400, body: { code: "webhook.payload_mismatch" } };
      if (r.status === "processed" || r.status === "ignored") return { status: 200, body: { received: true, duplicate: true } };
      const out = await applyEvent(tx, cfg, stripe, r.payload);
      await tx`UPDATE webhook_receipts SET status = ${out.status}, organization_id = ${out.orgId}, error = ${out.note ?? null},
                 attempts = attempts + 1, processed_at = now() WHERE provider = 'stripe' AND event_id = ${eventId}`;
      return { status: 200, body: { received: true, status: out.status } };
    });
  } catch (e) {
    await sql`UPDATE webhook_receipts SET status = 'failed', attempts = attempts + 1, error = ${String((e as Error).message).slice(0, 500)}
              WHERE provider = 'stripe' AND event_id = ${eventId} AND status IN ('received','failed')`;
    return { status: 500, body: { code: "webhook.processing_failed" } };
  }
}

/** Periodic provider-state reconciliation for every known customer (integrations worker; also `pnpm billing:reconcile`). */
export async function reconcileAll(sql: Sql, cfg: Config, stripe: StripeClient): Promise<{ customers: number; failed: number; receipts_retried: number }> {
  const out = { customers: 0, failed: 0, receipts_retried: 0 };
  if (!stripe.configured) return out;
  const accts = await sql<{ customer_id: string }[]>`SELECT customer_id FROM billing_accounts WHERE provider = 'stripe'`;
  for (const a of accts) {
    try {
      await sql.begin((tx) => reconcileCustomer(tx, cfg, stripe, a.customer_id));
      out.customers++;
    } catch {
      out.failed++;
    }
  }
  const stuck = await sql<{ event_id: string }[]>`
    SELECT event_id FROM webhook_receipts WHERE provider = 'stripe' AND status IN ('received','failed') AND attempts < 10
      AND received_at < now() - interval '2 minutes' ORDER BY received_at LIMIT 100`;
  for (const r of stuck) {
    await processReceipt(sql, cfg, stripe, r.event_id);
    out.receipts_retried++;
  }
  return out;
}
