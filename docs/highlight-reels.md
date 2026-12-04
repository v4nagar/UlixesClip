# Highlight reels

Implemented 2026-12-04. This is a manual reel builder for moments from the same source video. Human review of context and chronology remains required; no automatic editorial-quality claim is made.

## Using the editor

1. Open an existing clip and choose **Build highlight reel** in Timeline. The draft starts with the clip's current segments.
2. Play the source and use **Mark start here** / **Mark end here**, or enter source seconds. **Play with 2s context** and the surrounding transcript help review the selection.
3. **Add moment** appends that range. Use **Clear draft** to start over without changing the saved clip.
4. Move moments Earlier/Later, remove individual moments, or sort by source time. Source ranges are always shown. An overlap/out-of-order notice makes rearrangement explicit.
5. **Save reel to this clip** sends one undoable edit through the existing save queue. It replaces this clip's timeline; it does not create a separate clip. Close asks before discarding a changed draft. Browser unload prompts for unsaved drafts; client-side app navigation is not guaranteed to prompt.
6. Wait for the new revision's preview, review it, and export. Undo/redo or history restore recovers the previous timeline.

Drafts are local until saved and are not persisted across browser restarts. If the clip changes while the builder is open, saving the stale draft is disabled; reopen from the latest timeline. A concurrent change after clicking Save uses the editor's existing conflict/reapply flow.

## Behavior and limits

- One uploaded source per reel, up to 500 nonempty moments. Repeated or overlapping source ranges are allowed and played in the chosen order. The source must still exist.
- Captions follow the output clock, including repeated moments. The existing transcript is reused; selecting outside the analyzed speech range does not create a transcript for that range. The UI labels missing transcript coverage.
- Existing caption corrections, style, audio gain and split-screen layout remain. Retained moment IDs keep their crop keyframes, clipped to the new interval; new moments use fit framing unless split-screen is active.
- Saves are revisioned and idempotent. Exports remain bound to their chosen immutable revision. No new routes, developer API features or external-provider integrations were added.
- The existing numeric trim controls remain available after saving. There is no automatic highlight ranking, cross-source reel, music bed, transition overlap or semantic context-preservation guarantee.

## Implementation and evidence

`timeline.set_spans` is a typed operation on the existing clip editor. It atomically replaces the ordered span list, validates IDs and source bounds, recalculates duration and preserves applicable crop tracks. Composition versions 1 and 2 already support multiple ordered spans, so no new composition version or database migration is needed.

Local tests cover empty/oversized/duplicate-ID/out-of-bounds rejection, explicit order and repeats, retained crops, split-screen preservation, idempotent save, undo/redo and immutable export snapshots. A real FFmpeg render checks a green → red → green reordered/repeated sequence, exactly 90 frames, audio duration and subtitle times (Last → First → Last). Final command results are in `WORK_RECORD.md`.

Pending: browser/mobile interaction testing and human review of real reels for context, chronology, pacing and meaning. Automated pixel/timing checks do not close that human-quality gate.
