# Build status

Statuses: `not_started`, `in_progress`, `blocked_external`, `verified`. Last updated 2026-12-03.

## Milestones

| Milestone | Status | Notes |
|---|---|---|
| M0 Environment and contracts | in_progress | Contracts, timing (TS+Py), migrations, real-Postgres round trip verified. Storage and job-queue round trip land with M1. |
| M1 Identity, upload, persistent projects | not_started | |
| M2 Real speech and clip suggestions | not_started | |
| M3 Previews, captions, exports | not_started | |
| M4 Reversible editor | not_started | |
| M5 Core reliability and local release | not_started | |
| M6–M8 | not_started | |

## M0 evidence (2026-12-03)

Environment: Windows 10, i5-6300U 4 threads, 16 GB RAM, no GPU. Node 24.22.1, pnpm 10.34.3, Python 3.13.7,
FFmpeg 9.1 (winget `Gyan.FFmpeg`, user scope), PostgreSQL 17 via `embedded-postgres`. See [DECISIONS.md](DECISIONS.md) D-002.

| Check | Command | Result |
|---|---|---|
| Composition / edit-op / transcript schemas (TS) | `pnpm --filter @ulixes/contracts test` | 27 passed |
| Timing vectors, composition vectors, edit operations (TS) | `pnpm --filter @ulixes/timeline test` | 70 passed |
| Same timing + composition vectors (Python) | `pnpm test:py` | 32 passed |
| Migration file checks | `pnpm --filter @ulixes/db test` | 1 passed |
| Real PostgreSQL: migrate, idempotent re-run, tenant FK, immutability, terminal-state guard, unique operation IDs | `pnpm test:db` (dev-db running) | 6 passed |
| Type build | `pnpm build` | clean |

## Acceptance test map

| ID | Status | Evidence |
|---|---|---|
| TIME-01 | verified (library) | shared vectors pass in TS and Python; end-to-end render check pending M3 |
| TIME-02 | verified (library) | reorder/repeat vectors + remove/reorder ops tests |
| EDIT-01 | in_progress | pure compare-and-swap check in `applyOperation`; transactional API test pending M4 |
| AUTH-01 | in_progress | DB rejects cross-tenant references; API test pending M1 |
| DELETE-01 | in_progress | DB trigger blocks resurrection; worker race test pending M1/M5 |
| All others | not_started | |

## Known gaps
- No HTTP API, web app, storage, auth, or workers yet.
- Generated TS types for `EditOperation` are loose for `payload`; runtime validation is authoritative.

## Next step
M1: Fastify API with session auth + memberships, local storage driver with signed multipart upload/resume,
ffprobe-based asset validation job, project list/detail/delete, Next.js login/projects/create screens.
