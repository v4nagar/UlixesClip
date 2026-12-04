# Outbound webhooks

Implemented on 2026-12-04 as M9 module 2. External delivery and browser acceptance remain pending.

## Setup after configuration

1. Set the existing `TOKEN_ENCRYPTION_KEY` (32 random bytes, base64) on both API and integrations worker. No Stripe, Google or model credentials are needed for this module. Keep the key with your backup; changing it without migrating encrypted records prevents existing secrets from opening.
2. Apply migrations with `pnpm db:migrate`, then run API, web, and `pnpm dev:integrations` (or their production commands).
3. As a workspace owner/admin, open **Settings → Webhooks**, select events and create an endpoint. Save the signing secret immediately; it is returned only at creation.
4. Finish a project/export and inspect Delivery history. Retry a FAILED delivery after fixing the receiver. Disable an endpoint to cancel queued work. A request already in flight may still reach the receiver.

Without the encryption key, listing and disabling endpoints remain available, creation returns `503 webhook.not_configured`, and the worker does not attempt delivery. The implementation did not change `.env`.

## Events and API

Events: `project.ready`, `project.failed`, `project.canceled`, `export.ready`, `export.failed`, `export.canceled`.
Only events after endpoint creation are delivered. Database triggers write deliveries in the same transaction as the state transition, including changes made by the Python worker. Rewriting an unchanged state creates no event. A later transition back into a terminal state is a new event.

```json
{
  "id": "event-uuid",
  "type": "export.ready",
  "version": 1,
  "occurred_at": "2026-12-04T00:00:00Z",
  "organization_id": "workspace-uuid",
  "data": { "id": "export-uuid", "state": "READY" }
}
```

Payloads contain resource IDs and state, never transcripts, signed download URLs, provider errors or storage keys. Fetch details using a scoped Developer API key.

All management routes require an owner/admin browser session and workspace header; mutations require CSRF. Developer API keys cannot manage webhooks.

| Route | Behavior |
|---|---|
| `GET /v1/webhooks` | Configuration availability, supported events, latest 200 endpoints |
| `POST /v1/webhooks` | `{url, events}`; returns endpoint and one-time secret; at most 20 active per workspace |
| `POST /v1/webhooks/:id/disable` | Permanently disable; cancels pending deliveries |
| `GET /v1/webhooks/:id/deliveries` | Latest 100 deliveries with status, attempt count and sanitized failure code |
| `POST /v1/webhook-deliveries/:id/retry` | Requeue a FAILED delivery on an active endpoint; preserves event/delivery IDs and body; resets attempt budget |

For a new destination or secret, create a replacement endpoint and disable the old one. No edit/rotation endpoint is provided yet.

## Receiver contract

Headers: `x-ulixes-event-id`, `x-ulixes-delivery-id`, `x-ulixes-signature`.
The signature is `t=<unix-seconds>,v1=<hex-HMAC-SHA256>`, computed with the signing secret over the UTF-8 bytes of `<timestamp>.<exact raw request body>`. Do not parse and reserialize JSON before verifying. Reject timestamps more than 300 seconds from the receiver clock in either direction and compare signatures in constant time. A reference verifier is exported from `backend/api/src/integrations/webhook-http.ts`.

After verification, atomically deduplicate `body.id` and persist/enqueue the work before returning 2xx. A valid signature alone does not stop replays inside the timestamp window. Deduplicate by `(endpoint, event_id)` if deliberately using more than one subscription endpoint. Retries have the same event ID, delivery ID and raw body, with a signature timestamp generated per attempt. Arrival order is not guaranteed. Consult the API for current resource state.

2xx succeeds. Network errors, 408, 429 and 5xx retry up to eight attempts, with waits of 30, 60, 120, 240, 480, 960 and 1920 seconds between attempts. Other HTTP responses, including redirects, fail without automatic retry. `Retry-After` is not used. An expired 60-second worker lease allows another worker to recover a delivery; a crash after sending can therefore cause duplicate delivery. Lease fencing prevents a stale worker overwriting a newer result. Exhausted lost leases become FAILED.

## Destination restrictions and limits

HTTPS port 443 only; no URL credentials, query parameters, fragments, redirects or custom authentication headers. Public IPv4 destinations only; IPv6-only receivers are unsupported. Resolve each attempt, reject private/reserved answers, and pin the checked address to the TLS socket while retaining the hostname for certificate verification. DNS has a bounded resolver timeout and HTTPS a 10-second deadline; response bodies are discarded, not logged. Node request and resolver APIs were checked against the [HTTPS documentation](https://nodejs.org/api/https.html) and [DNS documentation](https://nodejs.org/api/dns.html).

Delivery history currently stores the latest result and attempt count, not individual attempt records. Terminal history is not automatically pruned in this version. Disabled endpoints remain visible; there is no delete endpoint. No periodic webhook queue alarm or automatic notifications are provided yet. Browser acceptance and delivery to a real public HTTPS receiver must still be performed before calling the feature production verified.

## Manual acceptance pending

- Configure the encryption key; create an endpoint in Settings and save its secret.
- Complete a real project/export; verify receiver signature, IDs and visible history.
- Return 503 once, then 204; confirm retry and receiver deduplication.
- Stop the integrations worker after accepting a request, restart after lease expiry; confirm duplicate handling.
- Disable while queued; confirm cancellation. Test viewer/editor denial in the browser and mobile layout.
- Confirm production TLS connectivity and your network's outbound firewall rules.
