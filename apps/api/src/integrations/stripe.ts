import { createHmac, timingSafeEqual } from "node:crypto";
import type { BillingConfig } from "../config.js";

/**
 * Minimal Stripe REST client over fetch (form-encoded requests, pinned Stripe-Version), limited to the calls this app
 * makes. Contracts checked against docs.stripe.com on 2026-12-03 (docs/DECISIONS.md D-032).
 */
export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly status: number,
    readonly code: string,
    message: string,
    /** True when the provider may not have received the request or may have applied it (network error, timeout, 5xx). */
    readonly uncertain = false,
  ) {
    super(message);
  }
}

export interface StripeSubscription {
  id: string;
  customer: string;
  status: string;
  cancel_at_period_end?: boolean;
  items: { data: Array<{ price: { id: string }; current_period_end?: number }> };
}
export interface StripeInvoice {
  id: string;
  customer: string;
  status: string;
  livemode: boolean;
}

function form(params: Record<string, string | number | boolean | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.append(k, String(v));
  return u.toString();
}

export class StripeClient {
  constructor(private readonly cfg: BillingConfig) {}

  get configured(): boolean {
    return !!this.cfg.stripeSecretKey;
  }

  private async call<T>(method: "GET" | "POST", path: string, params: Record<string, string | number | boolean | undefined> = {}, idempotencyKey?: string): Promise<T> {
    if (!this.cfg.stripeSecretKey) throw new ProviderError("stripe", 503, "billing.not_configured", "Billing is not configured.");
    const qs = method === "GET" ? `?${form(params)}` : "";
    let res: Response;
    try {
      res = await fetch(`${this.cfg.stripeApiBase}${path}${qs}`, {
        method,
        headers: {
          authorization: `Bearer ${this.cfg.stripeSecretKey}`,
          "stripe-version": this.cfg.stripeApiVersion,
          ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        },
        body: method === "POST" ? form(params) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new ProviderError("stripe", 503, "billing.unreachable", "The billing provider could not be reached.", true);
    }
    const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (!res.ok) {
      throw new ProviderError("stripe", res.status >= 500 ? 503 : 502, `stripe.${data?.error?.code ?? res.status}`, "The billing provider rejected the request.", res.status >= 500);
    }
    return data as T;
  }

  createCustomer(orgId: string, name: string, email: string | undefined) {
    // Idempotency key: a retried creation for the same workspace returns the same customer.
    return this.call<{ id: string; livemode: boolean }>("POST", "/v1/customers", { name, email, "metadata[organization_id]": orgId }, `customer:${orgId}`);
  }

  createCheckoutSession(p: { customer: string; orgId: string; priceId: string; successUrl: string; cancelUrl: string }) {
    return this.call<{ id: string; url: string }>("POST", "/v1/checkout/sessions", {
      mode: "subscription",
      customer: p.customer,
      client_reference_id: p.orgId,
      "metadata[organization_id]": p.orgId,
      "line_items[0][price]": p.priceId,
      "line_items[0][quantity]": 1,
      success_url: p.successUrl,
      cancel_url: p.cancelUrl,
    });
  }

  createPortalSession(customer: string, returnUrl: string) {
    return this.call<{ url: string }>("POST", "/v1/billing_portal/sessions", { customer, return_url: returnUrl });
  }

  async listSubscriptions(customer: string): Promise<StripeSubscription[]> {
    const r = await this.call<{ data: StripeSubscription[] }>("GET", "/v1/subscriptions", { customer, status: "all", limit: 100 });
    return r.data;
  }

  retrieveInvoice(id: string) {
    return this.call<StripeInvoice>("GET", `/v1/invoices/${encodeURIComponent(id)}`);
  }
}

/**
 * Manual verification of the `Stripe-Signature` header (docs.stripe.com/webhooks#verify-manually):
 * signed payload = `${t}.${rawBody}`, HMAC-SHA256 with the endpoint secret, constant-time compare against every `v1`
 * (several appear while a secret is rolled), other schemes ignored, timestamp within the tolerance.
 */
export function verifyStripeSignature(rawBody: Buffer, header: string | undefined, secret: string, toleranceSeconds: number, nowSeconds = Date.now() / 1000): "ok" | "malformed" | "mismatch" | "stale" {
  if (!header) return "malformed";
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) t = Number(v);
    else if (k === "v1" && /^[0-9a-f]{64}$/i.test(v)) v1.push(v.toLowerCase());
  }
  if (t === null || v1.length === 0) return "malformed";
  const expected = createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest();
  const match = v1.some((s) => {
    const got = Buffer.from(s, "hex");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!match) return "mismatch";
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return "stale";
  return "ok";
}

/** For tests and local tooling: the header Stripe would send for this body. */
export function signStripePayload(rawBody: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex")}`;
}
