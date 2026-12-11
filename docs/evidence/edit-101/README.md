# EDIT-101 verification — 2026-12-10

Status: **partial; EDIT-101 remains open**. API and renderer checks passed. No desktop/mobile editor layout or interaction criterion is claimed complete.

## Scope and fixes

Inspected the existing uncommitted editor/CSS work and `apps/web/AGENTS.md`, plus the installed Next.js client-component guide before editing. Existing publishing/API changes were preserved. No external publishing or edits to existing user projects were performed.

Additional fixes in `apps/web/src/app/app/clips/[id]/page.tsx`:

- Show the saved safe-area guide only with a current preview. Previously a newly saved margin could be drawn over an older rendered revision. Pending/rendering states now explain why the guide is absent.
- Limit caption margins by the canvas dimensions and the renderer's 7% outline; reject an invalid style before submission and show the valid ranges. The prior fixed 1000 px side limit allowed a negative caption width on a 1080 px canvas.
- Ignore crop pointer moves while editing is disabled, including a drag begun before a read-only/conflict transition.

These fixes passed compilation, but their live UI behavior is still on the unchecked browser list.

## API save/reload, undo and read-only checks

Used the existing git-ignored Seed A owner/viewer accounts. Credentials were read directly by the script and are not included in evidence. Uploaded the existing synthetic `three-habits.mp4` fixture and created three explicitly named EDIT-101 projects in Seed A. IDs are in [fixture.json](fixture.json) and [api-results.json](api-results.json).

For 9:16, 1:1 and 16:9:

1. Saved centered 2× crop zoom (normalized coordinates and dimensions).
2. Saved Highlight-style captions: 72 px, `#FACC15`, 120 px side margin, 180 px bottom margin.
3. Fetched the clip again and asserted exact stored crop/style equality.
4. Requested a captioned export at revision 3.
5. Undid caption style and crop separately, asserting restoration of the initial values; redid both, asserting restoration of the edited style (revision 7).
6. Verified viewer read access and HTTP 403 for viewer edit/export requests.
7. Observed stale/pending preview after edits; waited for all three revision-7 previews and revision-3 exports to become READY. Exports stayed pinned to revision 3.

This validates server persistence and permission enforcement, not browser controls or refresh behavior. The uploaded source is landscape; portrait and square source coverage comes from the independent render matrix below.

Fixture setup initially left one incomplete test upload after a harness content-type error. The harness was corrected; no existing upload or user content was deleted. The three successful fixture projects are retained for browser follow-up.

## Rendered output and safe areas

[render-matrix.json](render-matrix.json) records nine source/output pairs: portrait, square and landscape sources crossed with 1080×1920, 1080×1080 and 1920×1080 outputs. Every pair uses 2× crop zoom and the caption style above.

- 18 actual FFmpeg outputs rendered and fully decoded/verified: preview at half resolution and final at full resolution.
- Every output has the expected dimensions, 30 frames, one-second duration and audio stream.
- Yellow caption pixels were present and inside the configured side/bottom bounds (4-pixel tolerance).
- Preview frames compared with downscaled export frames: mean absolute RGB error 0.413–0.941 on a 0–255 scale; required <12. This is sampled-frame consistency, not a claim of pixel-identical encodes or all-frame visual equivalence.
- The [render contact sheet](render-matrix.png) was opened and visually inspected.

The running API/worker also produced six actual speech-fixture videos. All were downloaded from localhost, fully decoded, and checked for expected dimensions, duration and frame counts. The [API comparison JSON](api-render-comparison.json) records mean frame errors of 0.605–1.456 between revision-7 previews and scaled revision-3 exports, whose edited compositions match after redo. The [API contact sheet](api-render-comparison.png) was opened and visually inspected: crop and highlighted caption layout agree. Local MP4s and saved compositions remain under `tmp/edit101-api-media`; no signed URLs are persisted in evidence.

## Regression checks

| Check | Result |
| --- | --- |
| `pnpm --filter @ulixes/web typecheck` | Passed |
| `pnpm --filter @ulixes/web build` | Passed; Next.js 16.5.0 production build |
| `pnpm --filter @ulixes/timeline test` | 75 passed across 3 files |
| Existing `workers/media/tests/test_render.py` | 16 passed in 33.42 s |
| Synthetic render matrix | 9 pairs / 18 outputs passed |
| Actual API/worker output comparison | 3 pairs / 6 outputs passed |
| `git diff --check` | Passed |

The first renderer-test attempt had 10 passes and six FFmpeg-launch failures (`WinError 5`) under the sandbox. The permitted rerun outside that launch restriction passed all 16; no renderer code was changed to bypass failures. The matrix script uses the already installed OpenCV dependency (Pillow was unavailable); no package installation was needed.

## Browser verification blocker and remaining checks

The UI tool exposed no browser-provider tabs, so native Chrome was used. The signed-in local project page was observed, but no editor acceptance check was completed. Native automation first required recovery from unavailable geometry; after selecting the local tab, subsequent calls reported user input and then a minimized window. The documented Raise action also failed with the minimized-window error. A request to restore Chrome was left pending. No unrelated user clip was modified.

Still required before checking EDIT-101 complete:

- Desktop and exact 360/390 px viewport screenshots, light/dark themes, no horizontal page overflow, all controls reachable.
- Video/guide shared rectangle, including loading and error states and all supported ratios.
- Keyboard crop/zoom, tool links and focus, undo/redo outside inputs, and browser read-only controls.
- Browser save/reload of crop and caption drafts, margin validation, undo, stale-guide transition.
- Preview speed/looping behavior, including a replaced preview video; verify playback controls do not alter exports.

## Reproduction

Requires the local web/API/worker stack, existing Seed A accounts, and the bundled worker Python environment/FFmpeg setup. Do not print account files or `.env`.

```powershell
# Existing fixtures: inspect state and refresh local fixture output downloads.
node scripts/verify-edit101.mjs --exports
node scripts/run-py.mjs scripts/verify-edit101-api-media.py
node scripts/run-py.mjs scripts/verify-edit101-render.py
node scripts/run-py.mjs -m pytest workers/media/tests/test_render.py -q -p no:cacheprovider --basetemp=tmp/edit101-render-rerun
```

For a fresh checkout/local database, the API harness supports sequential `--setup`, `--projects`, and `--edit` runs (wait for asset/project readiness between them). `--setup` refuses to overwrite the existing fixture manifest, and `--edit` skips already-recorded projects. Existing evidence IDs belong to this local database; use a separate evidence directory or intentionally archive the manifests before creating new fixtures.
