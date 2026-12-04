import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { open, seal } from "../../src/integrations/seal.js";
import { signStripePayload, verifyStripeSignature } from "../../src/integrations/stripe.js";
import { localToUtc } from "../../src/integrations/time.js";

describe("Stripe signature verification", () => {
  const secret = "whsec_unit";
  const raw = '{"id":"evt_1","type":"invoice.paid"}';
  const now = 1_800_000_000;

  it("accepts a correct v1 and rejects a changed body, a wrong secret or a missing header", () => {
    const h = signStripePayload(raw, secret, now);
    expect(verifyStripeSignature(Buffer.from(raw), h, secret, 300, now)).toBe("ok");
    expect(verifyStripeSignature(Buffer.from(raw + " "), h, secret, 300, now)).toBe("mismatch");
    expect(verifyStripeSignature(Buffer.from(raw), h, "whsec_other", 300, now)).toBe("mismatch");
    expect(verifyStripeSignature(Buffer.from(raw), undefined, secret, 300, now)).toBe("malformed");
    expect(verifyStripeSignature(Buffer.from(raw), "v1=abc", secret, 300, now)).toBe("malformed");
  });

  it("enforces the tolerance in both directions and ignores v0", () => {
    const old = signStripePayload(raw, secret, now - 301);
    expect(verifyStripeSignature(Buffer.from(raw), old, secret, 300, now)).toBe("stale");
    const future = signStripePayload(raw, secret, now + 301);
    expect(verifyStripeSignature(Buffer.from(raw), future, secret, 300, now)).toBe("stale");
    const v1 = signStripePayload(raw, secret, now).split(",v1=")[1]!;
    expect(verifyStripeSignature(Buffer.from(raw), `t=${now},v0=${v1}`, secret, 300, now)).not.toBe("ok");
    expect(verifyStripeSignature(Buffer.from(raw), `t=${now},v1=${"0".repeat(64)},v1=${v1}`, secret, 300, now)).toBe("ok");
  });
});

describe("localToUtc (daylight saving)", () => {
  it("converts ordinary times", () => {
    expect(localToUtc("2027-06-01T09:00", "Asia/Kolkata")).toEqual({ ok: true, utc: new Date("2027-06-01T03:30:00Z") });
    expect(localToUtc("2027-01-15T12:00", "Europe/London")).toEqual({ ok: true, utc: new Date("2027-01-15T12:00:00Z") });
  });
  it("reports a time skipped by spring-forward as nonexistent", () => {
    expect(localToUtc("2027-03-14T02:30", "America/New_York")).toEqual({ ok: false, reason: "nonexistent" });
    expect(localToUtc("2027-03-28T02:30", "Europe/Berlin")).toEqual({ ok: false, reason: "nonexistent" });
  });
  it("reports a repeated fall-back time as ambiguous and resolves it with a fold", () => {
    const r = localToUtc("2027-11-07T01:30", "America/New_York");
    expect(r).toEqual({ ok: false, reason: "ambiguous", candidates: [new Date("2027-11-07T05:30:00Z"), new Date("2027-11-07T06:30:00Z")] });
    expect(localToUtc("2027-11-07T01:30", "America/New_York", "earlier")).toEqual({ ok: true, utc: new Date("2027-11-07T05:30:00Z") });
    expect(localToUtc("2027-11-07T01:30", "America/New_York", "later")).toEqual({ ok: true, utc: new Date("2027-11-07T06:30:00Z") });
  });
  it("rejects bad input", () => {
    expect(localToUtc("2027-02-30T10:00", "UTC")).toEqual({ ok: false, reason: "format" });
    expect(localToUtc("2027-02-01 10:00", "UTC")).toEqual({ ok: false, reason: "format" });
    expect(localToUtc("2027-02-01T10:00", "Mars/Olympus")).toEqual({ ok: false, reason: "zone" });
  });
});

describe("token sealing", () => {
  const k = { id: "k1", key: randomBytes(32) };
  it("round-trips and is bound to its associated data and key", () => {
    const s = seal(k, "1//refresh", "social_account:o:1");
    expect(s.startsWith("k1.")).toBe(true);
    expect(s).not.toContain("refresh");
    expect(open(k, s, "social_account:o:1")).toBe("1//refresh");
    expect(() => open(k, s, "social_account:o:2")).toThrow();
    expect(() => open({ id: "k1", key: randomBytes(32) }, s, "social_account:o:1")).toThrow();
    expect(() => open({ id: "k2", key: k.key }, s, "social_account:o:1")).toThrow();
  });
});

describe("billing config safety", () => {
  const base = { DATABASE_URL: "postgres://x/test", NODE_ENV: "development" };
  it("refuses live Stripe keys outside an explicitly approved production setup", () => {
    expect(() => loadConfig({ ...base, STRIPE_SECRET_KEY: "sk_live_abc" })).toThrow(/live key/);
    expect(() => loadConfig({ ...base, STRIPE_SECRET_KEY: "rk_live_abc" })).toThrow(/live key/);
    expect(() => loadConfig({ ...base, STRIPE_SECRET_KEY: "sk_test_abc" })).not.toThrow();
  });
  it("requires a 32-byte token key", () => {
    expect(() => loadConfig({ ...base, TOKEN_ENCRYPTION_KEY: randomBytes(16).toString("base64") })).toThrow(/32 random bytes/);
  });
});
