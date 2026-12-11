# Clip editor work queue

Reviewed 2026-12-10 against the current editor, timeline operations, BUILD_STATUS.md and supported-features.md. This is a proposed sequence, not a claim that the features below are implemented. Older integration status needs rechecking before treating it as a current blocker.

## Current baseline

Caption correction, word removal, numeric trim, segment reorder, crop positioning, volume gain, Brand Kits, revision history and export already exist. The latest changes add preview sizing fixes, editing shortcuts, crop zoom, caption presets/sample, side margins, preview speed and looping. On 2026-12-10, TypeScript, the production web build, 75 timeline tests and 16 renderer tests passed. Synthetic API save/undo/export and rendered-output verification passed; live editor layout and interaction checks remain incomplete. See [EDIT-101 evidence](evidence/edit-101/README.md).

## Next: finish and verify the editor

- [ ] **EDIT-101 — Verify the preview and new controls (P0).** Check desktop and 360/390 px mobile widths, portrait/square/landscape sources, light/dark themes, keyboard access, loading/error states and read-only access. Video and guide must share the same rectangle, controls must remain reachable, and the page must not overflow horizontally. Save crop zoom and caption changes, reload, and inspect the resulting preview/export. Check undo and stale-preview behavior. Record screenshots and results; fix failures without changing unrelated work.

  Verified subsets (2026-12-10; overall item remains open):
  - [x] API: save/reload 2× crop zoom and caption style/margins, undo both edits, redo both edits, all three output ratios.
  - [x] API: viewer can read; viewer edit/export requests receive 403. This is not a UI read-only test.
  - [x] API/worker: stale state after save, current preview after rendering, export remains on requested revision through undo/redo.
  - [x] Renderer: nine portrait/square/landscape source/output combinations, 18 decoded renders, caption bounds, preview/export frame comparisons and saved contact sheet.
  - [x] Running stack: three real fixture preview/export pairs decoded and compared; screenshots and JSON evidence saved.
  - [ ] Browser: desktop and exact 360/390 px widths, both themes, no horizontal overflow, video/guide rectangle alignment.
  - [ ] Browser: crop keyboard/pointer controls, shortcuts, disabled controls, preview speed/looping, save/reload/undo UI, loading/error states and stale-guide transition. Native Chrome was minimized during verification and the available UI tool could not restore it; resume with Chrome restored.

- [ ] **EDIT-102 — Visual timeline and precise seeking (P1).** Add a playhead, source thumbnails and drag trim handles with numeric alternatives. Keep source/output time mapping correct across multiple segments. Enforce clip bounds and minimum durations; preserve undo and conflict-safe saves. Add a waveform after the basic timeline works, with cached peaks and graceful handling of silent sources.
- [ ] **EDIT-103 — Split at playhead (P1; after EDIT-102).** Add a split operation through contracts, TS/Python timeline handling, API, history and UI. Two resulting segments must preserve duration, captions and crop behavior. Test boundary positions, multi-segment cuts, undo/redo and rendered audio/video sync.
- [ ] **EDIT-104 — Change output aspect ratio (P1).** Offer 9:16, 1:1 and 16:9 within the editor. Add a saved canvas operation and explicit fit/fill behavior, recalculate crop and caption bounds, and ensure preview/export dimensions agree. Preserve existing export revisions.
- [ ] **EDIT-105 — Faster preview feedback (P1).** Measure edit-to-preview latency, coalesce superseded render work, and consider content-based reuse for restored revisions. Clearly distinguish local drafts, saved changes and rendered revisions. Verify that exports always use their requested revision.

## Then: improve clip quality

- [ ] **EDIT-106 — Rich caption controls (P2).** Add caption positioning and word highlighting first; custom fonts and animations later. Implement matching renderer behavior, multilingual wrapping and safe-area checks. A decorative UI-only sample does not count as a finished feature.
- [ ] **EDIT-107 — Silence and filler-word suggestions (P2).** Show proposed cuts with audition and per-cut approval before applying. Keep intentional pauses, support undo, and benchmark English and Hindi/Hinglish recordings with permission to use them.
- [ ] **EDIT-108 — Audio controls (P2).** Add actual mute and fade in/out with saved composition fields and renderer support. Then evaluate normalization and a background-music track with separate gain. Preview speed and preview mute must remain clearly distinct from exported changes.
- [ ] **EDIT-109 — Moving-subject framing (P2).** Expose crop keyframes at the playhead, preview interpolation, and add reset controls. Evaluate automatic framing on real moving speakers before claiming active-speaker tracking.
- [ ] **EDIT-110 — Batch export and accurate clip cards (P2).** Display edited duration on project cards, select multiple clips, show per-export progress/retry, and preserve revision-specific outputs and workspace permissions.

## Release validation still to audit

- [ ] **RELEASE-101 — Real media quality.** Close documented ASR-01 and MEDIA-01 gaps with permitted human speech in English/Hindi/Hinglish, real face movement and variable-frame-rate media. Record accuracy, crop quality and audio/video sync.
- [ ] **RELEASE-102 — External integration evidence.** Recheck current Stripe, YouTube and S3 implementation/evidence before scheduling sandbox runs. These are implemented integrations with older documentation reporting live validation pending, not necessarily missing features. Obtain required account configuration through approved local setup; do not place secrets in tasks or publish anything without explicit authorization.
- [ ] **RELEASE-103 — Documentation consistency.** Reconcile README's outdated no-S3 statement with the implemented S3 driver and newer status docs; update editor capabilities and validation evidence after EDIT-101.
- [ ] **RELEASE-104 — Public-service readiness, if launching.** Prioritize email password recovery, verification and invitations; verify deployment/container builds, backups and multi-worker behavior. Keep this separate from the local clip-editor milestone.

## Suggested work order

Start with EDIT-101, then EDIT-102 and EDIT-103. Follow with EDIT-104 and EDIT-105. Prioritize later features using actual editing sessions. Defer additional social networks, URL imports and advanced effects until the core editing and export workflow is reliable.
