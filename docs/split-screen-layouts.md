# Split-screen layouts

Implemented 2026-12-04 as M9 module 3. Local synthetic render tests cover both arrangements; real-footage/browser acceptance remains pending.

## Editor workflow

Open a clip and use **Layout** below the timeline:

1. Choose **Top and bottom** or **Side by side**.
2. Start with **Left / right speakers** or **Full screen + face**, then adjust each panel's Left, Top, Width and Height percentages. Colored rectangles mark the selected source regions. Play the source preview to check where people move.
3. **Swap panels** changes their order.
4. Click **Save layout**. The normal save queue creates a new revision and renders its preview. The main player explicitly shows its revision while the new preview is pending.
5. Export the saved revision as usual. Undo/redo and history restore include layout changes.

**Single view** returns to the existing crop tracks, which are preserved. Split-screen framing applies to the whole clip, including trimmed, cut and reordered segments. Each source region fits into its panel with black padding where needed; it is not stretched to fill. Captions use the combined canvas and existing safe margins. Audio is taken once from the original source.

## Scope

Two simultaneous regions from **one uploaded source**, in equal top/bottom or left/right panels. This supports an interview with both people already in one video, or a recording with a screen and face already visible. It does not combine separate camera files, identify the active speaker, follow moving speakers, or provide picture-in-picture. Rectangles remain fixed for the clip; automatic per-speaker tracking and per-segment layout changes remain future work.

No provider credentials or new environment variables are needed. Restart/rebuild API, web and media workers together after updating. Old workers must not process new version-2 layouts.

## Composition and edit contract

Existing single-view compositions remain version 1. Saving a split upgrades that revision to version 2 and adds:

```json
{
  "mode": "stacked",
  "panels": [
    { "x": 0, "y": 0, "width": 0.5, "height": 1 },
    { "x": 0.5, "y": 0, "width": 0.5, "height": 1 }
  ]
}
```

The object is stored as `composition.layout`. Modes are `stacked` and `side_by_side`; exactly two normalized source rectangles are required. Width and height are at least 0.01 and at most 1; rectangles must remain inside the source. TypeScript and Python validators share acceptance/rejection fixtures. Version 1 with a layout and version 2 without a layout are rejected semantically.

`POST /v1/clips/:id/operations` accepts `type: "layout.set"` with `payload: {"layout": <object>}` and the existing `operation_id` / `base_revision`. `{ "layout": null }` removes the layout and returns to version 1. Existing permissions, idempotency, revision conflict handling, preview freshness and export snapshot behavior apply. No database migration is needed for layout documents.

The renderer uses FFmpeg [split and stack filters](https://ffmpeg.org/ffmpeg-filters.html#hstack), cropping and aspect-preserving fitting before concatenation and captions. Panel boundaries use even dimensions for H.264; a one-to-two-pixel difference is possible when output dimensions do not divide evenly. Renderer version `render-v2-layouts` separates the new render cache from old entries.

## Acceptance evidence and remaining checks

- Shared contract cases: valid layouts, version mismatch, missing panels, unknown mode, empty rectangle and out-of-frame coordinates.
- Edit tests: version upgrade/removal, preservation through trims/cuts/reorder, crop preservation and restore.
- API test: save/reload, undo/redo across versions, pinned export revision and rejection without changing history.
- Seven Python layout tests: both arrangements in preview/final outputs, golden color regions, caption safe areas, exact rational-frame counts, audio duration, tiny rectangles/odd half sizes, determinism and cache identity.
- Manual follow-up: actual browser interaction, narrow-screen usability, real moving speakers, screen text legibility and long recordings. These are not claimed as verified by the synthetic tests.

See `WORK_RECORD.md` for final command results.
