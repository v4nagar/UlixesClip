# Codex project work record

Entries are chronological work records with the newest first. Later entries supersede earlier remaining-work lists.

## 2026-12-04 — Independent frontend/backend hosting packages

**Owner direction:** Simplify hosting with separate files that can be built and uploaded to separate servers, without entering credentials here.

**Delivered:** Moved Next.js to `frontend`, Fastify to `backend/api`, and Python media processing to `backend/media`. Updated workspace/lockfile paths, helper scripts, existing container paths and documentation. Added `pnpm package:hosting`, which creates fresh standalone source folders with separate Dockerfiles, Compose files, environment examples and server instructions. Backend export includes shared packages, migrations and required assets; frontend export has no backend code. Actual environment files, dependencies, runtime data and caches are excluded. Prepared frontend.zip and backend.zip delivery copies under `.data/hosting`.

**Verification:** Each exported Node workspace installed independently with its frozen lockfile and passed production compilation; frontend generated all 11 pages. Relocated Python package imports from the new backend path. `pnpm check` passed: secret/fixture checks, contract generation, OpenAPI consistency, builds/typechecks, 163 TypeScript tests and 86 Python tests. Corrected a stale OpenAPI package-metadata path found during validation. ZIP integrity and required-file checks passed; no actual `.env`, node_modules, venv or Next build cache included. Database/provider integration suites were not rerun for this packaging change.

**Limits:** Docker is unavailable on this machine, so container image builds/startup and cross-server networking remain unverified. Speech models must be downloaded on the backend server. Existing data is not included in source exports. Credentials, HTTPS/reverse proxy configuration, provider sandbox acceptance and target-server smoke tests remain with the owner. No remote deployment, provider action, commit or push performed. Existing feature backlog remains unchanged.

## 2026-12-04 — Highlight reels; developer API work deferred

**Owner direction:** Skip further webhook/Developer API development and work on other pending features. Existing code is preserved. This delivery implements the next media-editing feature: manual highlight reels from one source.

**Delivered:** A reel builder in the clip editor with source playback, mark-in/out and numeric ranges, surrounding transcript and two-second context playback, ordered moment list, individual removal, reorder/sort, explicit source times, overlap/order notice, draft discard confirmation and a single undoable save. Saving uses the existing editor route and queue; no new endpoints or developer API features were added. Stale drafts are blocked in the builder, and persisted edits retain the existing compare-and-swap/reapply behavior.

**Implementation:** New typed `timeline.set_spans` operation and generated contract types. Retained IDs preserve crop keyframes sliced to the selected intervals; new ranges use fit or the existing split-screen layout. Captions, audio gain, history and immutable export snapshots reuse the working pipeline. The renderer itself did not need a change. No database migration, credentials or `.env` changes.

| Check | Result |
|---|---|
| Focused real FFmpeg reel test | PASS: green → red → green reordered/repeated moments, 90 frames, audio duration, Last → First → Last caption order and output-clock SRT |
| `pnpm check` | PASS: secret/fixture checks, generated types/OpenAPI, builds/typechecks, 163 TypeScript tests and 86 Python tests |
| Existing editor integration suite | PASS: 57 tests, including atomic reel save, idempotent replay, undo/redo, invalid-draft rejection and revision-pinned export |
| `pnpm build:web` | PASS: optimized production build and all 11 pages |
| `git diff --check` | PASS |

**Limits:** This changes the selected clip into a reel; it does not create a new clip or combine separate source videos. Manual selection only, up to 500 moments. Selecting untranscribed ranges cannot invent captions. Browser/mobile testing and human review of chronology, context, pacing and meaning remain open. Drafts are local until saved; reload/browser exit warns, while in-app navigation is not guaranteed to warn. See `highlight-reels.md` and D-044.

**Remaining non-developer-API work:** B-roll/overlays, audio cleanup, AI editing, dubbing, multimodal search, tracking, editorial export, waveform/drag trimming and Brand Kit improvements. External integration and real-media acceptance gates remain deferred. No commit, push, deployment or paid provider action was performed.

## 2026-12-04 — Split-screen layouts

**Owner direction:** Complete split-screen layouts next; continue without external credentials. This entry covers that selected feature, not the entire advanced-feature backlog.

**Delivered:** Stacked and side-by-side layouts using two independently selected regions of the same uploaded source. Editor controls include arrangement, source rectangle percentages, source preview with colored bounds, two starting presets, swap, and explicit save. Existing clip revisions provide undo/redo, conflict handling, preview freshness, and exports pinned to the requested revision. Single-view crop tracks are preserved when layouts are enabled or removed.

**Code:** Composition schema version 2 and generated types; `layout.set` operation; matching TypeScript/Python version and rectangle validation; FFmpeg crop/fit/stack compilation with one source audio track and captions on the combined canvas; renderer cache version `render-v2-layouts`; editor Layout panel. No database migration or new environment variables are needed for layouts. The earlier webhook migration remains a separate change in this working tree.

**Verification:**

| Check | Result |
|---|---|
| Focused Python layout/shared-vector tests | PASS: 47 tests |
| `pnpm check` | PASS: fixtures, generated files/OpenAPI, builds, typechecks, 161 TypeScript tests and 85 Python tests |
| `pnpm --filter @ulixes/api test:db` | PASS: 56 tests, including layout save/reload, undo/redo, invalid input and export snapshot isolation |
| `pnpm build:web` | PASS: optimized production build and all 11 pages |
| Worker database regression suite | PASS: 27 tests, including queued split-screen preview/export jobs, ASR, cancellation, crash recovery and retention; no skips reported |
| `git diff --check` | PASS |

Seven new Python layout tests render real MP4s and inspect pixel colors, caption safe areas, exact rational frame counts, audio duration, preview/export sizes, awkward half dimensions and tiny rectangles. Eight shared validation cases run in TypeScript and Python. Two timeline operation tests cover version changes, crop preservation, trim/cut/reorder and invalid edits. The API snapshot test covers persistence and history; a worker job test covers real queued rendering. The focused sandboxed pytest attempt was denied access to the existing temporary directory; approved execution outside the sandbox passed. An existing export test's expected renderer version was updated to the new version.

**Limits and deferred acceptance:** Fixed rectangles across the entire clip; one source video. No automatic speaker identification/tracking, separate-camera synchronization, per-span layouts or picture-in-picture. Browser/mobile interaction and real moving-speaker footage remain pending owner testing. Deploy API, web and media workers together; old workers ignore the new layout field. See `split-screen-layouts.md` for instructions and D-043 for the decision.

**Remaining:** B-roll, AI editing, highlight reels, audio cleanup, dubbing, multimodal search, advanced tracking, editorial export and the other gaps in `PENDING.md`. M7/M8 still require external-provider and real-media validation. `.env` unchanged; no external publishing, billing, deployment or paid model request. Changes remain uncommitted alongside the prior webhook work.

## 2026-12-04 — Pending-task review and outbound webhooks

**Owner direction:** Continue pending implementation without adding external credentials to `.env`. The owner will perform configured integration acceptance later. Keep a record suitable for manager review.

**Scope delivered:** M9 module 2, outbound webhooks. This does not mean the full pending backlog is complete. The existing Developer API remains module 1; other advanced modules remain listed in `PENDING.md`.

### Implementation

- Migration `0010_outbound_webhooks.sql`: tenant-bound endpoints and persistent deliveries; project/export terminal-state changes create deliveries in the same transaction, including changes from the Python worker.
- API management: create endpoints with a one-time signing secret, list endpoints, disable, view delivery results, and retry failed deliveries. Owner/admin authorization, CSRF, per-workspace limits and audit records are enforced. Developer API keys cannot manage endpoints.
- Integrations worker: timestamped raw-body HMAC signatures; encrypted secrets; bounded retries; leased claims, crash recovery and stale-result fencing; no duplicate claim across concurrent workers.
- Destination protection: public IPv4 HTTPS on port 443, DNS validation on every attempt, socket address pinning, no redirects, bounded network waits and no response-body logging.
- Settings → Webhooks: creation form, one-time secret display, configuration-unavailable state, endpoint disable, delivery history and retry controls. Settings tabs now wrap on narrow screens.
- Compatibility fix: narrowed the old `/v1/webhooks/*` CSRF exemption to the exact Stripe callback. Updated generated OpenAPI to document session/CSRF requirements for webhook management.
- Documentation: receiver contract and manual acceptance checklist in `outbound-webhooks.md`; updated README, feature status, decisions (D-042), build status and pending checklist.

### Verification

| Check | Result |
|---|---|
| `pnpm check` | PASS: secret scan, fixtures, generated types/OpenAPI, builds, all package typechecks, 143 TypeScript tests and 70 Python tests |
| `pnpm --filter @ulixes/api test:db` | PASS: 55 tests including 6 webhook integration scenarios, existing billing/publishing fake-provider tests, and the route-inventory tenant sweep |
| `pnpm build:web` | PASS: optimized production build and all 11 pages generated |
| Full `pnpm test:db` | PASS: 15 database tests, 55 API integration tests, 26 media-worker tests; no skips reported |
| Final OpenAPI/CSRF regression check | PASS: 3 tests after tightening the inventory assertion to include webhook management |
| `git diff --check` | PASS |

New webhook coverage: six unit tests (including pinned HTTPS transport using a mock socket) and six real-PostgreSQL integration scenarios. Checks cover raw-body signature tampering and timestamp rejection, DNS rebinding/private-address refusal, rollback, state-change deduplication, tenant/subscription filtering, project/export events, retry exhaustion/manual replay, concurrent claims, disable fencing and final-attempt worker loss. HTTP senders are test doubles; these are not claims of successful internet delivery.

The initial sandboxed `pnpm check` failed in the tsx launcher at `os.userInfo()` with `uv_os_get_passwd ENOMEM`. The same command passed outside the sandbox under approved execution; no application workaround or dependency modification was needed. An intermediate OpenAPI snapshot test failed after routes were added and passed after regeneration.

### Deferred acceptance and remaining work

- Browser interaction/mobile visual acceptance for Webhooks and delivery to a real HTTPS receiver remain untested, as requested for later owner testing.
- Webhooks need `TOKEN_ENCRYPTION_KEY` on the API and integrations worker; creation/delivery remains disabled without it. `.env` was not edited.
- Stripe test mode, private YouTube publishing, live model curation, real English/Hindi/Hinglish benchmarks, real face framing, Docker validation and broader load testing remain open. No external billing, upload, publishing or paid model action was performed.
- Webhook limits: IPv6-only receivers unsupported; latest-result history rather than per-attempt records; no automatic history pruning, secret rotation, deletion API or queue alarms. Disable cannot recall a request already in flight. Delivery is at least once; receivers must deduplicate event IDs.
- Remaining M9 implementation includes layouts, highlight reels, B-roll, audio cleanup, dubbing, multimodal search, advanced tracking, editorial export and AI editing. Next credential-independent slice: editor trim controls and waveform support, or another prioritized module from `PENDING.md`.

**Repository handoff:** Existing untracked `docs/PENDING.md` was preserved and updated. Changes are working-tree changes; no commit, push or deployment was performed. The test database was reset by the repository's documented test commands; the application database was not migrated by this work.
