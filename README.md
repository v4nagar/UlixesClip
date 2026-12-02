# UlixesClip

Turn long videos (interviews, lessons, webinars, podcasts) into short, captioned, reframed clips.

- Product/engineering spec: [docs/SPEC.md](docs/SPEC.md)
- Progress and evidence: [docs/BUILD_STATUS.md](docs/BUILD_STATUS.md)
- Deviations from the spec: [docs/DECISIONS.md](docs/DECISIONS.md)
- Original research and starter pack (reference only): [docs/reference/](docs/reference/)

## Layout

```
apps/            web (Next.js) and api (Fastify) — from M1
packages/
  contracts/     canonical JSON Schemas, generated TS types, shared test fixtures
  timeline/      source<->output time mapping, composition validation, typed edit operations
  db/            migration runner, Postgres client, embedded dev Postgres
workers/media/   Python worker: timing/validation now; ingest, ASR, curation, render next
infra/migrations versioned SQL
```

## Prerequisites
Node 22+ (24 tested), pnpm 10, Python 3.11+ (3.13 tested), FFmpeg on PATH (`winget install Gyan.FFmpeg`).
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

## Checks

```powershell
pnpm check
```

```powershell
pnpm test:db
```

`pnpm check` = generate types, typecheck, TS unit tests, Python tests. `pnpm test:db` needs the dev database running and
**drops and recreates** the schema of `TEST_DATABASE_URL`.

## Cleanup
Stop `pnpm dev:db`, then delete `.data/` to remove the local database and stored media.
