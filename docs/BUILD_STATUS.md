# Build status

Statuses: `not_started`, `in_progress`, `blocked_external`, `verified`. Last updated 2026-12-04 (M9 highlight reels, split-screen and outbound webhooks implementations; manual acceptance pending).

## Milestones

Hosting update (2026-12-04): independent frontend/backend source exports and instructions are available through `pnpm package:hosting`; see [SEPARATE_HOSTING.md](SEPARATE_HOSTING.md). Both exported Node production builds passed. Docker and target-server operation remain unverified.

| Milestone | Status | Notes |
|---|---|---|
| M0 Environment and contracts | verified | Contracts, timing (TS+Py), migrations, Postgres, storage and job-queue round trips all exercised (storage/queue via M1 tests). |
| M1 Identity, upload, persistent projects | verified | Gate met: real uploaded video probed and playable after API restart; cross-tenant denial and interrupted-upload tests pass. |
| M2 Real speech and clip suggestions | verified | Gate met on generated (TTS) speech: real faster-whisper transcript → baseline candidates anchored to word IDs → valid compositions; invalid model IDs rejected (fake-client tests). Human-speech and Hindi fixtures still pending; live model-assisted curation is `blocked_external` (no API key). |
| M3 Previews, captions, exports | verified | Gate met: downloaded MP4/SRT/VTT checked independently with ffprobe/ffmpeg (frame count = plan, duration, H.264 yuv420p 1080×1920, AAC 48 kHz, A/V ≤ 80 ms, full decode, cues on the output clock, export revision pinned). Automatic face framing is verified on a still-photo fixture only; real human footage is still needed. |
| M4 Reversible editor | verified | Gate met: live journey correction → cut → reorder → crop → undo ×2 → redo → reload → preview of the latest revision → export of that revision while another edit lands; the downloaded MP4/SRT match the exported revision. Concurrent edits on one base: one saved, one 409 (API test, live script, browser). |
| M5 Core reliability and local release | verified | Gate met: a fresh clone installed, migrated and passed `pnpm check` + `pnpm test:db` by following the README alone (one defect found and fixed: paths with spaces). The real-media browser journey passed steps 1–9 on the TTS fixture; human speech remains unverified. Crash, retry, cancel, delete, retention and tenant tests run against a real worker process and real Postgres. External integrations are labelled in the README (model curation, S3, email: not run). |
| M6 Workspace product features | verified | Gate met: two workspaces operate independently (API test over presets, members, balances, exports); editing a Recipe or Brand Kit never changes existing projects, clips or exports (project snapshot + exact version reference; verified in API tests and live in the browser); concurrent accounting tests pass (10 parallel creates against 3 units → exactly 3). Recipes, Brand Kits (caption style), owner/admin/editor/viewer members, viewer-download policy, usage page and transactional credit reservations are live. Collections were not needed and were not built. |
| M7 Commercial integrations | blocked_external | Implemented and tested against local fakes of the documented Stripe and Google/YouTube APIs: signed, idempotent, reorder-safe webhooks with reconciliation (PAY-01), entitlements enforced at project creation and in the worker's job claim, YouTube OAuth + PKCE with sealed tokens and revocation, approval → schedule (time zones, DST) → resumable upload → processing → published, lost-reply reconciliation and UNKNOWN_EXTERNAL_RESULT (PUB-01). **The gate needs real sandbox evidence, which needs credentials the owner has not provided yet** (itemised under External integrations). Nothing was simulated as a sandbox success. |
| M8 Production readiness and measurement | blocked_external | All M8 work done with evidence (benchmarks, verified backup/restore, production-build run, preflight, alarms, runbooks, OpenAPI, seed, fixture manifest, 5 defects fixed incl. 1 critical). The gate (Level B readiness) waits on M7 sandbox evidence (credentials deferred by the owner), real-speech accuracy, and a first container build. |
| M9 module 1: Developer API | verified | Spec §13 evidence met: authorization, rate and idempotency tests on real Postgres (10), the tenant sweep now covers key routes, and a live journey (upload → project → export → download) ran with only an API key through the web proxy (15/15). Keys hashed, scoped, bound to the creator's role, quota-limited, logged. |

### M9 module 2: outbound webhooks (2026-12-04)

Status: `in_progress` — code implemented; local automated validation recorded in [WORK_RECORD.md](WORK_RECORD.md). Browser acceptance and a real HTTPS receiver run remain pending owner configuration/testing. M7/M8 gates remain blocked.

Migration 0010 captures project/export terminal events transactionally. Admin API and Settings controls create encrypted signing secrets, disable endpoints, inspect delivery results and retry failures. The integrations worker signs raw payloads, retries transient failures, recovers expired leases and fences stale results. Destination validation pins a public IPv4 address per attempt. See [receiver contract and manual checklist](outbound-webhooks.md); D-042 records limits and choices. No external provider was contacted and `.env` was not changed.

### M9 module 3: split-screen layouts (2026-12-04)

Status: `in_progress` — implementation complete; manual browser and real-footage acceptance pending. Version-2 compositions add two fixed source rectangles in stacked/side-by-side panels. Version-1 clips remain valid. Typed `layout.set` operations support the existing revision queue, undo/redo and exact-revision exports. Rendering fits panels without stretching, keeps one source audio track and applies captions after stacking. Seven synthetic layout tests pass, including preview/final pixel checks, caption safe areas, rational frame counts and tiny rectangles. See [workflow and limits](split-screen-layouts.md), D-043 and [work record](WORK_RECORD.md).

### M9 module 4: highlight reels (2026-12-04)

Status: `in_progress` — manual same-source reel builder implemented; browser acceptance and human review of chronology/meaning remain pending. The existing typed edit path now accepts an ordered span list in one undoable save. UI supports marking ranges against source playback, surrounding transcript/context, add/remove/reorder/sort, explicit source times and out-of-order notices. Existing captions, split-screen, gain and exact-revision exports apply. New tests cover operation validation, persistence/history, and real reordered/repeated MP4 pixels and subtitle timing. See [highlight-reels.md](highlight-reels.md), D-044 and [work record](WORK_RECORD.md). Further Developer API/webhook work is deferred at the owner's request.

## Environment
Windows 10, i5-6300U 4 threads, 16 GB RAM, no GPU. Node 24.22.1, pnpm 10.34.3, Python 3.13.7,
FFmpeg 9.1 (winget `Gyan.FFmpeg`, user scope), PostgreSQL 17 via `embedded-postgres`, Next.js 16.5, Fastify 5.12.
See [DECISIONS.md](DECISIONS.md) D-002.

## Automated evidence (2026-12-03)

| Check | Command | Result |
|---|---|---|
| Contracts schemas (TS) | `pnpm check` | 27 passed |
| Timeline vectors + edit ops (TS) | `pnpm check` | 70 passed |
| Migration files | `pnpm check` | 1 passed |
| API unit (config/prod guards, idempotency hash, cursor, URL signing, traversal) | `pnpm check` | 6 passed |
| Worker: shared vectors + real ffprobe/ffmpeg on synthetic normal/silent/rotated/corrupt/truncated/audio-only fixtures | `pnpm check` | 39 passed (53 total with M2) |
| Schema invariants on real Postgres | `pnpm test:db` | 6 passed |
| API integration on real Postgres + real storage (auth, CSRF, UPLOAD-01, idempotency, projects, AUTH-01, AUTH-02, signed URLs) | `pnpm test:db` | 11 passed |
| Worker `asset.probe` job on real Postgres (ready, corrupt, checksum mismatch, deletion wins, stale-heartbeat recovery) | `pnpm test:db` | 5 passed |
| Worker (M2): sentence segmentation, duration bounds, dedup, focus ranking, no-speech messages, padding, composition validity; model-v1 validation (unknown/reversed/too-short IDs, one repair round, transcript delimited as data, API errors → fallback) via a fake client | `pnpm check` | 12 passed |
| Worker (M2): real ASR, faster-whisper `tiny` on the speech fixture — WER < 10 %, word times on the source clock with a 20 s offset, window vs full-file timing agreement < 300 ms | `pnpm check` | 2 passed |
| API integration (M2): clips list, clip composition + revisions, transcript, cross-tenant 404, deleted project 404 | `pnpm test:db` | 1 passed (12 total) |
| Worker `project.analyze` on real Postgres: speechless source, cancel during ASR wins, delete during ASR wins, missing model fails actionably, per-workspace concurrency limit, **gate** (real ASR → valid clips, transcript reuse) | `pnpm test:db` | 7 passed (12 total) |
| Worker (M3): caption cues never cross cuts, repeated spans repeat captions, overrides, HarfBuzz width fit + single-word shrink, Devanagari runs, ASS injection escaped, SRT/VTT; crop geometry, step keyframes, deterministic compilation, rational-fps frame counts; **RENDER-02** 4-min 29.97 fps flash/beep source (worst A/V 43 ms); **TIME-01 render** exactly 600 frames; fit letterbox and crop checked by pixels; **RENDER-01** Devanagari + long word inside the safe area, no missing glyphs; `verify()` rejects a wrong frame count; silent source gets a silent track; face framing on the portrait fixture | `pnpm check` | 16 passed (69 total) |
| Worker (M3) on real Postgres: gate drains previews to READY with fit fallback; export snapshot of a fixed revision, sidecars, cache reuse, other preset renders anew; cancel / project delete during render publish nothing; preview failure reported and the project still settles | `pnpm test:db` | 3 passed (15 total) |
| API integration (M3): preview URL only for a READY preview of the current revision, preview_error; export create 202 + `export.render` job, idempotent replay, default = current revision, missing revision 409, signed downloads with `content-disposition`, list, cancel (job canceled too), viewer 403, other tenant 404, project delete revokes issued links | `pnpm test:db` | 2 passed (14 total) |
| Timeline (M4): undo/redo history replay — chains, redo cleared by a new edit, restore is undoable, inconsistent logs rejected | `pnpm check` | 5 passed (75 total) |
| API integration (M4): **EDIT-01** two concurrent edits on one base → 200 + 409 (current revision in details), loser leaves no trace; operation_id replay and reuse; **EDIT-02** correction, cut, reorder, crop, style, gain, undo ×2, redo, restore — each a new revision, contents equal to the restored ones, history immutable (UPDATE rejected), reload, one preview job per revision; validation errors (empty clip, unknown word, non-permutation, out of bounds, schema, nothing to redo, stale base); **EXPORT-01**; viewer 403, other tenant 404, deleted project 404 | `pnpm test:db` | 4 passed (18 total) |
| Worker (M4) on real Postgres: preview render for a revision edited mid-render is discarded (never replaces newer), old queued revisions skipped, newest becomes the preview; a failed preview of an edit keeps the last good render | `pnpm test:db` | 2 passed (17 total) |
| API integration (M5): AUTH-01/AUTH-02 sweep over every `/v1` route with an id from the route inventory (other workspace 404 without leaks, viewer 403 on writes); source deletion (409 `source.deleted` on edit/export, exports stay downloadable, dependents settled, uploads in progress refused); `/ready` queue metrics | `pnpm test:db` | 3 passed (21 total) |
| Worker (M5) with real worker processes killed by `ULIXES_FAULT`: export/preview/analysis crash after publish converges to one output and one event; cancel while the worker is dead; lost final attempt settles the project; retention expiry; abandoned uploads, orphan/work/superseded-preview cleanup; stuck cancel; advisory lock | `pnpm test:db` | 8 passed (25 total, no skips) |
| API integration (M6): Recipes/Brand Kits versions, CAS conflict, archive, snapshot unchanged after edits; members (admin vs owner, last owner), viewer-download policy on clip and workspace export lists; credits (settle/release/replay one ledger entry each, 10 concurrent creates vs 3 units → exactly 3, earliest-expiry first, expired grants attributable); gate: two workspaces operate independently | `pnpm test:db` | 8 new, 29 API total |
| Worker (M6): `initial_composition` applies a Brand Kit snapshot (style + captions on/off) and keeps defaults without one | `pnpm check` (test:py) | 1 new, 70 total |
| Typecheck all packages incl. web; production web build | `pnpm check`, `pnpm build:web` | clean |
| API integration (M7, fake Stripe + fake Google/YouTube over HTTP): webhook signatures, PAY-01, checkout grants nothing, entitlements, provider failure + redelivery; OAuth state single-use and user-bound, sealed tokens bound to their row, revoke on disconnect; publish state machine with approval rights and DST; PUB-01 lost reply and unknown result; revoked grant → NEEDS_REAUTH → reconnect + retry | `pnpm test:db` | 8 new, 37 API total |
| API unit (M7): Stripe signature (tolerance both ways, several v1, v0 ignored), DST conversion (gap, overlap, fold), token sealing AAD/key binding, live-key refusal | `pnpm check` | 9 new |

## Live stack evidence (2026-12-03)

Stack: `pnpm dev:db`, `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:web`. Fixture: synthetic 45 s 1280×720 29.97 fps H.264/AAC (15.5 MB, generated by FFmpeg).

- `node scripts/e2e-m1.mjs .data/fixtures/sample-45s.mp4` through the web proxy (`localhost:3000/api`): 13/13 checks passed —
  2-part upload with simulated interruption and resume, SHA-256 matches, repeated `complete` returns the same job,
  worker validated the asset (1280×720, 30000/1001, 45 000 000 µs, audio) in 9.9 s, proxy served with HTTP 206 ranges, thumbnail served,
  project created and queued, second tenant gets 404 with no media URLs.
- Browser (built-in Chromium pane): sign-up → empty state → upload via the real browser upload engine (2 × 8 MiB parts) → validation →
  proxy `<video>` decoded and played (854×480, 45 s) → project created with range 0:05–0:45 and topic focus → detail page shows queued state
  and honest "analysis not implemented until M2" notice.
- API process killed and restarted: session, project list, thumbnail and proxy playback all persisted.
- Phone width (375 px): no horizontal overflow; detail page layout bug found and fixed (two forced columns).

### M2 live evidence (2026-12-03)

Fixture: `.data/fixtures/three-habits.mp4`, 93.2 s, built by `scripts/make-speech-fixture.ps1` from the original script
`fixtures/speech/three-habits.txt` (Windows TTS voice + FFmpeg test pattern; includes a prompt-injection sentence for AI-01).

- ASR benchmark (`python -m ulixes_media.quality`), CPU int8, beam 1: `tiny` RTF 0.08, WER 0.000; `small` RTF 0.41, WER 0.013.
- `node scripts/e2e-m2.mjs .data/fixtures/three-habits.mp4` through the web proxy: all checks passed — QUEUED → ANALYZING → CURATING → READY
  in 40.8 s (`small`, incl. queueing; RTF 0.44), 227 words, 3 baseline suggestions, each anchored to real word IDs with a matching composition
  span, pairwise overlap ≤ 4.9 s, other tenant gets 404 for clips/clip/transcript.
- Browser: project page shows stage progress, transcript summary, ranked clips with score, "Baseline rules" badge, explanation, time range and
  transcript excerpt; "Play range" seeks the source proxy to the clip start and pauses at the clip end (verified 9.4 s → paused at 29.89 s for a
  29.8 s end). No horizontal overflow at 375 px.

### M3 live evidence (2026-12-03)

- `node --env-file=.env scripts/e2e-m3.mjs .data/fixtures/three-habits.mp4` through the web proxy, all checks passed (first run had one failure in the
  test itself — a 64×36 downscale hid a one-word caption; frames were inspected and the check now counts changed pixels at full size):
  QUEUED → ANALYZING → CURATING → PREVIEWING → READY in ~100 s; 3 previews 540×960 H.264/AAC, durations within 20 ms of the clip;
  burned export of fixed revision 1 (39 s clip) rendered + verified in 58 s on this CPU: 1169 frames = plan, 1080×1920 H.264 yuv420p,
  AAC 48 kHz stereo, video/audio 38.966667 s each, full decode clean; SRT/VTT 20 ordered cues inside the clip; downloads carry
  `attachment; filename="<title-slug>.<ext>"`; captions-off export renders anew (45 s) and still ships sidecars; identical export reused the
  verified render in 1 s; burned captions change the caption area (~1.9k pixels vs the plain export); other tenant 404.
- Browser: project page shows the "Rendering previews" stage, a vertical preview player per clip (metadata 540×960, 38.97 s), Export MP4 with a
  "Burn in captions" option; a click went QUEUED → RENDERING (Cancel shown) → READY with MP4/SRT/VTT links via polling. Checkbox layout bug
  (stretched by the global input style) found and fixed.
- Bug found by the new API test and fixed: the signed-media route only served `assets/` keys, so preview/export links would have 404ed. It now
  also serves `clips/` and `exports/` keys, and only while the clip, project and (READY) export are live.

### M4 live evidence (2026-12-03)

- `node --env-file=.env scripts/e2e-m4.mjs .data/fixtures/three-habits.mp4`, all 20 checks passed: caption correction, a 2.78 s word-aligned cut
  (→ 2 segments), reorder, manual crop, undo ×2 (crop gone, original order), redo (reorder back), two simultaneous edits on r8 (one saved,
  one 409 naming r9), reload identical, r9 preview ready in 10 s with duration 36.200 s vs composition 36.210 s (frame-quantised), export of
  r9 queued and then r10 saved during the render: export rendered r9 (36.200 s, 1086 frames; r10 would be 2 s shorter), decodes cleanly,
  SRT contains the correction, omits the cut words and opens with the reordered segment.
- Browser (`/app/clips/:id`): word click → inspector, caption correction saved (r2), shift-click range of 7 words → "Remove from video" (r3, 2
  segments, preview shows "Showing revision 2 · rendering revision 3…" then "up to date" at 18.63 s), Ctrl+Z (r4, back to r2's content, Redo
  enabled); edit saved from a second session then Redo here → conflict banner keeping the edit; "Reapply" → clear "Nothing to redo" message;
  simulated offline → "Offline — 1 edit not saved yet, retrying" → saved on reconnect; crop box dragged and saved (r7) — the rendered r7
  frame shows the left-edge crop; full reload kept everything. No horizontal overflow at 375 px.

### M5 live evidence (2026-12-03) — [docs/evidence/m5](evidence/m5/browser-run.md)

- Clean checkout: a fresh `git clone` followed the README alone: `pnpm install`, `pnpm setup:py`, `.env` from the example (plus the
  FFmpeg path this machine needs), new `pnpm dev:db` on another port, 6 migrations, `pnpm check` and `pnpm test:db` all passed (logs kept).
  Defect found and fixed: under a path with a space the embedded Postgres fails at initdb; `pnpm dev:db` now prints the Postgres log and the
  cause, and the README says to clone into a path without spaces.
- Browser journey on the 93 s TTS fixture (human speech **unverified**): sign-up → upload → Transcribing → Finding clips → Rendering previews
  → Ready in ~70 s (227 words vs 226 in the script) → preview plays (540×960) → correct "3." to "Third,", trim to 60.00 s, manual crop →
  reload keeps r4 → export r4 while r5 (a cut) is saved → downloaded MP4 is r4 (37.70 s, 1131 frames, 1080×1920, full decode clean, SRT has
  the correction; tampered signature 403) → second tenant: 26 attempts all 404 → delete source (read-only banner, export still downloads)
  → delete project (404) → one sweep removes everything (69 MB → 0).
- Defect found and fixed: the editor's trim inputs used `step=0.1` while showing 2-decimal values, so browser validation blocked every trim.
- Final reruns after the fixes: `pnpm check` and `pnpm test:db` pass with no skips (logs kept).

### M8 evidence (2026-12-03) — [docs/evidence/m8](evidence/m8)

Credential-dependent checks (Stripe test mode, YouTube, live model curation) were deferred by the owner until the
whole project is complete; everything else below ran on this machine.

| Spec item | Evidence | Result |
|---|---|---|
| Benchmark quality / cost / capacity on a declared corpus and hardware | [BENCHMARK.md](BENCHMARK.md); `bench-asr.json`, `bench-system*.json` | ASR `small` 1.3 % WER, 0.39× real time on synthetic speech; project READY in 0.67× source duration; one worker = 1.35 min of source per minute (3 distinct sources, 0 errors); export ≈ 0.8–1.1× clip length; API p95 ≤ 334 ms at 32 concurrent reads. Real-speech, Hindi, acceptance-rate and cloud cost: **not yet measured** (itemised in the report) |
| Backups and restores | `pnpm backup` / `backup:verify` / `restore`; `backup.log`, `backup-verify.log`; `packages/db/test/integration/backup.test.ts` | Online backup 8.6 s, verified restore 10.2 s: 29/29 tables identical, 143/143 objects, 0 dangling references. Tests: Unicode round trip, tamper/missing-object/dangling-reference detection, refusal of corrupt backups, non-empty targets and unknown schemas |
| Deployment configuration | `pnpm preflight --production` (`preflight-production.txt`), [DEPLOYMENT.md](DEPLOYMENT.md), `prod-build.log`, `prod-smoke.txt`, `prod-e2e-m4.log` | Production builds started with `pnpm start:*` under `NODE_ENV=production`: preflight 0 failed (1 expected warning: superuser role on the embedded database); ops endpoints 404 through the web proxy; `/metrics` 401 without or with a wrong token, 200 with it; CSRF and foreign Origin refused; session cookie HttpOnly + Secure + SameSite=Lax; full edit/export journey 20/20. **Container files are written but were never built (no Docker here)** |
| Secrets | `scripts/secrets-scan.mjs` in `pnpm check`; preflight | 288 files, no credentials; a planted canary is caught; preflight never prints secret values (unit test) |
| Alarms | `pnpm ops:alarms`, `GET /metrics`; `backend/api/test/{unit,integration}/ops.test.ts`; `alarms.txt` | 16 alarms, each tied to an existing RUNBOOK section (test-enforced); alarms fire on real database states and clear; currently none firing |
| Migration recovery | `backup.test.ts` (migration block), RUNBOOK "Upgrades and migrations" | Non-UTF-8 database refused; a failing migration rolls back the whole batch; edited migrations refused; concurrent migrators apply once |
| Operating runbooks | [RUNBOOK.md](RUNBOOK.md) | New: Back up and restore, Database encoding, Upgrades and migrations, Alarms |
| Critical defects resolved | see below | 5 fixed, 0 known open critical defects |
| Supported features and limits | [supported-features.md](supported-features.md) | working / experimental / disabled / unimplemented per feature |
| §17 deliverables | [openapi.json](openapi.json) (69 operations, freshness test in `pnpm check`); `pnpm seed` (`seed.log`: two isolated workspaces verified); `fixtures/manifest.json` + `scripts/verify-fixtures.mjs`; `infra/docker` | done (containers untested) |
| Full suites | `check.log`, `test-db.log` | `pnpm check`: 136 TS + 70 Python passed; `pnpm test:db`: 15 + 39 + 25 passed, 0 skipped |

Defects found and fixed in M8:
1. **Critical:** dev databases were WIN1252, so Hindi, emoji and most non-Latin captions could not be stored. Now UTF-8
   everywhere, enforced by migrate/preflight/alarm; existing databases converted with `pnpm db:convert-utf8` (D-036).
2. Container proxy trust: `trustProxy` was fixed to 127.0.0.1, so behind a container network every visitor would share
   one sign-in throttle bucket. Now `TRUST_PROXY` (D-040).
3. `STORAGE_DRIVER=s3` was documented as working but silently stored files locally; there is no S3 driver. API and
   worker now refuse unsupported drivers; docs corrected.
4. The web proxy forwarded every `/api/*` path, exposing `/ready` (queue internals) publicly. Narrowed to `/api/v1/*` and
   `/api/storage/*`.
5. Stopping the worker's launcher left orphaned Python processes on Windows. The worker now exits when its launcher is gone
   (verified live: 2 processes before, 0 six seconds after).

Gate: the M8 work is complete, but "Level B technical readiness" cannot be claimed yet. Level B requires M7 to be
verified with real sandbox evidence (Stripe test mode, YouTube), which waits for credentials. Accuracy on real human
speech (EN/HI) and container deployment are also unmeasured. Software tests establish none of customer demand,
retention or business potential.

### M9 module 1: Developer API (2026-12-03) — [docs/evidence/m9](evidence/m9)

| Evidence | Result |
|---|---|
| `backend/api/test/integration/apikeys.test.ts` (real Postgres) | 10 passed: key shown once and stored as a hash; only admins manage keys; keys refused on account/member/billing/publishing/key routes; no cookie, CSRF or workspace header needed; read scope cannot write; idempotent replay and 409 on a changed body; bound to one workspace (other workspace 404, no leak); malformed, wrong-secret, revoked and expired keys 401; a Bearer header never falls back to a cookie; creator demoted → narrowed, creator removed → 401; quota: 3/min gives 200×3 then 429 with Retry-After and rate headers; request log with route patterns and error codes, no secret, not readable by another workspace; 20-key cap |
| AUTH-01/02 sweep (`api.test.ts`) | `/v1/api-keys/:id/*` covered: other tenant 404, viewer 403 |
| OpenAPI | 37 operations accept keys (16 read, 21 write) with `x-api-key-scope`; a unit test checks the document matches enforcement |
| Worker sweep | request logs trimmed after 30 days, quota windows after 1 hour (`test_reliability.py`) |
| Secrets scan | recognises `ulx_` keys (planted canary caught) |
| Live, `scripts/e2e-m9.mjs` through the web proxy | 15/15: key created; 32 MB upload, validation, project (idempotent retry → same project), 2 clips, burned-caption export, signed download decodes to the composition length; quota headers; refused routes; 127 log entries; revoked key refused |
| Browser | Settings → API keys: create (key shown once with copy), list with prefix, request log (including a refused call), revoke ([screenshot](evidence/m9/ui-api-keys-revoked.jpg)) |
| Full suites | `pnpm check`: 137 TS + 70 Python; `pnpm test:db`: 15 + 49 + 26, 0 skipped |

Supported domain and limits: [developer-api.md](developer-api.md), [supported-features.md](supported-features.md).
Not built: outbound webhooks (next module), third-party OAuth apps, SDKs, per-endpoint scopes.

## Acceptance test map

| ID | Status | Evidence |
|---|---|---|
| AUTH-01 | verified | API integration sweeps **every** `/v1` route with an `:id` from the route inventory: another workspace gets 404 with no identifiers or media URLs (a route without a fixture fails the test); header spoofing of another workspace → 404; live: a second real account made 26 read/write/delete attempts on tenant A's project, clip, transcript, export, job and asset through the web proxy, all 404, nothing leaked |
| AUTH-02 | verified | viewer: read OK; every write route in the inventory (upload/process/edit/export/delete/member-admin) → 403 from API |
| UPLOAD-01 | verified | resume after partial upload, wrong-size part rejected, duplicate part harmless, repeated complete → one job; e2e via proxy |
| MEDIA-01 | in_progress | corrupt, truncated, rotated, silent, audio-only verified; oversized rejected at API; VFR detection recorded but no VFR fixture yet |
| TIME-01/02 | verified | shared vectors in TS + Python; render-level: 600-frame cut at 29.97 fps renders exactly 600 frames; e2e frame count = plan |
| RENDER-01 | verified | Devanagari + long English word: HarfBuzz-measured wrap with the bundled Noto fonts, pixels stay inside the safe area, libass reports no missing glyphs |
| RENDER-02 | verified | 4-min 29.97 fps flash/beep source, multi-span cut: worst audio/video onset offset 43 ms (≤ 80 ms) |
| EDIT-01 | verified | row-locked CAS in the API: concurrent edits on one base → one 200, one 409 with the current revision; API test, live script, browser conflict banner keeps the local edit |
| EDIT-02 | verified | correction, cut, undo, reload: persisted composition, history and preview revision match (API test, e2e-m4, browser) |
| EXPORT-01 | verified | edit saved while an export renders: the export keeps its revision (API test, e2e-m4 checks duration/frames/SRT) |
| JOB-01 | verified | Real worker processes killed (`ULIXES_FAULT`, exit 137) after publishing files and before commit: export, preview, probe and analysis each converge on retry to one output set and one event (no duplicate clips or analysis runs); a job lost on its last attempt settles its project as FAILED; cancel while the worker is dead ends CANCELED and the orphan output is swept |
| DELETE-01 | verified | Access is revoked immediately (API 404, signed URLs refused); the sweeper physically removes clips, exports and sources; transcripts are kept while a live project uses them; retention expiry settles dependents and keeps READY exports; abandoned uploads, superseded previews, orphan and `.work-*` directories are removed; second sweep is a no-op; advisory lock prevents concurrent sweeps. Browser: source delete → read-only banner, export still downloads; project delete → 404 and the workspace's storage goes from 69 MB to 0 after one sweep |
| ASR-01 | in_progress | configured faster-whisper returns actual words/timings from real audio (no substitution); fixture is synthetic TTS speech — a licensed human-speech recording (EN, then HI) is still needed |
| AI-01 | verified (baseline) / in_progress (model) | injection sentence in the fixture stays transcript text: baseline has no privileged actions; model-v1 sends the transcript inside delimited tags with a data-only instruction (asserted); untested against a live model (no key) |
| CLIP-01 | verified | model-v1 output with unknown, reversed or out-of-range sentence IDs is rejected, one repair round, remaining invalid items dropped, API failure → baseline fallback with a recorded note |
| URL-01 | not_started | URL import intentionally not built (spec §7: local uploads first) |
| PAY-01 | verified locally (fake provider) / sandbox pending | Duplicated, redelivered and reordered webhooks against a fake Stripe: one grant per paid invoice, an unpaid invoice grants nothing, a late "active" event cannot revive a canceled subscription, `entitlement_version` moves free → creator → free only; wrong/stale signatures rejected; a failed processing attempt is reprocessed on redelivery. Needs the Stripe test-mode run |
| PUB-01 | verified locally (fake provider) / sandbox pending | Fake YouTube drops the reply after storing the final chunk: the next status check returns the video, exactly one video exists; when status checks fail and the session then expires, the post becomes UNKNOWN_EXTERNAL_RESULT, cannot be canceled, and is resolved by a person (video verified with `videos.list`). Needs a real YouTube run |
| Others | not_started | |

### M6 live evidence (2026-12-03) — [docs/evidence/m6](evidence/m6/browser-run.md)

- Recipes and Brand Kits: create, edit (new version), history, archive/restore; pickers on the create page with a unit estimate.
- Snapshot gate in the browser: a project made on kit v1 keeps v1 (caption fill #FFE600) after the kit is edited to v2; applying v2 from
  the editor saves a new clip revision; the export of that revision has green burned captions (frame extracted from the downloaded MP4).
- Credits: 45 s → 1 unit, 93 s → 2 units; reserved at creation, charged when analysis succeeds; usage page shows 117 of 120.
- Members: add an existing account, last-owner protection; viewer downloads switch with the policy stated in words.
- `pnpm check` and `pnpm test:db` logs: [pnpm-check.log](evidence/m6/pnpm-check.log), [test-db.log](evidence/m6/test-db.log).

## Known gaps / limitations
- Automatic framing (YuNet, largest face per shot, step keyframes) is tested on a still public-domain portrait and synthetic shots; it is untested on
  real talking-head footage and never claims to pick the active speaker. The TTS fixture has no faces, so live projects use the fit fallback.
- Renders are CPU-only: a 39 s 1080×1920 final export takes ~58 s and a preview ~8 s on this i5. One render at a time per worker process.
- Every saved edit renders a new preview (~8–10 s for a 20–40 s clip on this CPU); identical content restored by undo is rendered again
  (no content-hash reuse). Superseded renders are discarded, but rapid edits still spend CPU on renders that get thrown away.
- The editor has no word-level waveform or drag-to-trim handles; trims are numeric (source seconds) and cuts follow word timings.
- Crop editing sets one keyframe per segment (held for the segment); per-moment crop animation is not exposed in the UI.
- Undo/redo history is per clip and shared by everyone editing it (server-side), not per browser tab.
- Baseline curation measures structure only (complete sentences, pauses, speech coverage, duration fit, opening cues, focus keywords); it makes no
  claims about content quality. Numbers read as "1." count as sentences, which inflates the sentence count in explanations.
- ASR accuracy is verified on synthetic speech only; Hindi is untested.
- Model-assisted curation (`CURATION_MODE=model`) is implemented and validated against a fake client but has not run against the live API.
- Long sources: ASR runs on the whole selected interval in one pass (no chunked progress checkpoints); a 2 h source on `small` would take ~50 min on this CPU.
- Deleting a project keeps its source video until the user deletes it ("Delete source video") or retention expires; one source can feed several projects.
- Physical cleanup runs every 10 min in the worker (or `pnpm sweep`); orphaned files wait a 1 h grace period. Backups are online logical backups verified by a restore (M8); there is no point-in-time recovery.
- A signed media URL is a bearer link until it expires (15 min); deletion revokes it, but anyone holding an unexpired link to a live object can fetch it.
- The project page's clip list shows the suggestion's original source range and length, not the edited length (the editor shows the edited one).
- On Windows the embedded dev Postgres cannot initialise under a path containing a space; `pnpm dev:db` explains this and the README says so.
- Only one worker process was run during the M5 tests; several workers are supported by `SKIP LOCKED` but were not load-tested.
- Login throttling is in-process memory only (single API instance).
- No SSE; the documented polling endpoint `GET /v1/projects/:id/events` is used.
- Credits are a local policy (`local-dev-1`): new workspaces get 120 starter units for 365 days; more units come only from `pnpm credits:grant`.
  Paid plans add units per paid Stripe invoice (M7, test mode only).
- Brand Kits cover caption style only, with the one bundled font. Logos, overlays, intro/outro and custom font uploads are not built.
- Members can be added only if they already have an account; email invitations need an email provider (not configured).
- Collections/folders were not built; projects are a flat, searchable list per workspace.
- A Recipe or Brand Kit is applied when a project is created (or a kit from the editor); changing the default for already-made clips is
  deliberately not possible.
- M7 provider behaviour is proven only against local fakes written from the documentation; the real APIs may differ in details
  the fakes do not model (rate limits, quota errors, unverified-project upload restrictions, Shorts classification).
- YouTube: one channel per Google account connection; no thumbnail, tags, category, playlist or made-for-kids settings; videos
  are not deleted from YouTube when a local export or post is deleted.
- Billing: one paid plan (Creator); no proration UI, coupons, taxes or invoices page (the Stripe portal covers changes and invoices).
- Stopping `pnpm dev:api` from some Windows shells can leave the `tsx` child running; kill it if port 4000 stays busy. (The worker no longer
  orphans: it exits when its launcher disappears, M8.)

## External integrations (honest labels)
| Integration | Status |
|---|---|
| faster-whisper ASR (local) | real, verified on synthetic speech only |
| Model-assisted curation (Claude API) | implemented, fake-client tests only; **never run live** (no API key) |
| S3-compatible storage | **not implemented**; `STORAGE_DRIVER` other than `local` is refused (M8). The old `.env.example` claim that S3 worked was wrong |
| Credits | local policy, real and tested (reservations in Postgres) |
| Stripe billing (test mode) | implemented; tested against a local fake of the documented API only. **Blocked:** needs a Stripe test-mode secret key (`sk_test_…`), a recurring test Price id, and `stripe listen` (Stripe CLI login) for the webhook secret |
| YouTube publishing | implemented; tested against a local fake only; **never posted to real YouTube. Blocked:** needs a Google Cloud OAuth *Web* client with YouTube Data API v3 enabled, redirect URI `http://localhost:3000/api/v1/social/youtube/callback`, the owner's Google account as a test user, and a YouTube channel on it; plus a generated `TOKEN_ENCRYPTION_KEY` |
| Email (verification, invites), other social networks, URL import, SSO | **not implemented** |

## Next step
M8 work is complete. Remaining before Level B can be claimed, all needing the owner:
1. M7 sandbox runs once credentials are in `.env`: Stripe test mode (`sk_test_…`, a recurring test Price, `stripe listen`) and
   YouTube (Google OAuth Web client, test user, channel, `TOKEN_ENCRYPTION_KEY`); record them in `docs/evidence/m7`.
2. Optional live model curation with `ANTHROPIC_API_KEY` (`CURATION_MODE=model`), measured against the baseline.
3. Licensed human-speech recordings (English, Hindi/Hinglish) with reference transcripts, to close ASR-01 and replace
   the synthetic-speech numbers in BENCHMARK.md; real talking-head footage for automatic framing.
4. A first build of `infra/docker` on a machine with Docker (checklist in DEPLOYMENT.md).
