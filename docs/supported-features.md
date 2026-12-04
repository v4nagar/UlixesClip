# Supported features

Status of user-facing capabilities, updated 2026-12-04 for M9 outbound webhooks, split-screen layouts and highlight reels. Statuses:

- **working**: built, and verified by automated tests and a live run on this machine (evidence in [BUILD_STATUS.md](BUILD_STATUS.md)).
- **experimental**: built and tested, but only on synthetic input or against local fakes of a provider; do not promise it to customers yet.
- **disabled**: built, off unless an operator configures it.
- **unimplemented**: not built.

Limits are the configured defaults (see `.env.example`) or measured values from [BENCHMARK.md](BENCHMARK.md).

## Accounts and workspaces

| Feature | Status | Limits and notes |
|---|---|---|
| Sign up, sign in, sign out (email + password, cookie session) | working | No email verification, no password reset by email (no email provider). Sign-in throttling is per API process |
| Workspaces, roles owner / admin / editor / viewer | working | Members must already have an account; no email invitations |
| Workspace isolation | working | Every `/v1` route with an id is swept by an automated test (AUTH-01); viewers cannot write (AUTH-02) |
| SSO, 2FA | unimplemented | |

## Sources and projects

| Feature | Status | Limits and notes |
|---|---|---|
| Resumable multipart upload (MP4/MOV/MKV/WebM) | working | Interrupted uploads resume; checksum verified. Free plan: sources up to `FREE_MAX_SOURCE_MINUTES` |
| Validation (ffprobe): corrupt, truncated, rotated, silent, audio-only, oversized | working | Variable-frame-rate sources are detected but no VFR fixture has been tested |
| Import from URL (YouTube etc.) | unimplemented | Deliberately (spec §7) |
| Projects with a Recipe (language, clip length, aspect, count, focus prompt) | working | Recipe and Brand Kit are snapshotted at creation; later edits never change existing projects |
| Processing units (credits): reserve, settle, release, expiry | working | Local policy `local-dev-1` (120 starter units); more only via `pnpm credits:grant` or a paid plan |
| Deleting projects, sources, exports; retention sweep | working | Access revoked immediately; files removed by the sweeper within ~10 min (1 h grace for orphans) |

## Analysis

| Feature | Status | Limits and notes |
|---|---|---|
| English transcription (faster-whisper `small`, CPU) | experimental | Measured on synthetic TTS speech only: 1.3 % WER, 0.39× real time on this CPU. Real speakers are unmeasured (ASR-01 open) |
| Hindi / Hinglish transcription | experimental | Code path exists (`language: hi` / `auto`); never measured. Devanagari captions render correctly (RENDER-01) |
| Baseline clip suggestions (structure: sentences, pauses, coverage, length, focus keywords) | working | Makes no claim about content quality or virality |
| Model-assisted suggestions (Claude) | disabled | `CURATION_MODE=model` + `ANTHROPIC_API_KEY`. Tested against a fake client only; never run live |
| Long sources | working | One ASR pass, no chunked checkpoints: about 0.4× source duration on `small` here (a 2 h source ≈ 50 min) |

## Editing and output

| Feature | Status | Limits and notes |
|---|---|---|
| Editor: caption corrections, cut, trim, reorder, crop keyframe, gain, Brand Kit | working | Numeric trims (no waveform or drag handles); one crop keyframe per segment |
| Split-screen: stacked / side-by-side | experimental | Two fixed source rectangles from one uploaded video; editable, undoable, previewed and exported. Synthetic render tests; browser and real-speaker acceptance pending. No automatic speaker tracking or separate camera files |
| Highlight reel builder | experimental | Manual ordered moments from one source, context playback, add/remove/reorder, undo/redo and existing exports. Local tests; browser and human context/chronology review pending |
| Undo / redo / restore with revision history; concurrent-edit protection | working | History is per clip, shared by all editors (EDIT-01, EDIT-02) |
| Preview render per saved revision | working | 14 s median for a ~40 s clip here; renders for superseded revisions are discarded |
| Automatic face framing | experimental | Verified on a still portrait composited onto synthetic shots; never on real talking-head footage; does not pick the active speaker |
| Export: 1080×1920 / 1080×1080 / 1920×1080 H.264 + AAC, burned or no captions, SRT and VTT | working | ~1.1× clip duration on this CPU; one render at a time per worker |
| Brand Kits: caption style (font size, colours, margins) | working | One bundled font family; no logos, overlays, intros or font uploads |

## Commercial

| Feature | Status | Limits and notes |
|---|---|---|
| Paid plan (Stripe Checkout, portal, webhooks, entitlements) | disabled / experimental | Off without Stripe keys. Tested only against a local fake of the documented API; Stripe test-mode run pending credentials |
| YouTube publishing (OAuth, approval, scheduling with time zones, resumable upload) | disabled / experimental | Off without Google OAuth settings. Never posted to real YouTube; sandbox run pending credentials |
| Other social networks, team billing seats, coupons, tax | unimplemented | |

## Developer API (M9)

| Feature | Status | Limits and notes |
|---|---|---|
| Workspace API keys (read / write), hashed, expiring, revocable | working | Admins create them in Settings → API keys; at most 20 active per workspace. Never more than the creator's role |
| Key access to uploads, projects, clips, exports, Recipes, Brand Kits, usage | working | Members, billing, publishing, workspace settings and keys are never reachable with a key |
| Per-key quota (requests per minute) with rate-limit headers | working | 1–6000 per minute; shared across API processes |
| Request log per key (30 days) | working | Route pattern, status, error code and duration only |
| OpenAPI documentation with key scopes | working | `docs/openapi.json`, guide in `docs/developer-api.md` |
| Outbound webhooks | experimental / disabled without encryption key | Implemented 2026-12-04: project/export terminal events, signatures, retries, admin controls and delivery history. Local automated tests; real HTTPS receiver and browser acceptance pending. See `outbound-webhooks.md` |
| OAuth apps for third parties, SDKs | unimplemented | |

## Operations

| Feature | Status | Limits and notes |
|---|---|---|
| Local single-machine deployment (`pnpm start:*`) | working | |
| Backup, verified restore, UTF-8 conversion | working | Logical backup (rows + objects) with checksums; verified by restoring into a scratch database |
| Alarms (`pnpm ops:alarms`, `/metrics` for Prometheus) | working | Needs an external scheduler or scraper to page anyone; nothing pages by itself |
| Deployment preflight (`pnpm preflight --production`) | working | |
| Container images and compose file | experimental | Written, never built (no Docker on the build machine) |
| Cloud object storage | unimplemented | Only the local filesystem driver works; API and worker must share a directory |
| Horizontal scaling (several API or worker processes) | experimental | Job claiming is safe by design (row locks); never load-tested with more than one worker |
