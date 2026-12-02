# Build status

Statuses: `not_started`, `in_progress`, `blocked_external`, `verified`. Last updated 2026-12-03.

## Milestones

| Milestone | Status | Notes |
|---|---|---|
| M0 Environment and contracts | verified | Contracts, timing (TS+Py), migrations, Postgres, storage and job-queue round trips all exercised (storage/queue via M1 tests). |
| M1 Identity, upload, persistent projects | verified | Gate met: real uploaded video probed and playable after API restart; cross-tenant denial and interrupted-upload tests pass. |
| M2 Real speech and clip suggestions | verified | Gate met on generated (TTS) speech: real faster-whisper transcript → baseline candidates anchored to word IDs → valid compositions; invalid model IDs rejected (fake-client tests). Human-speech and Hindi fixtures still pending; live model-assisted curation is `blocked_external` (no API key). |
| M3 Previews, captions, exports | verified | Gate met: downloaded MP4/SRT/VTT checked independently with ffprobe/ffmpeg (frame count = plan, duration, H.264 yuv420p 1080×1920, AAC 48 kHz, A/V ≤ 80 ms, full decode, cues on the output clock, export revision pinned). Automatic face framing is verified on a still-photo fixture only; real human footage is still needed. |
| M4 Reversible editor | verified | Gate met: live journey correction → cut → reorder → crop → undo ×2 → redo → reload → preview of the latest revision → export of that revision while another edit lands; the downloaded MP4/SRT match the exported revision. Concurrent edits on one base: one saved, one 409 (API test, live script, browser). |
| M5 Core reliability and local release | not_started | |
| M6–M8 | not_started | |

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
| Typecheck all packages incl. web; production web build | `pnpm check`, `pnpm build:web` | clean |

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

## Acceptance test map

| ID | Status | Evidence |
|---|---|---|
| AUTH-01 | verified | API integration: project/asset/upload/job/events → 404, no media URLs; header spoofing of another workspace → 404; e2e script |
| AUTH-02 | verified | viewer: read OK; upload/process/delete/member-admin → 403 from API |
| UPLOAD-01 | verified | resume after partial upload, wrong-size part rejected, duplicate part harmless, repeated complete → one job; e2e via proxy |
| MEDIA-01 | in_progress | corrupt, truncated, rotated, silent, audio-only verified; oversized rejected at API; VFR detection recorded but no VFR fixture yet |
| TIME-01/02 | verified | shared vectors in TS + Python; render-level: 600-frame cut at 29.97 fps renders exactly 600 frames; e2e frame count = plan |
| RENDER-01 | verified | Devanagari + long English word: HarfBuzz-measured wrap with the bundled Noto fonts, pixels stay inside the safe area, libass reports no missing glyphs |
| RENDER-02 | verified | 4-min 29.97 fps flash/beep source, multi-span cut: worst audio/video onset offset 43 ms (≤ 80 ms) |
| EDIT-01 | verified | row-locked CAS in the API: concurrent edits on one base → one 200, one 409 with the current revision; API test, live script, browser conflict banner keeps the local edit |
| EDIT-02 | verified | correction, cut, undo, reload: persisted composition, history and preview revision match (API test, e2e-m4, browser) |
| EXPORT-01 | verified | edit saved while an export renders: the export keeps its revision (API test, e2e-m4 checks duration/frames/SRT) |
| JOB-01 | in_progress | stale-heartbeat recovery verified; kill-between-upload-and-commit test pending M5 |
| DELETE-01 | in_progress | DB trigger + worker "deletion wins" verified (incl. during render); signed media URLs stop working once the asset, clip/project or export is deleted |
| ASR-01 | in_progress | configured faster-whisper returns actual words/timings from real audio (no substitution); fixture is synthetic TTS speech — a licensed human-speech recording (EN, then HI) is still needed |
| AI-01 | verified (baseline) / in_progress (model) | injection sentence in the fixture stays transcript text: baseline has no privileged actions; model-v1 sends the transcript inside delimited tags with a data-only instruction (asserted); untested against a live model (no key) |
| CLIP-01 | verified | model-v1 output with unknown, reversed or out-of-range sentence IDs is rejected, one repair round, remaining invalid items dropped, API failure → baseline fallback with a recorded note |
| URL-01 | not_started | URL import intentionally not built (spec §7: local uploads first) |
| Others | not_started | |

## Known gaps / limitations
- Automatic framing (YuNet, largest face per shot, step keyframes) is tested on a still public-domain portrait and synthetic shots; it is untested on
  real talking-head footage and never claims to pick the active speaker. The TTS fixture has no faces, so live projects use the fit fallback.
- Renders are CPU-only: a 39 s 1080×1920 final export takes ~58 s and a preview ~8 s on this i5. One render at a time per worker process.
- Every saved edit renders a new preview (~8–10 s for a 20–40 s clip on this CPU); identical content restored by undo is rendered again
  (no content-hash reuse). Superseded renders are discarded, but rapid edits still spend CPU on renders that get thrown away.
- The editor has no word-level waveform or drag-to-trim handles; trims are numeric (source seconds) and cuts follow word timings.
- Crop editing sets one keyframe per segment (held for the segment); per-moment crop animation is not exposed in the UI.
- Undo/redo history is per clip and shared by everyone editing it (server-side), not per browser tab.
- Exports are not cleaned up physically when deleted (access is revoked immediately).
- Baseline curation measures structure only (complete sentences, pauses, speech coverage, duration fit, opening cues, focus keywords); it makes no
  claims about content quality. Numbers read as "1." count as sentences, which inflates the sentence count in explanations.
- ASR accuracy is verified on synthetic speech only; Hindi is untested.
- Model-assisted curation (`CURATION_MODE=model`) is implemented and validated against a fake client but has not run against the live API.
- Long sources: ASR runs on the whole selected interval in one pass (no chunked progress checkpoints); a 2 h source on `small` would take ~50 min on this CPU.
- Asset deletion is only reachable by aborting an upload; deleting a project keeps its source asset (asset deletion UI/API and retention sweeper in M5).
- Physical cleanup of deleted media is not implemented yet (access is revoked immediately; bytes remain on disk).
- Login throttling is in-process memory only (single API instance).
- No SSE; the documented polling endpoint `GET /v1/projects/:id/events` is used.
- Credit reservation is not enforced yet (M6). The 2-per-workspace analysis limit is enforced in the job claim.
- Stopping `pnpm dev:api` from some Windows shells can leave the `tsx` child running; kill it if port 4000 stays busy.

## Next step
M5: core reliability and local release — cancellation, worker crashes, retry deduplication, deletion and retention sweeps, tenant checks,
setup documentation and a real-media browser run. Still wanted: licensed human-speech recordings (EN + HI) to close ASR-01 and real
talking-head footage for automatic framing.
