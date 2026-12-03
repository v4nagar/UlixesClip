# UlixesClip local runbook

How to inspect and recover the local stack (Level A: one machine, embedded Postgres, local object storage).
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

## Back up and restore (local)

The whole local state is the `.data` directory: `postgres/` (database cluster) and `objects/` (media). Both must come from
the same moment.

1. Stop `dev:web`, `dev:worker`, `dev:api` and `dev:db` (Ctrl+C in each).
2. Copy the directory:
   ```powershell
   Copy-Item -Recurse .data "D:\backups\ulixes-$(Get-Date -Format yyyyMMdd-HHmm)"
   ```
3. To restore, stop everything, replace `.data` with the copy, and start the stack again. `pnpm db:migrate` then applies
   any newer migrations.

This is a cold backup only. Copying `.data` while Postgres is running can produce a corrupt cluster. Online backups
(`pg_dump`, object-store versioning) belong to a hosted deployment and are not provided here.

## Testing failure handling yourself

The worker exits abruptly (exit code 137, like a kill) at a named point when `ULIXES_FAULT` is set:
`probe.after_publish`, `analyze.after_transcript`, `analyze.before_commit`, `preview.after_publish`,
`export.after_publish`. For example, start one worker with `ULIXES_FAULT=export.after_publish` and export a clip. That
worker dies right after writing the files. Start a normal worker: after about 2 minutes it retries, and the export ends
READY with one set of files. `workers/media/tests/test_reliability.py` automates these cases.
