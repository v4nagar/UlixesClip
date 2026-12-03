import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateOpenapi, OPENAPI_FILE } from "../../src/openapi-build.js";

describe("generated OpenAPI", () => {
  it("docs/openapi.json matches the route table (run pnpm openapi after changing a route)", async () => {
    const text = await generateOpenapi();
    expect(readFileSync(OPENAPI_FILE, "utf8").replace(/\r\n/g, "\n")).toBe(text);
  });
  it("every path parameter is declared, workspace routes require the org header, mutations require CSRF", async () => {
    const doc = JSON.parse(await generateOpenapi()) as { paths: Record<string, Record<string, { parameters?: Array<{ name?: string; in?: string; $ref?: string }>; security: unknown[]; "x-min-role"?: string }>> };
    let ops = 0;
    for (const [path, methods] of Object.entries(doc.paths))
      for (const [method, op] of Object.entries(methods)) {
        ops++;
        const params = op.parameters ?? [];
        for (const m of path.matchAll(/\{([^}]+)\}/g)) expect(params.some((p) => p.in === "path" && p.name === m[1]), `${method} ${path} ${m[1]}`).toBe(true);
        if (op["x-min-role"]) expect(params.some((p) => /#\/components\/parameters\/Org(Optional)?$/.test(p.$ref ?? "")), `${method} ${path}`).toBe(true);
        if (method !== "get" && op.security.length && !path.startsWith("/v1/webhooks/")) expect(params.some((p) => /#\/components\/parameters\/Csrf(Session)?$/.test(p.$ref ?? "")), `${method} ${path}`).toBe(true);
      }
    expect(ops).toBeGreaterThan(60);
  });
});

describe("API key documentation", () => {
  it("advertises key scopes only on allowlisted workspace routes, never on account, member, billing, publishing or key routes", async () => {
    const doc = JSON.parse(await generateOpenapi()) as { paths: Record<string, Record<string, { "x-api-key-scope"?: string; security: Array<Record<string, unknown>> }>> };
    const scoped = (p: string, m: string) => doc.paths[p]?.[m]?.["x-api-key-scope"];
    expect(scoped("/v1/projects", "get")).toBe("read");
    expect(scoped("/v1/projects", "post")).toBe("write");
    expect(scoped("/v1/clips/{id}/exports", "post")).toBe("write");
    for (const [path, methods] of Object.entries(doc.paths))
      for (const [m, op] of Object.entries(methods)) {
        if (/^\/v1\/(api-keys|me|auth|orgs|billing|social|publish-tasks|webhooks)/.test(path)) expect(op["x-api-key-scope"], `${m} ${path}`).toBeUndefined();
        expect(!!op.security.some((s) => "apiKey" in s), `${m} ${path}`).toBe(!!op["x-api-key-scope"]);
      }
  });
});
