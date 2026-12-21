# UlixesClip

Turn long talking-head videos (interviews, lessons, webinars, podcasts) into short, captioned, vertically reframed clips
that you can correct, trim, reorder, reframe and export — running locally by default.

- Product/engineering spec: [docs/SPEC.md](docs/SPEC.md)
- Progress, evidence and known limitations: [docs/BUILD_STATUS.md](docs/BUILD_STATUS.md)
- Deviations from the spec: [docs/DECISIONS.md](docs/DECISIONS.md)
- Operating the stack (alarms, backups, upgrades, stuck jobs, failed renders, cleanup): [docs/RUNBOOK.md](docs/RUNBOOK.md)
- What is supported, experimental or missing: [docs/supported-features.md](docs/supported-features.md)
- Measured speed and accuracy on this hardware: [docs/BENCHMARK.md](docs/BENCHMARK.md)
- Deploying (verified as processes; containers written but unbuilt): [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- HTTP API (generated): [docs/openapi.json](docs/openapi.json); using it with API keys: [docs/developer-api.md](docs/developer-api.md)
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
| Clip suggestions | Local rules by default. Optional NVIDIA Nemotron clip selection with local fallback |
| Vertical previews, burned-in captions, exports (MP4 + SRT + VTT) | Local, real (FFmpeg/libx264) |
| Editor: word corrections, cut, trim, reorder, crop, undo/redo, conflict-safe saves | Local, real |
| Retention, deletion, crash recovery, cleanup sweeper | Local, real |
| Object storage | Local filesystem behind signed URLs. **No S3 driver** (any other `STORAGE_DRIVER` is refused) |
| Backups, alarms, metrics, deployment preflight | Local, real (online backup verified by a restore; `pnpm ops:alarms`; `pnpm preflight --production`) |
| Developer API: workspace API keys (read/write), quotas, request logs | Local, real (M9) |
| Email (verification, invites), SSO, other social networks | **Not implemented** |

## Recipes, brand kits and preferences

Use a starter template or duplicate an existing preset to create a new recipe or brand kit. **History** lets editors reuse an earlier version as a new revision. **Use in project** preselects that preset. **Customize for this project** copies the recipe settings into the creation form without editing the shared recipe.

The recipe planner estimates how many non-overlapping clips can fit into an example source. Brand kits preview captions against light or dark backgrounds in vertical, square and landscape formats. Guides, sample text and contrast checks are preview aids.

**Settings → Preferences** controls personal recipe and brand kit defaults, new Studio timeline shape, export resolution and snapping. Defaults follow the latest active preset version. Preferences and favorites are scoped to your account and workspace in this browser. **Members** filters by name, email and role. **Usage** downloads the currently displayed history rows as a CSV.

## Multi-clip editing in Studio

Studio defaults to high-quality 1080p at a target of 20 Mbps. Use the resolution menu for 720p (8 Mbps), 1440p (32 Mbps) or 2160p (60 Mbps). Frames are encoded at 30 fps with 48 kHz stereo. Actual bitrate depends on the footage and encoder. For best results, import original media or full-quality exports. Enlarging a preview cannot recover missing detail.

Open **Studio** in the sidebar with an editor account. Drop videos and still images onto the page, or add completed workspace exports. **Add preview to Studio** in the clip editor imports the current rendered preview at preview quality. These are snapshots, so later edits to the original clip won't update the sequence.

Drag clips to reorder them. Use the playhead and **Split** to isolate a section, then adjust its trim, volume, speed, framing, title or filter. A separate music track plays from the beginning. Space toggles playback, S splits, and the arrow keys step through the sequence at 30 fps.

Click **+** above a cut in the main track to add **Fade**, **Zoom**, **Slide**, **Blur**, **Glitch**, **Whip pan**, **Light leak** or **Film burn**. Drag either end of the transition or use the duration slider, then choose **Preview cut**. Each transition overlaps both clips and crossfades their audio, shortening the sequence by the overlap. Durations use 30 fps increments up to five seconds or half the shorter clip, whichever is less. Independent layers and music keep their timeline positions.

Choose **＋ Layer** to stack videos or images at the playhead, or drop files onto the dashed timeline row at the desired start time. **Import as layer** works with workspace media. Each layer has its own row. Drag it sideways to move, vertically to change the stack, and drag either edge to trim. The top row appears in front. Drag the layer on the preview to position it and use its corner handle to resize. The inspector includes exact timing, opacity and independent video volume. Layers can cross cuts or extend beyond the main track, where the background is black.

Select a video or image layer and choose **In** and **Out** under **Animations**. Choose Fade, Zoom, Pop, Spin or a slide from or to a canvas edge. Drag the green entrance or purple exit bar below the layer to adjust duration in 30 fps increments, or use the inspector sliders and preview buttons. Choose **None** to remove either effect. These visual effects follow the layer edges, leave audio unchanged and work with keyframes. If trimming makes the layer too short for both effects, Studio shortens them to fit.

To animate a video or image layer, select its row and choose **◇ Add key** or press **K**. Move the playhead and drag the layer, resize its corner, turn the rotation handle or adjust opacity. Each key stores all four settings. Once a layer has a key, edits at a new time create another automatically. Drag a diamond to retime it, use the arrows beside **Add key** to travel between keys, or choose **Ease to next key** at the start of a transition. **Clear keyframes** keeps the current pose. Trimming hides keys outside the source range and extending the trim restores them.

Select a main clip to open its tools. **Trim** can remove footage to either side of the playhead. **Picture** adjusts color, rotation, mirroring and the canvas background. **Motion** interpolates zoom and position between the start and end frames. **Text** sets the title font, background and timing. **Overlay** attaches an image to that main clip. **Audio** controls the clip’s volume, mute and fades independently of the soundtrack.

### Advanced editing in Studio

- In **Trim**, set Speed and Ramp to for a linear change in playback speed. Split a ramp to edit its two parts separately. Reverse plays the picture backward without clip sound. Use **F** to insert a two-second freeze. Detach audio before applying a ramp or reversing if you need the original forward sound.
- In **Text**, choose Punch, Editorial, Terminal or Cinema and edit the title. **Add adjustment layer** puts a timed color preset over the main track, including its transitions. Independent overlays retain their colors.
- For a green screen, add the background as a main clip and the foreground as a video or image layer. Select the foreground, choose **Green screen**, and tune the key color, tolerance and softness. The same inspector offers ellipse, diamond and inset masks.
- To track a moving feature, center a layer on a high-contrast detail and choose **Track motion forward**. Studio matches nearby patches at 10 samples per second, up to five seconds or the next transition or layer end. Review the generated position keys. Fast movement, occlusion and scene changes can cause drift. Undo restores replaced keys.

### Studio audio

Import one or more audio files, insert a synthesized effect or record a voiceover at the playhead. Allow microphone access on localhost or HTTPS. Press Play to follow the video while recording, then **Stop & add voiceover**. Tracks can overlap, extend the edit, split, trim, move and mute independently.

The clip and layer audio controls include EQ presets. **Enhance voice** applies the voice clarity EQ and a noise gate to reduce background sound in pauses. Music ducking uses measured peaks from audible clips and enabled tracks, so loud non-speech sounds may also trigger it. Inserted effects are excluded by default. Keep the combined volume below clipping.

From **Exports**, choose **Edit in Studio** to open the finished MP4 without uploading it again. Each export has a separate browser draft. Reopening it resumes your edits. **Reset to original** reloads the finished MP4. Captions burned into the picture are part of the video. Use the original clip editor to change those captions.

Choose **Prepare for YouTube** to render your current timeline and automatically upload the new MP4 to your workspace. Connect a channel if needed, review the video after validation, and save a publishing draft. A publisher must approve the post and choose when to publish. The uploaded copy follows workspace source retention. Publish before the displayed expiry. This action leaves the original export unchanged.

Studio also stores a general draft per account and workspace in this browser's IndexedDB. Wait for **Saved in this browser** before closing the tab. Clearing site data removes the draft. **Clear timeline** saves a checkpoint before resetting the current sequence. Export downloads an MP4 directly to the device and does not add a server export. Use Chrome or Edge on localhost or HTTPS with H.264 encoding support. Long projects can exceed browser memory or storage limits.

### More Studio tools

- **Projects & history** saves projects, copies, folder labels and favorites per account and workspace on this device. Recent versions include the first populated timeline and up to one automatic checkpoint per minute of editing. **Save checkpoint** creates a manual version. Restoring saves the current state first. The latest ten checkpoints are retained. Clearing browser storage removes local projects, media and history.
- **Batch export** queues an MP4 snapshot for each selected ratio. Keep Studio open while rendering and download each result from the queue. Switching Studio projects keeps the queue running. Leaving Studio or refreshing discards queued jobs and downloads. Check framing for each aspect ratio.
- **Keyboard shortcuts** remaps split, freeze, keyframe, marker and duplicate. Select a layer row to lock it, hide its picture or mute its audio independently. Select an existing key and choose **Custom Bézier** to adjust the timing curve to the next key.
- **Picture** supports 3D .cube files with a 0–1 domain and 2–65 samples per axis. Stabilization estimates camera translation within the selected trim and crops in 12%. It works best on mild shake with textured backgrounds. Reapply after extending the source trim. **Blur background** fills the empty space around fitted clips.
- **Text** accepts custom title fonts. Drag intro and outro cards to the timeline drop row, or click to place at the start or end. The cards are editable three-second clips. Stickers enter and exit with animation. GIFs loop for the image duration in browsers with ImageDecoder. Each GIF is limited to 1,000 frames and 32 million total decoded pixels.
- **Subtitles** imports SRT and WebVTT cues or creates timed text manually. Highlighting divides each cue evenly among its words. **Watermark** adds a text label across the entire sequence. With music loaded, **Music & beats** adds an amplitude visualizer and detects onsets for timeline markers. Snap layer starts and edges to markers. These controls follow project time, so check timing after moving main clips.
- The **Publishing calendar** displays scheduled and published YouTube entries from the latest 50 tasks. Personal YouTube, Instagram and TikTok plans live only in this browser, in local device time. They never initiate an upload. Use the existing approval and scheduling flow for actual YouTube posts.

## Layout

```
apps/
  web/           Next.js UI (sign-in, projects, upload, project page, clip editor); proxies /api to the API
  api/           Fastify HTTP API: auth, workspaces, uploads, projects, clips/edits, exports, signed media URLs
packages/
  contracts/     canonical JSON Schemas, generated TS types, shared test fixtures
  timeline/      composition model, source<->output time mapping, typed edit operations, history replay
  db/            migration runner, Postgres client, embedded dev Postgres
workers/media/   Python worker: Postgres job queue, probe/proxy, ASR, clip curation, preview/export rendering, sweeper
infra/migrations versioned SQL (applied by `pnpm db:migrate` and on API start)
scripts/         setup helpers, speech fixture generator, end-to-end scripts per milestone
```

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

`pnpm setup:py` creates `workers/media/.venv` and installs the worker. Download the speech model once (`small` is the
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

Only if billing or publishing is configured (below):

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
| `CURATION_MODE` | `baseline` | `model` sends transcript text, sentence times and the optional focus prompt to the configured provider. API errors fall back to local rules. Restart the media worker after configuration changes |
| `CURATION_MODEL` | Claude if omitted | Set to `nvidia/nemotron-3.5-super-vl-120b-a12b` with `NVIDIA_API_KEY` in the worker environment for NVIDIA’s free endpoint. No extra packages required. Claude requires `ANTHROPIC_API_KEY` and `pip install -e "workers/media[model-curation]"` |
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
