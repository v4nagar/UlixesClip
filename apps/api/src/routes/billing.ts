import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { requireOrg } from "../auth.js";
import { AppError, notFound } from "../errors.js";
import { currentEntitlements, handleStripeWebhook } from "../integrations/billing.js";
import { StripeClient } from "../integrations/stripe.js";

/**
 * Billing (spec §11): Stripe Checkout in test mode, the customer portal for changes/cancellation, and signed webhooks.
 * Returning from Checkout grants nothing; only reconciled provider state does (handleStripeWebhook / reconcileAll).
 */
export async function billingRoutes(app: FastifyInstance, { sql, cfg }: Deps) {
  const stripe = new StripeClient(cfg.billing);
  const configured = () => stripe.configured && !!cfg.billing.stripeWebhookSecret;
  const notConfigured = () =>
    new AppError(503, "billing.not_configured", "Billing is not configured for this deployment (set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET).");

  app.get("/v1/billing", { preHandler: requireOrg(sql) }, async (req) => {
    const { orgId } = req.membership!;
    const subs = await sql`
      SELECT subscription_id, status, plan_id, current_period_end, cancel_at_period_end, reconciled_at
      FROM subscriptions WHERE organization_id = ${orgId} ORDER BY reconciled_at DESC LIMIT 10`;
    const [acct] = await sql`SELECT customer_id FROM billing_accounts WHERE organization_id = ${orgId}`;
    return {
      configured: configured(),
      mode: "test",
      plans: cfg.billing.plans.map((p) => ({
        id: p.id,
        name: p.name,
        purchasable: configured() && !!p.stripe_price_id,
        period_units: p.period_units,
        max_source_minutes: p.max_source_minutes,
        analyze_concurrency: p.analyze_concurrency,
      })),
      free: cfg.freePlan,
      entitlements: await currentEntitlements(sql, cfg, orgId),
      subscriptions: subs.map((s) => ({ ...s, subscription_id: undefined, id_suffix: String(s.subscription_id).slice(-6) })),
      has_customer: !!acct,
    };
  });

  app.post<{ Body: { plan_id: string } }>(
    "/v1/billing/checkout",
    {
      preHandler: requireOrg(sql, "owner"),
      schema: { body: { type: "object", additionalProperties: false, required: ["plan_id"], properties: { plan_id: { type: "string", maxLength: 40 } } } },
    },
    async (req) => {
      if (!configured()) throw notConfigured();
      const { orgId } = req.membership!;
      const plan = cfg.billing.plans.find((p) => p.id === req.body.plan_id);
      if (!plan) throw notFound("plan");
      if (!plan.stripe_price_id) throw new AppError(409, "billing.plan_unavailable", "This plan has no price configured.");
      const active = await sql`SELECT 1 FROM subscriptions WHERE organization_id = ${orgId} AND status IN ('active','trialing','past_due') LIMIT 1`;
      if (active.length) throw new AppError(409, "billing.already_subscribed", "This workspace already has a subscription; manage it in the billing portal.");
      const customer = await ensureCustomer(orgId, req.user!.email);
      const base = `${cfg.appOrigin}/app/settings?tab=billing`;
      const s = await stripe.createCheckoutSession({ customer, orgId, priceId: plan.stripe_price_id, successUrl: `${base}&checkout=returned`, cancelUrl: `${base}&checkout=canceled` });
      await sql`INSERT INTO audit_events (organization_id, actor_id, action, context) VALUES (${orgId}, ${req.user!.id}, 'billing.checkout', ${sql.json({ plan: plan.id })})`;
      return { url: s.url };
    },
  );

  app.post("/v1/billing/portal", { preHandler: requireOrg(sql, "owner") }, async (req) => {
    if (!configured()) throw notConfigured();
    const [acct] = await sql<{ customer_id: string }[]>`SELECT customer_id FROM billing_accounts WHERE organization_id = ${req.membership!.orgId}`;
    if (!acct) throw new AppError(409, "billing.no_customer", "This workspace has no billing account yet.");
    const s = await stripe.createPortalSession(acct.customer_id, `${cfg.appOrigin}/app/settings?tab=billing`);
    return { url: s.url };
  });

  /** One Stripe customer per workspace, created by us before Checkout so every later event maps to a workspace. */
  async function ensureCustomer(orgId: string, email: string): Promise<string> {
    const [acct] = await sql<{ customer_id: string }[]>`SELECT customer_id FROM billing_accounts WHERE organization_id = ${orgId}`;
    if (acct) return acct.customer_id;
    const [o] = await sql<{ name: string }[]>`SELECT name FROM organizations WHERE id = ${orgId}`;
    const c = await stripe.createCustomer(orgId, o!.name, email);
    if (c.livemode) throw new AppError(503, "billing.live_mode", "The billing key is a live-mode key; only test mode is allowed.");
    await sql`INSERT INTO billing_accounts (organization_id, provider, customer_id, livemode) VALUES (${orgId}, 'stripe', ${c.id}, false)
              ON CONFLICT (organization_id) DO NOTHING`;
    const [again] = await sql<{ customer_id: string }[]>`SELECT customer_id FROM billing_accounts WHERE organization_id = ${orgId}`;
    return again!.customer_id;
  }

  // Webhooks: raw body (the signature covers the exact bytes), no session, no CSRF header (exempted in csrfGuard).
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
    scope.post("/v1/webhooks/stripe", async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const sig = req.headers["stripe-signature"];
      const out = await handleStripeWebhook(sql, cfg, stripe, raw, typeof sig === "string" ? sig : undefined);
      if (out.status >= 400) req.log.warn({ code: out.body.code }, "stripe webhook rejected");
      return reply.status(out.status).send(out.body);
    });
  });
}
