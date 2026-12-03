# Developer API

Scripts and other services can use a workspace through the same HTTP API the web app uses, authenticated with an
**API key**. The full reference is the generated [openapi.json](openapi.json). Every operation that accepts a key lists
the scope it needs in `x-api-key-scope`.

Supported domain (what this module does and does not do):

| | |
|---|---|
| Can | upload sources, create and read projects, read transcripts and clips, edit clips, create and download exports, manage Recipes and Brand Kits, read usage |
| Cannot | sign in, read or change members, billing, workspace settings, publishing/YouTube, or API keys |
| Not built yet | OAuth apps for third parties, per-endpoint scopes, outbound webhooks (next M9 module), SDKs |

## Keys

An owner or admin creates keys in **Settings → API keys**, or with `POST /v1/api-keys` from a signed-in session.

- **The key is shown once.** It looks like `ulx_<12 characters>_<43 characters>`. The server keeps only the first part
  (to find the key) and a SHA-256 hash of the second. Nobody can recover a lost key: revoke it and create another.
- **Access:** `read` (read-only) or `write` (read and change). A key never has more power than the member who created it:
  its effective role is the lower of its access and the creator's current role. If the creator is demoted, the key is
  narrowed; if the creator leaves the workspace, the key stops working.
- **Workspace:** a key belongs to one workspace. `x-ulixes-org` is optional with a key and must match when sent.
- **Expiry:** 30, 90 or 365 days, or never. Revocation takes effect on the next request.
- At most 20 active keys per workspace.

Treat a key like a password. The repository's `pnpm secrets:scan` (part of `pnpm check`) refuses commits that contain
one.

## Making requests

```
GET /api/v1/projects HTTP/1.1
Host: your-ulixesclip-host
Authorization: Bearer ulx_abcdefghijkl_...
```

- No cookie and no `x-ulixes-csrf` header are needed. A request that has an `Authorization: Bearer` header is
  authenticated by the key alone: a browser cookie on the same request is ignored.
- Creating things (`POST /v1/uploads`, `/v1/projects`, `/v1/clips/{id}/exports`, `/v1/recipes`, ...) requires an
  `Idempotency-Key` header, 8–128 characters of `[A-Za-z0-9_-]`. Retrying with the same key and the same body returns
  the original response; the same key with a different body is `409`. Keys made by the same member share one
  idempotency namespace in a workspace.
- Uploads: create the upload, then `PUT` each part to the signed URL the API returns (no `Authorization` needed there),
  then `POST /v1/uploads/{id}/complete`. Downloads (`downloads.mp4.url` on an export) are signed, expiring URLs.
- Edits use compare-and-swap: send `base_revision`; a stale one is `409` with the current revision in `details`.

## Quotas

Each key has a per-minute request limit (default 120, settable 1–6000 at creation). The window is the calendar minute
and is shared by every API server process. Every response to a key request carries:

| Header | Meaning |
|---|---|
| `x-ratelimit-limit` | requests allowed per minute |
| `x-ratelimit-remaining` | left in this minute |
| `x-ratelimit-reset` | Unix time when the window resets |

Over the limit the answer is `429 api_key.rate_limited` with `Retry-After` (seconds). Refused requests count towards the
limit. Processing units (credits) and plan limits apply to key requests exactly as to the web app.

## Errors

All errors use one body: `{ "code", "message", "retryable", "request_id", "details" }`. Key-specific codes:

| Status | Code | Meaning |
|---|---|---|
| 401 | `api_key.invalid` | malformed, unknown, wrong secret, revoked, expired, or the creator left the workspace |
| 403 | `api_key.route_not_allowed` | this endpoint never accepts keys |
| 403 | `api_key.insufficient_scope` | needs `write` |
| 403 | `auth.forbidden` | the creator's current role does not allow it |
| 404 | `org.not_found` / `not_found` | another workspace, or nothing there (indistinguishable by design) |
| 429 | `api_key.rate_limited` | over the per-minute quota |

## Request log

Settings → API keys → **Requests** shows the last requests made with a key: time, method, route pattern
(`/v1/projects/:id`, never the concrete URL), status, error code and duration. Refused requests are included. Bodies,
query strings, IP addresses and the key itself are never recorded. Entries are kept 30 days. Admins can also read it with
`GET /v1/api-keys/{id}/requests?limit=50&before=<id>`.

## Example (Node 22+)

```js
const KEY = process.env.ULIXES_API_KEY;
const base = "http://localhost:3000/api";
const call = async (method, path, body, extra = {}) => {
  const r = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(body ? { "content-type": "application/json" } : {}), ...extra },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${(await r.json()).code}`);
  return r.json();
};
const { items } = await call("GET", "/v1/projects");
console.log(items.map((p) => `${p.title}: ${p.state}`));
```

A complete upload → project → export journey using only a key is in `scripts/e2e-m9.mjs`.
