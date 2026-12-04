# UlixesClip

Turn long talking-head videos (interviews, lessons, webinars, podcasts) into short, captioned, vertically reframed clips
that you can correct, trim, reorder, reframe and export — running entirely on your own machine.

- Product/engineering spec: [docs/SPEC.md](docs/SPEC.md)
- Progress, evidence and known limitations: [docs/BUILD_STATUS.md](docs/BUILD_STATUS.md)
- Deviations from the spec: [docs/DECISIONS.md](docs/DECISIONS.md)
- Operating the stack (alarms, backups, upgrades, stuck jobs, failed renders, cleanup): [docs/RUNBOOK.md](docs/RUNBOOK.md)
- What is supported, experimental or missing: [docs/supported-features.md](docs/supported-features.md)
- Measured speed and accuracy on this hardware: [docs/BENCHMARK.md](docs/BENCHMARK.md)
- Deploying (verified as processes; containers written but unbuilt): [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- HTTP API (generated): [docs/openapi.json](docs/openapi.json); using it with API keys: [docs/developer-api.md](docs/developer-api.md)
- Outbound webhooks: [setup and receiver contract](docs/outbound-webhooks.md); [manager work record](docs/WORK_RECORD.md)
- Split-screen: [editor workflow and limits](docs/split-screen-layouts.md)
- Highlight reels: [selection, context review and saving](docs/highlight-reels.md)
- Original research and starter pack (reference only): [docs/reference/](docs/reference/)

## What works locally (Level A) and what is not connected

| Area | Status |
|---|---|
| Accounts, workspaces, members and roles (owner/admin/editor/viewer), tenant isolation | Local, real (members are added by email if they already have an account) |
| Recipes (saved settings) and Brand Kits (caption style), versioned | Local, real |
| Processing units (credits): reserve, charge, return, expiry, usage page | Local policy, real |
| Plans and entitlements (Free / Creator: source length, analysis concurrency, units per period) | Enforced locally. Paid plans come only from reconciled Stripe state |
| Billing: Stripe Checkout, customer portal, signed webhooks, reconciliation | Implemented and tested against a local fake of the documented API. **Stripe test-mode sandbox run pending credentials** (see BUILD_STATUS) |
| Publishing: YouTube (OAuth + PKCE, approval, scheduling with time zones, resumable upload, unknown-result recovery) | Implemented and tested against a local fake of the documented API. **Never posted to real YouTube; sandbox run pending credentials** |
| Resumable multipart upload, ffprobe validation, proxy + thumbnail | Local, real (FFmpeg) |
| Speech recognition | Local, real ([faster-whisper](https://github.com/SYSTRAN/faster-whisper) on CPU; model downloaded once) |
| Clip suggestions | Local rule-based baseline. **Model-assisted curation is implemented but was never run live** (needs `ANTHROPIC_API_KEY`, optional extra) |
| Vertical previews, burned-in captions, exports (MP4 + SRT + VTT) | Local, real (FFmpeg/libx264) |
| Editor: word corrections, cut, trim, reorder, crop, undo/redo, conflict-safe saves | Local, real |
| Retention, deletion, crash recovery, cleanup sweeper | Local, real |
| Object storage | Local filesystem behind signed URLs. **No S3 driver** (any other `STORAGE_DRIVER` is refused) |
| Backups, alarms, metrics, deployment preflight | Local, real (online backup verified by a restore; `pnpm ops:alarms`; `pnpm preflight --production`) |
| Developer API: workspace API keys (read/write), quotas, request logs | Local, real (M9) |
| Outbound webhooks: signed project/export events, retries, admin controls | Implemented, local automated tests. Needs `TOKEN_ENCRYPTION_KEY` and integrations worker; real HTTPS receiver/browser acceptance pending |
| Email (verification, invites), SSO, other social networks | **Not implemented** |

## Layout

```
frontend/        Next.js UI; proxies /api to the backend
backend/
  api/           Fastify HTTP API: auth, workspaces, uploads, projects, clips/edits, exports, signed media URLs
packages/
  contracts/     canonical JSON Schemas, generated TS types, shared test fixtures
  timeline/      composition model, source<->output time mapping, typed edit operations, history replay
  db/            migration runner, Postgres client, embedded dev Postgres
  media/         Python media worker: probe, ASR, preview/export rendering
infra/migrations versioned SQL (applied by `pnpm db:migrate` and on API start)
scripts/         setup helpers, speech fixture generator, end-to-end scripts per milestone
hosting/         separate frontend/backend deployment templates
```

For separate servers, run `pnpm package:hosting` and use the two independent output folders. See [separate hosting instructions](docs/SEPARATE_HOSTING.md).

## Prerequisites

- Node 22+ (24 tested) and pnpm 10 (`corepack enable` or `npm i -g pnpm@10`)
- Python 3.11+ (3.13 tested) on PATH as `python` (Windows) / `python3`
- FFmpeg with libx264 and libass (`winget install Gyan.FFmpeg`, `brew install ffmpeg`, `apt install ffmpeg`), on PATH or set
  `FFMPEG_PATH` / `FFPROBE_PATH` in `.env`
- ~2 GB free disk for the speech model, database and media. No Docker, no admin rights, no paid API needed.
- **Clone into a path without spaces** (e.g. `D:\UlixesClip`). On Windows the embedded PostgreSQL cannot initialise its
  cluster under a path such as `C:\Users\Jane Doe\...`; `pnpm dev:db` says so if it happens.

Tested on Windows 10 (PowerShell). The scripts are cross-platform Node/Python; the speech fixture generator is Windows-only.

## First run from a clean checkout

```powershell
git clone <this repository> UlixesClip
```

```powershell
cd UlixesClip
```

```powershell
pnpm install
```

```powershell
pnpm setup:py
```

```powershell
Copy-Item .env.example .env
```

`pnpm setup:py` creates `backend/media/.venv` and installs the worker. Download the speech model once (`small` is the
default in `.env`, ~485 MB; `tiny` is ~75 MB and is what the automated tests use):

```powershell
pnpm models:download small
```

```powershell
pnpm models:download tiny
```

### Start the stack — one terminal each, in this order

```powershell
pnpm dev:db
```

```powershell
pnpm db:migrate
```

```powershell
pnpm dev:api
```

```powershell
pnpm dev:worker
```

```powershell
pnpm dev:web
```

If billing, publishing, or outbound webhooks are configured (below and [webhook setup](docs/outbound-webhooks.md)):

```powershell
pnpm dev:integrations
```

`pnpm dev:db` runs an embedded PostgreSQL 17 (data in `.data/postgres`, port 54329) and creates the `ulixes` and
`ulixes_test` databases. The API listens on 127.0.0.1:4000 (`/health`, `/ready` with queue metrics); the browser only talks
to http://localhost:3000, which proxies `/api`.

Open http://localhost:3000, create an account (sign-up creates your workspace), then **New project** → upload a video of
someone speaking (MP4/MOV/MKV/WebM, up to 2 h / 5 GB) → choose language, clip length and aspect → **Create**. The project
page shows the real stages (Transcribing → Finding clips → Rendering previews → Ready). Open a clip to edit it and export.

A 2-minute speech video takes roughly 1 minute to reach Ready with the `small` model on a 4-core CPU; each export takes
about as long as the clip plays.

### Optional: a rights-free speech video for trying it out (Windows)

```powershell
pnpm fixtures:speech
```

This writes `.data/fixtures/three-habits.mp4` (≈2 min, synthesized voice over a test pattern) from
`fixtures/speech/three-habits.txt`. A synthesized voice is not a substitute for real human speech when judging accuracy.

## Checks

```powershell
pnpm check
```

```powershell
pnpm test:db
```

- `pnpm check`: generate types, build, typecheck, unit tests (TypeScript and Python, including real FFmpeg renders). No
  database needed.
- `pnpm test:db`: needs `pnpm dev:db` running. **Drops and recreates** the schema of `TEST_DATABASE_URL`, then runs the
  database invariants, the API integration suite (including the cross-tenant sweep over every route) and the worker job
  tests (including crash injection, retries, cancellation and the cleanup sweeper). The real-ASR tests are skipped, and
  reported as skipped, when the `tiny` model is not downloaded.

End-to-end scripts against the **running** stack (they create their own account; credentials go to the gitignored
`.data/e2e-account.txt`):

```powershell
node --env-file=.env scripts/e2e-m4.mjs .data/fixtures/three-habits.mp4
```

## Configuration (`.env`)

All settings have working local defaults in [.env.example](.env.example). The ones you are most likely to change:

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` / `TEST_DATABASE_URL` | embedded Postgres on :54329 | Test URL must contain `test`; its schema is dropped on every test run |
| `AUTH_SECRET` | `change-me-dev-only` | Session signing secret; production startup rejects the placeholder |
| `STORAGE_LOCAL_DIR` | `.data/objects` | Where uploads, previews and exports are stored |
| `FFMPEG_PATH` / `FFPROBE_PATH` | from PATH | FFmpeg binaries |
| `ASR_MODEL` | `small` | `tiny`, `base`, `small`, `medium` (download it first with `pnpm models:download <name>`) |
| `ASR_DEVICE` / `ASR_COMPUTE_TYPE` | `cpu` / `int8` | faster-whisper device settings |
| `ANALYZE_CONCURRENCY_PER_ORG` | `2` | Analyses running at once per workspace |
| `CURATION_MODE` | `baseline` | `model` uses Claude for clip selection (needs `ANTHROPIC_API_KEY` and `pip install -e "backend/media[model-curation]"`); falls back to baseline. Not verified live |
| `SOURCE_RETENTION_DAYS` | `30` | Source videos are deleted automatically after this many days; clips, transcripts and finished exports stay |
| `SWEEP_INTERVAL_SECONDS` | `600` | How often the worker runs the retention/cleanup sweep (`0` disables; run `pnpm sweep` by hand instead) |
| `MAX_SOURCE_BYTES` / `MAX_SOURCE_DURATION_US` | 5 GiB / 2 h | Upload limits |
| `UPLOAD_PART_BYTES` | 8 MiB | Multipart part size |
| `FREE_MAX_SOURCE_MINUTES` / `PLAN_CREATOR_*` | `30` / 300 units, 120 min, 4 | Plan limits |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_PRICE_CREATOR` | empty | Stripe **test mode** billing; live keys are refused |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `TOKEN_ENCRYPTION_KEY` | empty | YouTube publishing; tokens are encrypted with the key |
| `STARTER_CREDIT_UNITS` / `STARTER_CREDIT_DAYS` | `120` / `365` | Processing units every new workspace gets, and how long they last. 1 unit = 1 started minute processed. `0` gives none |

## Billing (Stripe test mode) — optional

Without Stripe settings the app runs normally and every workspace is on the Free plan. To try billing you need a Stripe
account in **test mode** (no real charges) and the [Stripe CLI](https://docs.stripe.com/stripe-cli):

1. In the Stripe dashboard (test mode) create a product with a recurring price; copy its `price_...` id into
   `STRIPE_PRICE_CREATOR`, and the test secret key (`sk_test_...`) into `STRIPE_SECRET_KEY` in `.env`.
2. Forward webhooks to the local API and copy the printed `whsec_...` into `STRIPE_WEBHOOK_SECRET`:

```powershell
stripe listen --forward-to localhost:4000/v1/webhooks/stripe
```

3. Restart `pnpm dev:api`, start `pnpm dev:integrations`, then **Settings → Billing → Upgrade** as the workspace owner and
   pay with a Stripe test card. The plan changes only after the signed webhook (or the periodic reconciliation,
   `pnpm billing:reconcile`) confirms the subscription; units are granted once per paid invoice.

## Publishing to YouTube — optional

Needs a Google Cloud project with the **YouTube Data API v3** enabled and an OAuth client of type *Web application*
whose authorized redirect URI is `http://localhost:3000/api/v1/social/youtube/callback`. While the OAuth consent screen
is in *Testing*, add your Google account as a test user. Put the client id/secret into `GOOGLE_CLIENT_ID` /
`GOOGLE_CLIENT_SECRET`, generate `TOKEN_ENCRYPTION_KEY` (command in `.env.example`), restart the API and run
`pnpm dev:integrations` (it performs the uploads; the media worker never sees OAuth tokens).

Then **Publishing → Connect a YouTube channel**, create a post from a finished export, approve it, and publish now or
schedule it in any time zone. Use *Private* visibility while testing. Google may restrict uploads from unverified API
projects; see Google's audit documentation before relying on public uploads.

## Operations

```powershell
pnpm backup .dataackups	oday
```

```powershell
pnpm backup:verify .dataackups	oday
```

```powershell
pnpm ops:alarms
```

```powershell
pnpm preflight --production
```

- `backup` / `backup:verify` / `restore`: online backup of the database and media with checksums; verify restores it into
  a scratch database and compares (RUNBOOK "Back up and restore").
- `ops:alarms`: every alarm with its RUNBOOK section; exit 2 critical, 1 warning. `/metrics` on the API for Prometheus.
- `preflight`: configuration and dependency checks; `--production` applies production rules.
- `db:status`, `db:migrate`, `db:convert-utf8 <database>`: migrations and the one-time UTF-8 conversion for databases
  created before M8 (RUNBOOK "Database encoding"; `pnpm preflight` tells you if you need it).
- `seed`: two isolated demo workspaces (owner, editor, viewer each, a Recipe and a Brand Kit) through the running API;
  passwords go to the gitignored `.data/seed-accounts.txt`. `pnpm seed -- --media .data/fixtures/three-habits.mp4` also
  starts a project.
- `openapi`: regenerate `docs/openapi.json` after changing a route (`pnpm check` fails while it is stale).
- `bench:asr`, `bench`: the measurements in docs/BENCHMARK.md (the second needs the running stack).
- Production processes: `pnpm build && pnpm build:web`, then `pnpm start:api`, `start:web`, `start:worker`,
  `start:integrations` (docs/DEPLOYMENT.md).

## Stopping and cleaning up

Stop the terminals with Ctrl+C (the worker finishes nothing half-way: an interrupted job is retried on the next start).
Delete `.data/` to remove the local database, uploaded media, exports and downloaded models.
