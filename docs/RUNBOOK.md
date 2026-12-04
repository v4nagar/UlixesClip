# UlixesClip runbook

How to inspect and recover the stack (PostgreSQL, local or S3 object storage; see docs/DEPLOYMENT.md).
All commands run from the repository root with `pnpm dev:db` running. `pnpm db:sql "<query>"` runs one SQL statement
against `DATABASE_URL` and prints the rows; it is an operator tool with full database access, so use it with care.

## How work flows

```
upload → asset.probe → project.analyze (ASR + curation) → clip.preview (per clip) → READY
edit (revision N) → clip.preview for N            export (fixed revision) → export.render → READY (MP4 + SRT + VTT)
```

Every job is a row in `jobs`. A worker claims a job, heartbeats every few seconds while it runs, and publishes files to
`.data/objects` before committing the result in one transaction. If a worker dies (crash, kill, reboot) its job's heartbeat
goes stale after `stale_after_seconds` (120 s). The next worker loop requeues it (`RETRY_WAIT`), up to `max_attempts` (3).
If the last attempt is lost the same way, the job is FAILED and its project, clip preview or export is settled with a
visible error, so nothing stays "processing" forever. Retries are idempotent: they reuse the same output paths, and a
committed result is never written twice.

The worker also runs the **sweeper** every `SWEEP_INTERVAL_SECONDS` (600 s). Run it by hand with `pnpm sweep`
(`pnpm sweep --grace 0` skips the one-hour grace period for orphaned files).

## Health

```powershell
curl.exe -s http://localhost:4000/ready
```

`queue.waiting` = runnable jobs not yet claimed, `oldest_waiting_seconds` = how long the oldest has waited,
`running`, `failed_last_hour`, and `last_heartbeat_at` (the latest heartbeat from any worker). If jobs are waiting and
`last_heartbeat_at` is old, no worker is running: start `pnpm dev:worker`.

## A project or export looks stuck

1. See the jobs for it (replace the id):

   ```powershell
   pnpm db:sql "SELECT id, type, state, stage, attempt, max_attempts, heartbeat_at, run_after, error FROM jobs WHERE resource_id = '<project-or-export-id>' ORDER BY created_at"
   ```

2. Read the row:
   - `QUEUED`/`RETRY_WAIT` with `run_after` in the past: no worker is free, or none is running. Check `/ready` and the
     worker terminal. Analyses are limited to `ANALYZE_CONCURRENCY_PER_ORG` per workspace, so later ones wait.
   - `RUNNING` with a recent `heartbeat_at`: still working. Long sources take roughly 0.5× real time with `small` on CPU.
   - `RUNNING` with an old `heartbeat_at`: its worker died. A running worker recovers it within one poll after 120 s.
     If no worker is running, start one.
   - `FAILED`: read `error.message`. The project page and editor show the same message.
3. A project in `CANCEL_REQUESTED` whose job is gone is moved to `CANCELED` by the sweeper after 5 minutes.

Never edit `jobs.state` by hand while a worker is running: the claim, heartbeat and commit queries rely on it.

## A render failed

- **Preview failed** (clip shows "Preview failed"): any edit or an undo/redo enqueues a fresh preview for the new
  revision. Persistent failures usually mean FFmpeg is missing libass or libx264. Run `ffmpeg -hide_banner -filters` and
  check that `subtitles`/`ass` are listed, then check the worker log for the FFmpeg stderr tail.
- **Export failed**: start a new export from the editor. Exports are pinned to a revision, so the new one renders the same
  revision you choose. Failed and canceled export files are removed by the sweeper after the grace period.
- **`source.deleted`**: the source video was deleted (by a user or by retention). Existing exports stay downloadable.
  Editing and new exports are blocked on purpose (409 `source.deleted`). Re-upload the video to work on it again.

## The worker is saturated

Symptoms: `queue.waiting` and `oldest_waiting_seconds` keep rising.

- Start a second worker in another terminal. Workers coordinate through `FOR UPDATE SKIP LOCKED`, so any number can run:
  ```powershell
  pnpm dev:worker
  ```
- Give a worker only some job types to keep previews and exports moving while long analyses run:
  ```powershell
  node scripts/run-py.mjs -m ulixes_media.worker --types clip.preview,export.render
  ```
- Use a smaller model (`ASR_MODEL=base` or `tiny`) if analysis time matters more than accuracy.

## Deleting data and retention

| Action | Access | Bytes on disk |
|---|---|---|
| Delete project (UI/API) | Gone immediately (404) | Previews and exports removed at the next sweep |
| Delete source video (project page) | Source gone; clips read-only; exports stay | Original, proxy and thumbnail removed at the next sweep. The transcript is removed once no project uses it |
| Retention (`SOURCE_RETENTION_DAYS`) | Same as "delete source video" | Same |
| Abandoned upload (session expired) | Upload gone | Staging parts removed at the next sweep |

To force cleanup now:

```powershell
pnpm sweep
```

It prints counts such as `{'projects_purged': 1, 'clip_dirs_removed': 6, ...}`. An empty `{}` means nothing to do, or
another sweeper is running (only one runs at a time).

## Processing units (credits)

Each project reserves `max(1, ceil(minutes))` units when it is created. They are charged when analysis succeeds and returned
if it fails, is canceled or the project is deleted first. A workspace with too few units gets `403 credits.insufficient` with the
required and available counts. Check balances on Settings → Usage, or:

```powershell
pnpm db:sql "SELECT o.name, credit_available(o.id) AS available FROM organizations o"
```

Give a workspace more units (expire after 365 days unless you pass a day count):

```powershell
pnpm credits:grant <workspace-id> 60 90
```

A reservation should never stay `reserved` once its project has finished. The sweeper resolves any that do and reports
`credit_reservations_reconciled`. A non-zero count means some path missed the trigger and is worth investigating:

```powershell
pnpm db:sql "SELECT r.id, r.state, p.state AS project FROM credit_reservations r JOIN projects p ON p.id = r.resource_id WHERE r.state = 'reserved'"
```

## Billing looks wrong (plan or units)

Plans come only from Stripe's state. First re-read every customer from Stripe (safe to run any time; it changes nothing that is
already right):

```powershell
pnpm billing:reconcile
```

Then compare with what Stripe says (dashboard, test mode) and what was received:

```powershell
pnpm db:sql "SELECT provider, event_id, event_type, status, attempts, error, received_at FROM webhook_receipts ORDER BY received_at DESC LIMIT 20"
```

- `failed` receipts are retried by the integrations worker and by Stripe's redelivery; the `error` column says why.
- No receipts at all: the webhook is not reaching the API (is `stripe listen` running, is `STRIPE_WEBHOOK_SECRET` the one it
  printed?). Signature failures answer 400 and are logged by the API, not stored.
- Units are granted once per paid invoice (`credit_grants.source_event_id = 'stripe:invoice:<id>'`); a missing grant for a paid
  invoice is fixed by redelivering `invoice.paid` from the Stripe dashboard. Never grant by hand for a paid invoice: the
  automatic grant would arrive later as well.

## A YouTube post needs attention

| State | Meaning | What to do |
|---|---|---|
| NEEDS_REAUTH | Google refused the stored grant (revoked, password change, expired testing-mode consent) | Publishing → Reconnect, then Retry now |
| RETRY_WAIT | Temporary failure (network, 5xx); retries with backoff | Usually nothing. If YouTube is down, wait; the session is resumed, not restarted |
| UNKNOWN_EXTERNAL_RESULT | The whole file was sent but YouTube can no longer say what happened | Check the channel in YouTube Studio. Found it → *Resolve → It's there* with the link; not there → *It's not there* (back to Approved). Never re-upload blindly |
| PLATFORM_PROCESSING for > 1 h | YouTube is still processing; polling stopped after ~1 h | *Check again* |
| FAILED | YouTube rejected the video or the request (see the message) | Fix the cause; *Retry now* |

The integrations worker must be running (`pnpm dev:integrations`) for anything to upload. Its jobs are visible with:

```powershell
pnpm db:sql "SELECT j.state, j.attempt, j.stage, j.run_after, j.error->>'code' AS error, t.state AS post FROM jobs j JOIN publish_tasks t ON t.id = j.resource_id WHERE j.type = 'publish.upload' ORDER BY j.created_at DESC LIMIT 20"
```

Losing or changing `TOKEN_ENCRYPTION_KEY` makes every stored token unreadable: the accounts move to needs-reconnect on their next
use. Revoke old grants at https://myaccount.google.com/permissions if the key leaked.

## Back up and restore

`pnpm backup` takes an online, consistent backup while everything keeps running: every table as JSON lines from one
read-only snapshot, the media objects, and a `manifest.json` with the applied migrations and a SHA-256 for every file.

```powershell
pnpm backup .data\backups\2026-12-03          # BACKUP_DIR (.data/backups) is where the alarm looks for verified backups
pnpm backup:verify .data\backups\2026-12-03   # restores into a scratch database, compares, drops it
```

`backup:verify` checks every file's checksum, restores into a new `ulixes_restore_check_*` database, compares row counts
and a content hash per table, checks every object, and lists READY assets or exports whose file is missing. It writes
`verified.json` next to the manifest; the `backup_stale` alarm reads it. A backup that was never verified does not count.
Copy verified backups off the machine: a backup on the same disk does not survive losing the disk.

Measured on the dev database (29 tables, 748 rows, 77 objects, 406 MB): backup 6 s, verify 7 s.

To restore (it replaces nothing: the target must be empty):

1. Stop the API and workers.
2. Create an empty UTF-8 database (`pnpm dev:db` creates one if missing; elsewhere
   `CREATE DATABASE ... ENCODING 'UTF8' TEMPLATE template0`) and an empty storage directory, and point `DATABASE_URL`
   and `STORAGE_LOCAL_DIR` at them.
3. `pnpm restore <backup dir>`. It refuses a damaged backup, a non-empty database or storage directory, and a backup
   made by migrations this code does not know.
4. Start the API and workers; run `pnpm ops:alarms`.

`--no-objects` backs up or restores the database only (for example when objects are copied separately). Objects written
while a backup runs may be missing from it; files under `.work-*` and `*.tmp` are skipped on purpose.

A cold copy of `.data` with everything stopped is still a valid fallback. Never copy `.data/postgres` while Postgres runs.

**S3 storage (RunPod network volume).** The media objects are in the bucket, not on this machine, so `pnpm backup`
refuses to run without `--no-objects` (it would otherwise produce a backup without media). Back up the database with
`pnpm backup <dir> --no-objects`, then copy the bucket with any S3 tool, for example the AWS CLI:
`aws s3 sync s3://<volume id> <dir>\objects --endpoint-url https://s3api-eu-ro-1.runpod.io --region EU-RO-1`
(RunPod notes `sync` can struggle past ~10,000 files; copy `orgs/<workspace>` prefixes one at a time then). RunPod
volumes have no versioning: a deleted object is gone, so keep these copies off the volume.

## Database encoding

The database must be UTF-8 (captions and transcripts carry Hindi, emoji and other non-Latin text). The API refuses to
migrate a database with another encoding, `pnpm preflight` fails on it, and the `database_not_utf8` alarm fires.

Databases created before M8 by `pnpm dev:db` were WIN1252 on Windows. Convert one in place:

```powershell
pnpm db:convert-utf8 ulixes
```

Stop the API and workers first (it refuses while other sessions are connected). It backs up the database, restores it
into a new UTF-8 database, verifies it, then swaps the names. The old database is kept as `ulixes_<encoding>_<timestamp>`
until you drop it. Do the same for `ulixes_test`.

## Upgrades and migrations

Migrations live in `infra/migrations` and apply in order, each in its own transaction, under an advisory lock (two API
processes starting together apply them once). The API applies pending ones at start unless `MIGRATE_ON_START=false`.

1. `pnpm backup <dir>` and `pnpm backup:verify <dir>`.
2. Deploy the new code; `pnpm db:status` lists pending migrations.
3. `pnpm db:migrate` (or start the API). A failing migration rolls back completely and names itself; nothing after it
   runs, and the API does not start.
4. `pnpm ops:alarms`: `migrations_pending` and `migrations_drift` must be clear.

`migrations_drift` means an applied migration file was edited after it ran. Never edit an applied migration: restore the
file from version control and write a new migration. If the data itself is wrong after an upgrade, restore the verified
backup into an empty database rather than repairing by hand.

## Alarms

`pnpm ops:alarms` evaluates every alarm against the database, disk and backups and prints one line each. Exit code 2
means a critical alarm, 1 a warning, 0 none. Schedule it every 5 minutes (Task Scheduler, cron or a monitoring agent)
and notify a person on a non-zero exit: nothing pages anyone by itself. `pnpm ops:alarms --json` prints the snapshot.

`GET /metrics` on the API's internal address exposes the same values for Prometheus (`ulixes_*` gauges and
`ulixes_alarm_firing{alarm,severity}`). It is open locally; in production it needs `Authorization: Bearer <METRICS_TOKEN>`
and answers 404 when no token is configured. The web app does not proxy it.

| Alarm | Severity | Fires when | Section |
|---|---|---|---|
| database_down | critical | the database cannot be queried | Health |
| database_not_utf8 | critical | database encoding is not UTF8 | Database encoding |
| migrations_pending, migrations_drift | critical | schema out of step with the code | Upgrades and migrations |
| worker_down | critical | jobs are waiting and no worker heartbeat for 5 min | The worker is saturated |
| queue_backlog / queue_backlog_critical | warning / critical | the oldest runnable job has waited 15 min / 1 h | The worker is saturated |
| jobs_failing | warning | more than 5 jobs failed in the last hour | A render failed |
| jobs_stuck | warning | a RUNNING job has not heartbeated for 10 min | A project or export looks stuck |
| billing_webhooks_stuck | critical | a Stripe event has been unprocessed for 15 min | Billing looks wrong (plan or units) |
| publish_unknown_result, publish_needs_reauth | warning | a YouTube post needs a person | A YouTube post needs attention |
| credit_reservations_orphaned | warning | units still held 15 min after their project finished | Processing units (credits) |
| storage_low / storage_low_critical | warning / critical | under 15 % / 5 % free: of the disk (local storage) or of `STORAGE_QUOTA_GB` (S3 or when a cap is set) | Storage is full or S3 storage fails |
| backup_stale | warning (critical in production) | no verified backup in the last 26 h | Back up and restore |

`pnpm preflight [--production]` is the companion check for configuration; run it before every deployment
(docs/DEPLOYMENT.md).

## Storage is full or S3 storage fails

Usage against the cap: `GET /metrics` (`ulixes_storage_used_bytes`, `ulixes_storage_quota_bytes`) or `pnpm ops:alarms`.
The number is the sweeper's last measurement of the storage (`SELECT * FROM storage_usage`, refreshed every sweep, about
every 10 minutes) plus uploads started since. When it reaches `STORAGE_QUOTA_GB`, new uploads get
`507 storage.quota_exceeded`; editing, previews and exports of existing projects keep working.

To make room: delete projects or sources (Deleting data and retention); the sweeper frees the bytes within ~10 minutes
and the next measurement lowers the number. To raise the limit (RunPod): RunPod console -> Storage -> the volume ->
increase its size (volumes can grow, not shrink; billed per GB), then raise `STORAGE_QUOTA_GB` to match and restart the
API. Keep the cap a little below the volume size: previews and exports rendered since the last measurement are not yet
counted, and RunPod does not check free space before writing.

S3 errors (uploads failing with 503, workers failing jobs with storage errors, `/ready` showing `storage: unavailable`):

1. `pnpm storage:check` (API path) and `pnpm storage:check:worker` (worker path) write, read and delete test objects
   and print exactly which step fails, without printing secrets.
2. `HTTP 403` / `InvalidAccessKeyId` / `SignatureDoesNotMatch`: the S3 API key was deleted or mistyped (RunPod console
   -> Credentials -> S3 API keys; `S3_ACCESS_KEY_ID` is the `user_...` id, `S3_SECRET_ACCESS_KEY` the `rps_...` secret).
   `RequestTimeTooSkewed`: fix the machine clock (RunPod allows 1 hour).
3. `NoSuchBucket`: `S3_BUCKET` must be the volume id and `S3_ENDPOINT`/`S3_REGION` its datacenter.
4. Uploads that were in progress when storage failed are recovered by the client: completion answers
   `409 upload.incomplete` and the browser sends the parts again.

Switching an installation between `local` and `s3` does not move existing files: copy `.data/objects/objects/*` into
the bucket (same keys) with everything stopped, then change `STORAGE_DRIVER`. Uploads in progress during a switch fail
and must be restarted.

## An API key leaked or misbehaves

A workspace admin revokes it in Settings → API keys (takes effect on the next request), then creates a replacement.
To see what a key did, open **Requests** next to it: every request made with the key in the last 30 days, with route
pattern, status and error code.

As an operator, without the UI:

```powershell
pnpm db:sql "SELECT organization_id, name, prefix, scope, last_used_at FROM api_keys WHERE revoked_at IS NULL ORDER BY last_used_at DESC NULLS LAST"
```

```powershell
pnpm db:sql "UPDATE api_keys SET revoked_at = now() WHERE prefix = '<the 12 characters after ulx_>'"
```

A key that keeps hitting its quota shows `429 api_key.rate_limited` in its log. Raise the limit only by creating a new
key with a higher one. A key whose creator left the workspace answers `401 api_key.invalid` by design: its owner
should create a new key. Keys found in a repository are blocked by `pnpm secrets:scan`; revoke any that got out anyway.

## Testing failure handling yourself

The worker exits abruptly (exit code 137, like a kill) at a named point when `ULIXES_FAULT` is set:
`probe.after_publish`, `analyze.after_transcript`, `analyze.before_commit`, `preview.after_publish`,
`export.after_publish`. For example, start one worker with `ULIXES_FAULT=export.after_publish` and export a clip. That
worker dies right after writing the files. Start a normal worker: after about 2 minutes it retries, and the export ends
READY with one set of files. `workers/media/tests/test_reliability.py` automates these cases.
