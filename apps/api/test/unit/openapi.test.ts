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
        if (op["x-min-role"]) expect(params.some((p) => p.$ref === "#/components/parameters/Org"), `${method} ${path}`).toBe(true);
        if (method !== "get" && op.security.length && !path.startsWith("/v1/webhooks/")) expect(params.some((p) => p.$ref === "#/components/parameters/Csrf"), `${method} ${path}`).toBe(true);
      }
    expect(ops).toBeGreaterThan(60);
  });
});
