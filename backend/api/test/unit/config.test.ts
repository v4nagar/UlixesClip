import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { canonicalJson, requestHash } from "../../src/idempotency.js";
import { decodeCursor, encodeCursor } from "../../src/pagination.js";
import { LocalStorage } from "../../src/storage.js";

describe("config", () => {
  const base = { DATABASE_URL: "postgres://x/y" };
  it("production rejects default secrets, http origins and dev bypasses", () => {
    expect(() => loadConfig({ ...base, NODE_ENV: "production", APP_ORIGIN: "https://a.example" })).toThrow(/AUTH_SECRET/);
    const secret = "x".repeat(40);
    expect(() => loadConfig({ ...base, NODE_ENV: "production", AUTH_SECRET: secret, APP_ORIGIN: "http://a.example" })).toThrow(/https/);
    expect(() => loadConfig({ ...base, NODE_ENV: "production", AUTH_SECRET: secret, APP_ORIGIN: "https://a.example", DEV_AUTH_BYPASS: "1" })).toThrow(/bypass/);
    expect(loadConfig({ ...base, NODE_ENV: "production", AUTH_SECRET: secret, APP_ORIGIN: "https://a.example" }).env).toBe("production");
  });
  it("browser-facing URLs never use internal hosts by default", () => {
    expect(loadConfig({ ...base, APP_ORIGIN: "http://localhost:3000" }).publicApiBase).toBe("http://localhost:3000/api");
  });
});

describe("idempotency hashing", () => {
  it("is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(requestHash({ a: 1, b: 2 })).toBe(requestHash({ b: 2, a: 1 }));
  });
});

describe("cursor", () => {
  it("round trips and rejects garbage", () => {
    const c = { t: "2026-12-03 01:02:03.123456+00", id: "0d5f7f0e-1c43-4b55-9f2e-0e7c3c1f2a10" };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(() => decodeCursor("not-a-cursor")).toThrow();
  });
});

describe("signed storage URLs", () => {
  const s = new LocalStorage("/tmp/x", "secret", "http://localhost:3000/api");
  it("verify only the exact method/path/expiry", () => {
    const { url } = s.downloadUrl("orgs/a/assets/b/proxy.mp4", 60);
    const u = new URL(url);
    const exp = u.searchParams.get("exp")!;
    const sig = u.searchParams.get("sig")!;
    expect(s.verify("GET", "/storage/objects/orgs/a/assets/b/proxy.mp4", exp, sig)).toBe(true);
    expect(s.verify("PUT", "/storage/objects/orgs/a/assets/b/proxy.mp4", exp, sig)).toBe(false);
    expect(s.verify("GET", "/storage/objects/orgs/a/assets/c/proxy.mp4", exp, sig)).toBe(false);
    expect(s.verify("GET", "/storage/objects/orgs/a/assets/b/proxy.mp4", String(Number(exp) + 1), sig)).toBe(false);
  });
  it("rejects path traversal keys", () => {
    for (const k of ["../x", "orgs/../../etc", "orgs//a", "/abs"]) expect(() => s.objectPath(k)).toThrow();
  });
});
