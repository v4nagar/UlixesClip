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

## D-011 — M2 ASR: faster-whisper on CPU, models downloaded on demand (2026-12-03)
faster-whisper (CTranslate2, int8, beam 1, VAD on, `condition_on_previous_text=False`) with `small` as the default model (RTF 0.41 on
this i5, WER 0.013 on the fixture); `tiny` is used by tests. Models are not committed: `pnpm models:download <name>` stores them under
`.data/models` (or `ASR_MODELS_DIR`); a missing model fails the project with an actionable message instead of retrying. Audio is extracted
with FFmpeg to 16 kHz mono WAV and passed as samples, bypassing PyAV (PyAV 19 broke faster-whisper's decoder call). Word times are offset
to the source clock and clamped/monotonic before schema validation.

## D-012 — Speech fixture generated locally (2026-12-03)
No licensed human-speech recording was available, so `scripts/make-speech-fixture.ps1` renders an original script with Windows TTS. It gives
an exact reference text for WER and contains an injection sentence for AI-01. It is honest evidence that the ASR path works on real audio,
not evidence of accuracy on natural speech; ASR-01 stays open until a human recording is added.

## D-013 — Curation: baseline-v1 by default, model-v1 optional (2026-12-03)
Baseline rules choose whole-sentence runs within the requested duration and rank them on measurable features with unvalidated default
weights; explanations describe only those measurements. `CURATION_MODE=model` asks Claude (`claude-opus-5-5`, structured JSON output,
effort `medium`) to pick sentence-ID ranges from bounded transcript windows; the worker maps IDs back to word IDs and times, validates
everything, allows one repair round, and falls back to baseline (with a note on the project) on any API problem. Suggestions must share
< 20 % IoU and < 25 % of the shorter clip (tightened after the first live run showed 17 s overlaps).

## D-014 — Initial compositions (2026-12-03)
One span padded up to 120 ms before / 250 ms after speech (never past the neighbouring word or the selected interval), canvas fixed at
30/1 fps per aspect, captions enabled with the default style, no crop track (= documented fit fallback until M3 adds face framing).

## D-015 — Render pipeline: one FFmpeg graph per composition (2026-12-03)
`render.compile_plan` turns a composition into one FFmpeg invocation with one seeked input per span (`-ss a -t dur+0.25 s`). Each span is
cut to an exact frame count derived from cumulative output time via `timeline.frame_index` (video: `fps`, `tpad` clone, `trim=end_frame`)
and to the matching sample count at 48 kHz (`apad`, `atrim=end_sample`, 5 ms fades), so rounding never accumulates across cuts. Spans are
concatenated, captions burned with `subtitles=subs.ass:fontsdir=fonts` from the work directory, then gain. No user text enters the filter graph
and no shell is used. H.264 yuv420p / AAC 48 kHz / faststart with bitexact flags; `RENDERER_VERSION = render-v1`. Mono sources are upmixed to
stereo (−3 dB per channel, FFmpeg default). Every output is re-probed and fully decoded before it is published (frames = plan, size, codecs,
|audio − video| ≤ 80 ms); a failed check fails the job rather than publishing.

## D-016 — Previews use the same renderer at half size (2026-12-03)
`clip.preview` renders the current revision with preset `preview` (half canvas, crf 28, veryfast). ASS `PlayRes` equals the canvas, so libass
scales captions identically and the preview is a faithful, smaller copy of the export. A preview is shown only if its revision equals the
clip's current revision. The project goes ANALYZING → CURATING → PREVIEWING → READY; failed previews are counted in
`stage_detail.previews_failed` and do not block READY.

## D-017 — Captions: bundled Noto fonts, HarfBuzz measurement (2026-12-03)
Noto Sans Bold (Latin) and Noto Sans Devanagari Bold (OFL) are bundled in `assets/fonts` and copied into each render's work directory, so
libass never falls back to system fonts. Line breaking measures text with uharfbuzz using the same font files, split into script runs
(Pillow on Windows lacks raqm and cannot shape Devanagari). Cues live on the output clock, never cross a cut, break on sentence punctuation,
pauses ≥ 450 ms or > 3.2 s, at most 2 lines; a single word wider than the safe area is scaled down. ASS control characters `\ { }` are
replaced with look-alike characters rather than escaped, because libass has no reliable escape for braces. SRT/VTT sidecars are always
produced (even when captions are not burned in).

## D-018 — Automatic framing: largest face per shot, held (2026-12-03)
Frames are sampled at 2 fps at 480 px width; shots are split on HSV-histogram change; OpenCV YuNet (MIT, bundled ONNX) detects faces. Per shot,
the largest confident face's median centre sets a crop that is held for the whole shot (step keyframes, 4 % dead zone); faceless shots keep the
previous framing; no face anywhere → documented fit fallback. Method recorded as `yunet-largest-face-v1`. It does not detect who is speaking.
Crop size is fixed per span (`min(W, H·r)`, even pixels); only the position changes, via an FFmpeg `if(lt(t,…))` expression.

## D-019 — Export jobs, snapshots and reuse (2026-12-03)
Exports pin a revision at creation; the job type is `export.render` (already permitted by the M0 constraint; `clip.export` is only the
idempotency operation name). A cache key of tenant, composition, source SHA-256, renderer version, font-bundle hash, preset and caption flag lets an
identical request reuse a verified render via a checksum-verified copy (`reused_from`). Cancel or project deletion wins: the worker re-checks
the export under lock before publishing and discards its output. Files live at `orgs/<org>/exports/<id>/<title-slug>.{mp4,srt,vtt}` and are
served through signed URLs with `content-disposition: attachment`.

## D-020 — Undo/redo are server-side revisions derived from immutable history (2026-12-03)
Every edit, including undo, redo and restore, is a new `clip_revisions` row; history is never rewritten, so export snapshots
stay valid. Each revision records `base_revision`, `restored_from` and the validated `operation`. `replayHistory` (TypeScript,
`packages/timeline`) replays that log into classic undo/redo stacks: edits and explicit restores push and clear redo, while undo and redo
move between the stacks. The API computes the target, so every browser and teammate sees the same Undo/Redo meaning, and the
editor's buttons are just `revision.undo` / `revision.redo` operations (added to the operation schema with an empty payload).
An explicit restore is an ordinary, undoable edit.

## D-021 — Edits use compare-and-swap; the client queue never hides unsaved work (2026-12-03)
`POST /v1/clips/:id/operations` locks the clip row and requires `base_revision` = current revision. Otherwise it returns 409
`revision.conflict` with the current revision, who saved it and when. `operation_id` is unique per clip: replaying it returns
the revision it produced, and reusing it for a different edit returns 409. Failed validation returns 422 with a user-facing message.
The editor sends one edit at a time from a queue. An operation's ID and base are fixed on first send, so a retry after a lost response
replays instead of applying twice. Being offline keeps the queue and retries every 5 s and on the `online` event. A conflict stops the queue and offers
"reapply on latest" (new IDs, re-validated by the server) or "discard". A 422 drops that edit and those queued after it, since they were
made on top of it. There is no automatic merge of timeline edits. Leaving the page with queued edits triggers the browser's warning.

## D-022 — Previews follow the latest revision and say which one they show (2026-12-03)
Each edit sets `preview_state = PENDING` and queues `clip.preview` for the new revision. The worker skips a job whose revision is
no longer current, and at commit it discards a render whose clip was edited meanwhile, so an older render can never replace a newer
one. A failed render keeps the last good preview. The API always returns the latest verified preview with its revision and
`stale: true` when the clip has moved on. The editor dims a stale preview, labels it "Showing revision N · rendering revision M",
and only seeks it from the transcript when it matches the current revision. Every revision is rendered once (no content-hash reuse yet).

## D-023 — A job lost on its last attempt settles its resource (2026-12-03)
`recover_stale` requeues RUNNING jobs whose heartbeat is older than 120 s. Before M5, a job whose worker died on its last allowed
attempt went to FAILED, but nothing told its project, preview or export, so they stayed "processing" forever. `recover_stale` now
returns the jobs it failed, and the worker loop runs the same final-failure handler an in-process failure would. Every job therefore
ends in a user-visible state, at most `stale_after + poll` after its worker dies.

## D-024 — Crash injection through `ULIXES_FAULT` (2026-12-03)
Recovery is tested by killing a real worker process, not by mocking. `faults.point(name)` calls `os._exit(137)` when
`ULIXES_FAULT` equals `name`. That exit skips `finally` blocks, transaction rollbacks and heartbeat shutdown, exactly like a kill.
The points sit at the dangerous windows: after files are published but before the database commit (probe, preview, export), and
before the analysis commit. `test_reliability.py` proves each case converges on retry to one set of outputs and one event, without
duplicate clips or analysis runs. The variable is read only by the worker and does nothing when unset.

## D-025 — Source deletion and retention keep the user's finished work (2026-12-03)
Deleting a source video (the user's choice, or `SOURCE_RETENTION_DAYS`, default 30, after upload) removes the original, the proxy
and the thumbnail. It keeps the projects, clips, transcript and finished exports: those are the user's work, and exports are
self-contained files. Clips become read-only: edits and new exports return 409 `source.deleted`, and the UI shows a banner instead
of failing later. One SQL function, `settle_after_source_deleted`, is shared by the API and the sweeper. It cancels queued work,
fails queued exports and pending previews, and ends projects still processing with a reason. The rule "deletion wins" therefore
holds the same way for both. Uploads in progress cannot be deleted this way; they are aborted through the upload API.

## D-026 — One idempotent sweeper owns physical cleanup (2026-12-03)
Soft deletion (`deleted_at`) revokes access immediately in the API and the signed-URL check. The bytes are removed later by
`ulixes_media.sweep`, which the worker runs every `SWEEP_INTERVAL_SECONDS` (600) and which can also be run as `pnpm sweep`. A
Postgres advisory lock lets only one sweeper run at a time. Every decision is re-derived from the database on each run, and paths
are built only from database UUIDs, so a crash mid-sweep is harmless and user input never becomes a path. The sweeper handles:
- expired upload sessions and their staging directories;
- sources past retention;
- projects stuck in CANCEL_REQUESTED with no live job;
- deleted projects, deleted sources (transcripts are kept while a live project uses them), and failed or canceled exports;
- superseded previews;
- `.work-*` scratch directories of dead jobs;
- object directories with no database row.

Orphan removal waits for a grace period (1 h; 10 min for scratch directories), so a job that is still committing is never raced.
`purged_at` records what was removed. There are no online backups at Level A: the runbook documents a cold copy of `.data`.

## D-027 — Tenant isolation is tested over the route inventory, not a hand-picked list (2026-12-03)
The API records every registered route (`onRoute`). The AUTH-01/02 test walks every `/v1` route with an `:id` parameter. Each route
must return 404 to another workspace with no identifiers or media URLs in the body, and 403 to a viewer for writes. A new route
without a fixture fails the test, so isolation coverage cannot silently lag behind new endpoints.

## D-028 — Credit accounting lives in Postgres functions and one trigger (2026-12-03)
Reserve, settle, release and grant are SQL functions (`credit_reserve`, `credit_resolve`, `credit_grant`) so the API, the worker
and the sweeper share one implementation. A project reserves `max(1, ceil(duration/60 s))` units in the same transaction that
creates it. The `projects_credit_outcome` trigger settles on PREVIEWING/READY and releases on FAILED/CANCELED/DELETED or
deletion, so every path that ends a project resolves its reservation exactly once. `credit_reserve` locks the workspace's grants
in a fixed order (expiry, id) with `FOR UPDATE`, re-checks the balance after locking and allocates the earliest-expiring units
first. Every settle and release entry has a unique key per reservation and grant, so replays are no-ops. The sweeper resolves
any reservation whose project already has an outcome, as a backstop. Allocation rows keep the grant id, so a reservation stays
attributable after its grant expires. Starter units come from config; `pnpm credits:grant` is the operator path; billing is M7.

## D-029 — Recipes and Brand Kits are versioned series; projects snapshot them (2026-12-03)
A preset is a series of immutable rows (`series_id`, `version`); a trigger forbids changing a saved version. Editing inserts
version N+1 with compare-and-swap on the latest version (409 `*.version_conflict`), and archive/restore applies to the whole
series. A project stores the exact version id plus a snapshot (`recipe_snapshot.recipe`, `brand_kit_snapshot`), and the worker
reads only the snapshot. A preset change therefore never alters an existing project, clip or export. A kit is applied to an
existing clip only explicitly, through the editor's `caption.set_style` operation, which creates a new revision.

## D-030 — Membership rules: admins manage members, only owners touch ownership (2026-12-03)
Roles are owner > admin > editor > viewer. Admins add, re-role and remove editors/viewers/admins. Only an owner can grant,
change or remove the owner role. Anyone can leave. Every change locks the workspace's memberships and refuses to leave the
workspace without an owner (409 `member.last_owner`). Members are added by the email of an existing account; invitations wait
for an email provider.

## D-031 — Viewer downloads are a visible workspace setting (2026-12-03)
`organizations.settings.viewer_downloads` defaults to true, and admins can switch it off. When it is off, viewers still see
exports but get no signed links (`download_restricted: true`), on both the clip and the workspace export lists. The settings page
states the current policy in words. Editors and above can always download.

## D-032 — Billing: Stripe test mode, provider state is the only source of entitlements (2026-12-03)
One Stripe customer per workspace, created by the API (idempotency key `customer:<org>`) before Checkout, so every later event
maps to a workspace through `billing_accounts` without trusting metadata. Returning from Checkout changes nothing. A webhook is
verified (`Stripe-Signature`: HMAC-SHA256 over `t.rawBody`, any matching `v1`, `v0` ignored, 300 s tolerance), stored once per
event id with a payload hash, then processed by **re-reading** the provider: subscription events re-list the customer's
subscriptions and recompute the plan; `invoice.paid` re-retrieves the invoice and grants units only if it is `paid`, through
`credit_grant(..., 'stripe:invoice:<id>')`, which is idempotent. Event order and duplicates therefore cannot double-grant or
revive a canceled plan (PAY-01). A failed processing attempt marks the receipt `failed` and answers 500 so Stripe redelivers;
the integrations worker also re-reads every customer each `BILLING_RECONCILE_MINUTES` and retries stuck receipts. Granted
units expire at period end + `BILLING_GRACE_DAYS` and survive cancellation. Live keys are refused unless production and
`BILLING_ALLOW_LIVE=1`; live-mode events are ignored. The API version is pinned (`Stripe-Version`). Invoice→subscription
fields were not relied on because their shape changed across API versions.

## D-033 — Publishing: YouTube only, approval first, no blind retries (2026-12-03)
YouTube is the one connector (spec §12 asks for one). OAuth is the authorization-code flow with PKCE S256, `access_type=offline`
and `prompt=consent`; scopes are `youtube.upload` + `youtube.readonly`. The `state` is single-use, expires in 10 minutes and is
bound to the user who started it. Tokens are sealed with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`, key id stored) with associated
data naming the row, so a copied ciphertext does not open elsewhere; they are never returned by the API. Disconnect revokes at
Google and moves pending posts to NEEDS_REAUTH. A post is created from a READY export (exact revision) as DRAFT and must be
approved by an owner/admin or an editor with `can_publish` before it can be scheduled. Scheduling takes a wall-clock time and
an IANA zone; a time skipped by DST is rejected and a repeated one requires choosing earlier/later. Upload uses the resumable
protocol: the session URI is sealed and stored before any byte is sent, `final_chunk_sent` is set before the last chunk, and
every attempt first asks YouTube for the session's status. A lost reply is therefore reconciled (the video id comes back from
the status check) instead of re-uploaded. If the last chunk went out and YouTube can no longer answer (session expired), the
post becomes UNKNOWN_EXTERNAL_RESULT and a person resolves it (video id → verified with `videos.list`, or "not published" →
back to APPROVED); such a post cannot be canceled. Processing is polled with `videos.list` until processed/failed/rejected.

## D-034 — A separate Node integrations worker holds provider secrets (2026-12-03)
`publish.upload` jobs run in `pnpm dev:integrations` (TypeScript, same Postgres queue rules: SKIP LOCKED, heartbeat, bounded
backoff, stale recovery scoped to its own job types). The Python media worker never sees OAuth tokens or the token key, and the
API process never uploads. The same process runs billing reconciliation. Python stale recovery is now scoped to media job types.

## D-035 — Entitlements are denormalised onto the workspace (2026-12-03)
`organizations.entitlement_plan`, `entitlements` (jsonb) and `entitlement_version` are written only by billing reconciliation and
bumped only when the plan actually changes. Project creation rejects an interval longer than the plan allows
(403 `entitlement.source_too_long`); the media worker's job claim reads `analyze_concurrency` from the workspace (falling back
to `ANALYZE_CONCURRENCY_PER_ORG`). Free: 30 min per project, 2 analyses at once, starter units only. Creator: 120 min, 4 at once,
300 units per paid period.

## D-036 — Databases are UTF-8, enforced (2026-12-03)
**Context.** M8 found that `pnpm dev:db` had created `ulixes` and `ulixes_test` as WIN1252 on Windows (initdb takes the
system locale). Devanagari, emoji and most non-Latin captions could not be stored; every earlier test used Latin text.
**Decision.** initdb runs with `--encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8`; databases are created
with `UTF8_DB` options; `migrate()` refuses a non-UTF-8 database; preflight and the `database_not_utf8` alarm report it;
`pnpm db:convert-utf8` converts an existing database through a verified backup and rename (old one kept).
**Consequences.** Byte-order (`C`) collation everywhere: sorting is by code point, not language rules. Tests cover a
Devanagari/Hinglish/emoji round trip and the LATIN1 refusal.

## D-037 — Logical backups with verification, not pg_dump (2026-12-03)
**Context.** The embedded PostgreSQL ships no `pg_dump`/`psql`, and a backup is only worth something once a restore of it
has been checked.
**Decision.** `pnpm backup` writes each table as JSON lines from one `REPEATABLE READ READ ONLY` snapshot, copies the
objects, and records migrations and per-file SHA-256 in a manifest. Restore requires an empty target, loads in one
transaction with triggers off, resets sequences. `backup:verify` restores into a scratch database and compares per-table
content hashes (order and collation independent) and objects, writing `verified.json` for the `backup_stale` alarm.
**Consequences.** Works against any PostgreSQL 17 without client tools; slower than `pg_dump` for very large databases
(measured: 748 rows + 406 MB of objects in 6 s). Not point-in-time: a hosted deployment should add WAL archiving.
Objects written during a backup may be missing from it.

## D-038 — Operations surface: alarms, metrics, preflight (2026-12-03)
**Decision.** One snapshot of database, queue, worker heartbeat, webhooks, publishing, credits, disk and backup state is
evaluated against fixed thresholds by `pnpm ops:alarms` (exit code for schedulers) and exposed as Prometheus text at
`GET /metrics` (open in development; production requires `METRICS_TOKEN` and answers 404 without one). Every alarm names
a RUNBOOK section (a test enforces that the section exists). `pnpm preflight --production` checks configuration before a
deployment and never prints secret values. The web app proxies only `/api/v1/*` and `/api/storage/*`; `/health`, `/ready`
and `/metrics` are reachable only on the API's internal address.
**Consequences.** No built-in notification: an external scheduler or Prometheus must page a person.

## D-039 — Generated OpenAPI from the route table (2026-12-03)
**Decision.** `pnpm openapi` builds the app without a database, reads every route's JSON Schema and guard (requireUser /
requireOrg with its minimum role) and writes `docs/openapi.json`. `pnpm check` fails when the file is stale.
**Consequences.** Request shapes are exact (they are the validation schemas). Response bodies are not schema-validated by
the server, so the document gives status codes and the shared error envelope, not response schemas.

## D-040 — Deployment: verified as processes, containers written but unbuilt; D-002 revisited (2026-12-03)
**Decision.** The supported deployment for now is one machine running the production builds (`pnpm start:api`,
`start:web`, `start:worker`, `start:integrations`) against PostgreSQL 17 and a local storage directory. Container
definitions (`infra/docker`) are provided but marked UNTESTED: this machine has no Docker. `TRUST_PROXY` makes the
proxy trust configurable for container networks. An unsupported `STORAGE_DRIVER` is now refused instead of silently
falling back to local storage.
**D-002 revisited.** The Postgres job queue stays: it met JOB-01 and the M8 capacity runs; Temporal would add an operated
service without fixing a measured problem. Local storage stays until a hosted deployment needs more than one machine;
that is the first change Level B hosting requires (an S3 driver behind the existing interface).

## D-041 — M9 starts with the Developer API (2026-12-03)
**Context.** Spec §13 lists eleven advanced modules, to be built one at a time. Most need evidence this project cannot
produce yet: human reviewers (highlight reels, audio cleanup, dubbing), a model key (AI edit assistant), real editor
installs (editorial export) or licensed media (B-roll, tracking fixtures). The Developer API's required evidence
(authorization, rate and idempotency tests) can be produced completely here, and outbound webhooks build on it.
**Decision.** Workspace API keys `ulx_<prefix>_<secret>`: prefix stored for lookup, only sha256(secret) stored (the
secret has 256 bits of entropy, so a slow hash adds nothing). A key acts for the member who created it with
min(creator's current role, scope role); `read` = viewer, `write` = editor; admin and owner actions are never reachable.
Keys reach only an allowlist of route patterns (uploads, assets, projects, clips, exports, jobs, recipes, brand kits,
usage), so new routes are closed to keys by default. Bearer requests ignore cookies and skip the CSRF check (no ambient
authority). Quotas are fixed one-minute windows in Postgres (shared across API processes). Every authenticated key
request is logged with the route pattern, status and error code only, kept 30 days.
**Consequences.** One idempotency namespace per (workspace, creator), shared by that member's keys and session. No
per-endpoint scopes or third-party OAuth apps. Outbound webhooks are the next module.

## D-042 — Outbound webhooks use a transactional delivery queue (2026-12-04)
**Context.** The owner requested continuing code without adding provider credentials and maintaining a manager-ready work record. This resumes the previously deferred outbound webhook module; the other M9 modules remain separate work.
**Decision.** Project/export terminal-state triggers enqueue small versioned payloads transactionally. The Node integrations worker sends timestamped HMAC-SHA256 signatures, uses eight bounded attempts and 60-second claim leases with completion fencing. At-least-once delivery requires receiver event-ID deduplication. Management is owner/admin session-only, with encrypted signing secrets using the existing TOKEN_ENCRYPTION_KEY. Creation is disabled without that key. Settings exposes creation, disable, delivery history and failed-delivery replay.
**Security.** Allow only public IPv4 HTTPS port 443; resolve each attempt and pin the checked address to the socket. No redirects, URL credentials/query strings, response-body logging or arbitrary auth headers. Narrow the pre-existing CSRF exemption from all `/v1/webhooks/*` paths to the exact Stripe callback. Cover signature alteration/expiry, destination rejection, DNS rebinding, pinned transport, transactional rollback, tenant isolation, retry exhaustion, lease recovery, disable fencing and concurrent claims with local tests.
**Consequences.** IPv6-only destinations, automatic secret rotation, per-attempt history, retention and queue alarms are not included. API histories are bounded lists. A disabled endpoint may have an in-flight request already on the network. Browser acceptance and an actual public HTTPS receiver remain unverified; this module does not close M7/M8. See `outbound-webhooks.md` and `WORK_RECORD.md`.

## D-043 — Split-screen is a versioned, reversible two-region layout (2026-12-04)
**Context.** The owner selected split-screen layouts as the next pending feature, with external credentials/testing still deferred.
**Decision.** Add composition version 2 for a clip-wide layout: two normalized rectangles from the existing single source, stacked or side-by-side. `layout.set` creates normal revisions; removing a layout returns to version 1 and exposes preserved single-view crop tracks. Existing undo/redo and export snapshot machinery applies. Rectangles are fitted with black padding to avoid stretching. Captions remain on the combined canvas; original audio is used once. Renderer cache version changes to `render-v2-layouts`.
**Consequences.** No multi-camera synchronization, active-speaker selection, animated panel tracking, per-span layouts or picture-in-picture is implied. Keep the UI explicit about fixed clip-wide regions. Deploy API/web/worker together: old renderers ignore layouts and must not consume new layout jobs. No schema migration or new credentials are required. Shared TS/Python validation cases, edit tests, an API snapshot test and real FFmpeg golden-pixel/timing tests cover the new contract. Browser and moving-human footage acceptance remain pending.

## D-044 — Prioritize editing; highlight reels are one explicit timeline edit (2026-12-04)
**Context.** The owner deferred further API/webhook feature work and requested other pending tasks. Continue the media editor without external credentials.
**Decision.** Add a manual same-source highlight reel builder through `timeline.set_spans` on the existing editor operation route. The saved clip becomes the reel; no new endpoint or separate clip creation workflow. The entire ordered draft is one reversible revision. Retained IDs preserve clipped crop tracks; new moments use fit framing. Captions, layout, audio and revision-pinned exports reuse the current pipeline.
**Consequences.** Source-time labels, surrounding speech/transcript, order controls and an explicit out-of-order notice support human review without pretending to preserve meaning automatically. No cross-source composition, automatic curation, transitions or music. Drafts are browser-local until Save; stale drafts cannot be submitted from the builder. Human review and browser acceptance remain open even when automated persistence/render tests pass.
