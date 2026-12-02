# UlixesClip

Turn long videos (interviews, lessons, webinars, podcasts) into short, captioned, reframed clips.

- Product/engineering spec: [docs/SPEC.md](docs/SPEC.md)
- Progress and evidence: [docs/BUILD_STATUS.md](docs/BUILD_STATUS.md)
- Deviations from the spec: [docs/DECISIONS.md](docs/DECISIONS.md)
- Original research and starter pack (reference only): [docs/reference/](docs/reference/)

## Layout

```
apps/
  web/           Next.js UI (login, projects, create/upload, project detail); proxies /api to the API
  api/           Fastify HTTP API: auth, workspaces, resumable uploads, projects, jobs, signed media URLs
packages/
  contracts/     canonical JSON Schemas, generated TS types, shared test fixtures
  timeline/      source<->output time mapping, composition validation, typed edit operations
  db/            migration runner, Postgres client, embedded dev Postgres
workers/media/   Python worker: Postgres job queue, asset validation (ffprobe/decode), proxy + thumbnail; ASR/curation/render next
infra/migrations versioned SQL
```

## Prerequisites
Node 22+ (24 tested), pnpm 10, Python 3.11+ (3.13 tested), FFmpeg (`winget install Gyan.FFmpeg`; on PATH, or set
`FFMPEG_PATH`/`FFPROBE_PATH` in `.env`).
No Docker or admin rights required for development.

## Setup

```powershell
pnpm install
pnpm setup:py
Copy-Item .env.example .env
```

## Run the dev database (separate terminal; Ctrl+C to stop)

```powershell
pnpm dev:db
```

```powershell
pnpm db:migrate
```

## Run the app (one terminal each, after the database is running)

```powershell
pnpm dev:api
```

```powershell
pnpm dev:worker
```

```powershell
pnpm dev:web
```

Open http://localhost:3000, create an account, upload a video. The API listens on 127.0.0.1:4000 (health: `/health`,
readiness: `/ready`); the browser only talks to :3000, which proxies `/api`. Projects stay **queued** until the M2 analysis worker exists.

End-to-end smoke test against the running stack:

```powershell
node scripts/e2e-m1.mjs path	oideo.mp4
```

## Checks

```powershell
pnpm check
```

```powershell
pnpm test:db
```

`pnpm check` = generate types, build, typecheck, unit tests (TS + Python, incl. real FFmpeg). `pnpm test:db` needs the dev
database running and **drops and recreates** the schema of `TEST_DATABASE_URL` (DB invariants, API integration, worker jobs).

## Cleanup
Stop the dev servers and `pnpm dev:db`, then delete `.data/` to remove the local database and uploaded media.
