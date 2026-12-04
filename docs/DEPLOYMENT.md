# Deployment

For independent frontend/backend server packages, start with [SEPARATE_HOSTING.md](SEPARATE_HOSTING.md). Run `pnpm package:hosting` to produce two complete build folders. The instructions below retain the original whole-checkout deployment option.

What has been verified, and what has not:

| Path | Status |
|---|---|
| Single Windows machine, production builds started with `pnpm start:*` (no containers) | Verified in M8 (docs/evidence/m8) |
| Container images and `infra/docker/compose.yml` | **Written, never built or run.** There was no Docker on the build machine. Treat them as a starting point and run the checklist below on the first real build. |
| Cloud object storage (`STORAGE_DRIVER` other than `local`) | Not implemented. API and worker must share one directory. |
| More than one API or worker instance | Not tested. The sign-in throttle is in memory (per API process); jobs are claimed safely with row locks, so several workers should work, but that is unmeasured. |
| Public deployment | Never done. |

## Processes

| Process | Start | Needs |
|---|---|---|
| Database | PostgreSQL 17, UTF-8 (`--encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8`) | The API refuses a non-UTF-8 database |
| API | `pnpm start:api` (runs `backend/api/dist/server.js`; migrates on start unless `MIGRATE_ON_START=false`) | `pnpm build` first |
| Web | `pnpm start:web` | `pnpm build:web` first; **`API_INTERNAL_URL` is read at build time** (Next.js fixes rewrites when it builds) |
| Media worker | `pnpm start:worker` | FFmpeg/FFprobe, an ASR model (`pnpm models:download small`), the same storage directory as the API |
| Integrations worker | `pnpm start:integrations` | Only does work when Stripe or YouTube is configured |
| Alarms | `pnpm ops:alarms` every 5 minutes from a scheduler; exit 2 = critical, 1 = warning | RUNBOOK "Alarms" |
| Backups | `pnpm backup <dir>` then `pnpm backup:verify <dir>` daily | RUNBOOK "Back up and restore" |

Only the web server is public. It proxies `/api/v1/*` and `/api/storage/*` to the API; `/health`, `/ready` and
`/metrics` stay on the API's internal address. Terminate TLS in front of the web server.

## Environment

Start from `.env.example`. Before every deployment and after every change to it:

```
pnpm preflight --production
```

It fails on: placeholder or short `AUTH_SECRET`, non-https `APP_ORIGIN`, missing `METRICS_TOKEN`, `DEV_AUTH_BYPASS`, a
tracked `.env`, an unreachable or non-UTF-8 database, pending or edited migrations, unwritable storage, missing
FFmpeg/FFprobe/ASR model, and half-configured Stripe or Google settings. It warns on a superuser database role and a
remote database without `sslmode=require`. It never prints secret values.

Behind a reverse proxy, set `TRUST_PROXY` to the proxy's address (or a comma-separated list / CIDR) so sign-in
throttling sees the visitor's address and not the proxy's. The default trusts only `127.0.0.1` (web server and API on
one host).

## Container checklist (first real build)

1. `docker compose -f infra/docker/compose.yml build`: all four images build.
2. `up -d`, then `docker compose exec api node backend/api/dist/ops/cli.js preflight --production`: no failures.
3. `docker compose exec worker python -m ulixes_media.models download small` (once; the `models` volume keeps it).
4. Sign up through the TLS proxy, upload the synthetic fixture (`pnpm fixtures:speech` on a Windows machine, or any
   video you own), reach an export, download it.
5. `pnpm backup` / `backup:verify` against the container database, with `STORAGE_LOCAL_DIR` pointing at the `data`
   volume, then restore into a fresh stack.
6. Record what happened in docs/BUILD_STATUS.md and remove "UNTESTED" from the files that passed.
