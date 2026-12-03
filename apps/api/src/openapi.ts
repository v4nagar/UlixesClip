/**
 * OpenAPI 3.1 document generated from the running route table (spec §17: generated OpenAPI). Request shapes come from
 * the same JSON Schemas Fastify validates with, so the document cannot drift from what the server accepts;
 * `pnpm openapi` writes docs/openapi.json and a test fails when the committed file is out of date.
 * Response bodies are not schema-validated by the server, so they are described by status code and the shared error
 * envelope only.
 */
import { keyRouteAllowed } from "./apikeys.js";
import type { RouteAccess } from "./auth.js";

type JsonSchema = Record<string, unknown>;
export interface RouteInfo {
  method: string;
  url: string;
  schema?: { body?: JsonSchema; params?: JsonSchema; querystring?: JsonSchema; query?: JsonSchema; headers?: JsonSchema };
  access: RouteAccess | null;
}

const ERROR = { $ref: "#/components/schemas/Error" };
const errorResponse = (description: string) => ({ description, content: { "application/json": { schema: ERROR } } });

function tagOf(url: string): string {
  if (!url.startsWith("/v1/")) return url.startsWith("/storage/") ? "storage" : "operations";
  const seg = url.split("/")[2] ?? "";
  if (seg === "webhooks") return "billing";
  if (seg === "social" || seg === "publish-tasks") return "publishing";
  return seg.replace(/-/g, "_");
}

function parameters(schema: JsonSchema | undefined, where: "path" | "query"): unknown[] {
  if (!schema || typeof schema.properties !== "object") return [];
  const required = new Set((schema.required as string[] | undefined) ?? []);
  return Object.entries(schema.properties as Record<string, JsonSchema>).map(([name, s]) => ({ name, in: where, required: where === "path" || required.has(name), schema: s }));
}

export function openapi(routes: RouteInfo[], version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const sorted = [...routes].filter((r) => r.method !== "OPTIONS").sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
  for (const r of sorted) {
    const path = r.url.replace(/:([A-Za-z_]+)/g, "{$1}");
    const method = r.method.toLowerCase();
    const mutating = !["get", "head"].includes(method);
    const params: unknown[] = [...parameters(r.schema?.params, "path"), ...parameters(r.schema?.querystring ?? r.schema?.query, "query")];
    for (const m of path.matchAll(/\{([A-Za-z_]+)\}/g)) if (!params.some((p) => (p as { name: string; in: string }).name === m[1] && (p as { in: string }).in === "path")) params.unshift({ name: m[1], in: "path", required: true, schema: { type: "string" } });
    const minRole = r.access?.minRole ?? "viewer";
    // API keys reach allowlisted workspace routes up to the editor role (read → viewer, write → editor).
    const keyScope = r.access?.org && keyRouteAllowed(r.url) ? (minRole === "viewer" ? "read" : minRole === "editor" ? "write" : null) : null;
    if (r.access?.org) params.push({ $ref: keyScope ? "#/components/parameters/OrgOptional" : "#/components/parameters/Org" });
    const cookieAuth = !!r.access && !r.url.startsWith("/v1/webhooks/");
    if (mutating && cookieAuth) params.push({ $ref: keyScope ? "#/components/parameters/CsrfSession" : "#/components/parameters/Csrf" });
    const op: Record<string, unknown> = {
      operationId: `${method}${path.replace(/\{([^}]+)\}/g, "By_$1").replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ""))}`,
      tags: [tagOf(r.url)],
      ...(r.access ? { security: keyScope ? [{ session: [] }, { apiKey: [] }] : [{ session: [] }] } : { security: [] }),
      ...(r.access?.org ? { "x-min-role": minRole } : {}),
      ...(keyScope ? { "x-api-key-scope": keyScope } : {}),
      ...(params.length ? { parameters: params } : {}),
      ...(r.schema?.body ? { requestBody: { required: true, content: { "application/json": { schema: r.schema.body } } } } : {}),
      responses: {
        "200": { description: "Success (2xx; creation endpoints answer 201 or 202)." },
        "400": errorResponse("Invalid request (code says which rule failed)."),
        ...(r.access ? { "401": errorResponse("Not signed in.") } : {}),
        ...(keyScope ? { "429": errorResponse("API key over its per-minute quota (Retry-After, x-ratelimit-* headers).") } : {}),
      ...(r.access?.org ? { "403": errorResponse("Role too low for this action."), "404": errorResponse("Not found, or not in this workspace (indistinguishable by design).") } : {}),
        ...(mutating ? { "409": errorResponse("Conflict: stale revision, idempotency key reused with a different body, or state changed.") } : {}),
      },
    };
    (paths[path] ??= {})[method] = op;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "UlixesClip API",
      version,
      description:
        "Generated from the server's route table by `pnpm openapi`. Browsers call it through the web app at /api (same origin). Session: cookie set by POST /v1/auth/signup or /v1/auth/login. Every state-changing cookie request needs the x-ulixes-csrf header; workspace routes need x-ulixes-org. Errors use one envelope.",
    },
    servers: [{ url: "/api", description: "through the web app (browsers)" }],
    components: {
      securitySchemes: {
        session: { type: "apiKey", in: "cookie", name: "uc_session" },
        apiKey: { type: "http", scheme: "bearer", bearerFormat: "ulx_<prefix>_<secret>", description: "Workspace API key (docs/developer-api.md). Operations list the scope they need in x-api-key-scope; others refuse keys." },
      },
      parameters: {
        Org: { name: "x-ulixes-org", in: "header", required: true, description: "Active workspace id; membership is checked on every request.", schema: { type: "string", format: "uuid" } },
        OrgOptional: { name: "x-ulixes-org", in: "header", required: false, description: "Required with a session cookie. With an API key it defaults to the key's workspace and must match it when sent.", schema: { type: "string", format: "uuid" } },
        CsrfSession: { name: "x-ulixes-csrf", in: "header", required: false, description: "Required (value 1) with a session cookie; not used with an API key.", schema: { type: "string", const: "1" } },
        Csrf: { name: "x-ulixes-csrf", in: "header", required: true, description: "Must be 1. A custom header cannot be sent cross-site without a CORS preflight, which is never granted; a present Origin must equal APP_ORIGIN.", schema: { type: "string", const: "1" } },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["code", "message", "retryable", "request_id"],
          properties: {
            code: { type: "string", examples: ["clip.revision_conflict"] },
            message: { type: "string", description: "Safe to show to a person." },
            retryable: { type: "boolean" },
            request_id: { type: "string" },
            details: { type: "object" },
          },
        },
      },
    },
    paths,
  };
}
