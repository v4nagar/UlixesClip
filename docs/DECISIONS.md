# Decisions

Deviations from [SPEC.md](SPEC.md) defaults and other significant choices. Newest last.

## D-001 — Product name: UlixesClip (2026-12-03)
The spec's working name is "ClipStudio"; the repository folder is `UlixesClip`, so code uses `ulixes`/`@ulixes/*`.
Check name availability before launch. **Consequence:** rename is a search/replace on package scope.

## D-002 — Lighter local stack for the development machine (2026-12-03)
**Context.** Dev machine: Intel i5-6300U (2C/4T), 16 GB RAM, ~15 GB free disk, no GPU, no Docker, no admin-installed PostgreSQL.
Running Postgres + Temporal + MinIO + API + web + workers in Docker Compose is impractical here.

**Decision.** Keep the spec's architecture boundaries but substitute local equivalents:

| Spec default | Now | Path back to spec |
|---|---|---|
| PostgreSQL in Compose | `embedded-postgres` dev server (`pnpm dev:db`), real PostgreSQL 17 binaries | Point `DATABASE_URL` at any Postgres; nothing is embedded-specific |
| Temporal | Durable job table in Postgres (`jobs` + `outbox_events`, `FOR UPDATE SKIP LOCKED`, heartbeats, bounded retries) | Job/outbox rows already carry stable operation IDs; an outbox dispatcher can start Temporal workflows with the same IDs |
| MinIO / S3 | `STORAGE_DRIVER=local` behind the same storage interface (signed, expiring URLs served by the API) | `STORAGE_DRIVER=s3` |
| GPU ASR | faster-whisper `small`/`base`, CPU int8 | `ASR_DEVICE=cuda` |

**Consequences.** Spec rule "Redis/Postgres is not the authoritative job DB" does not apply to Postgres used transactionally — jobs
are created in the same transaction as the resource and outbox, which is the property the spec requires. Temporal's workflow history
and replay are not available; recovery relies on idempotent activities + heartbeats. Affected tests: JOB-01, DELETE-01, UPLOAD-01.
Revisit before Level B production readiness (M8).

## D-003 — Migrations: plain SQL + small runner, `postgres` (porsager) client (2026-12-03)
Versioned `infra/migrations/NNNN_name.sql`, applied in transactions under an advisory lock, checksummed (modified applied files are rejected).
bigint columns are parsed to JS numbers only when safe integers, else the query throws (spec §5 precision rule).

## D-004 — Canonical schemas are JSON Schema 2020-12 in `packages/contracts/schemas` (2026-12-03)
TypeScript types are generated (`pnpm gen`); Python validates against the same files at runtime (`jsonschema` + `referencing`).
Cross-field rules JSON Schema cannot express live in `validateComposition` (TS) and `validate_composition` (Python), both tested
against the shared vectors in `packages/contracts/fixtures/`. `minItems` is not reflected in generated TS types (runtime-enforced).

## D-005 — Composition v1 scope (2026-12-03)
`overlays` must be empty (`maxItems: 0`), crop `mode` is `manual|auto` (fit fallback = no track), one crop track per span.
`caption.set_enabled` operation added alongside the spec's operation list. Remove-interval splits spans; the right piece gets id `<id>-sN`.

## D-007 — First-party email/password sessions (M1, 2026-12-03)
scrypt password hashes, opaque random session tokens stored only as SHA-256, httpOnly SameSite=Lax cookie (Secure in production).
CSRF: every non-GET request must carry `x-ulixes-csrf: 1` (a custom header needs a CORS preflight we never grant) and a matching
Origin when present; checked in `onRequest`, before body validation. The active workspace is the `x-ulixes-org` header and is
honoured only after a membership lookup from the authenticated user; non-members get the same 404 as a missing workspace.
An external identity provider can be added later behind `users.password_hash IS NULL`.

## D-008 — Browser reaches the API through the web app's `/api` proxy (M1, 2026-12-03)
Next.js rewrites `/api/*` to the API, so cookies are first-party, no CORS is enabled, and signed upload/playback URLs use the
browser-visible origin (`PUBLIC_API_BASE`). Upload parts default to 8 MiB to stay well below proxy body limits.

## D-009 — Job progress via polling, not SSE (M1, 2026-12-03)
Spec allows "SSE with replay cursor, or equivalent documented polling". `GET /v1/projects/:id/events?after=<cursor>` returns outbox
events (monotonic `outbox_events.id` is the cursor). SSE can be layered on the same table later.

## D-010 — Media derivatives in M1 (2026-12-03)
`asset.probe` re-hashes stored bytes, runs ffprobe, decodes the first 10 s, then builds a 480p H.264/AAC faststart proxy
(`-fps_mode passthrough`, rotation applied) and a thumbnail. Mono ASR audio and waveform move to M2 where they are consumed.
Credit reservation at project creation is deferred to M6 (no credit grants exist yet); projects are not billed.

## D-006 — Credit rounding follows the spec, not the starter pack (2026-12-03)
Starter `pipeline.py` floored minutes (copying a competitor's web behaviour). Spec §11 policy is used: `max(1, ceil(duration_us / 60_000_000))`.
