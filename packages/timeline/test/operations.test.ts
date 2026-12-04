import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixturesDir, type Composition, type EditOperation } from "@ulixes/contracts";
import { applyOperation, restoreRevision, sourceToOutputs, TimelineError } from "../src/index.js";

const base: Composition = JSON.parse(readFileSync(join(fixturesDir, "compositions/two-span.json"), "utf8"));
const ctx = { assetDurationUs: 60_000_000 };
let n = 0;
const op = (type: EditOperation["type"], payload: object, base_revision = 3): EditOperation =>
  ({ operation_id: `op-test-${String(++n).padStart(4, "0")}`, base_revision, type, payload }) as EditOperation;

const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as TimelineError).code;
  }
  return "no-error";
};

describe("applyOperation", () => {
  it("builds a highlight reel in explicit order, permits repeats, and preserves only retained framing", () => {
    const spans = [{ id: "new-moment", source_start_us: 40_000_000, source_end_us: 45_000_000 },
      { id: "span-a", source_start_us: 12_000_000, source_end_us: 18_000_000 },
      { id: "repeat-moment", source_start_us: 40_000_000, source_end_us: 45_000_000 }];
    const next = applyOperation(base, op("timeline.set_spans", { spans }), ctx);
    expect(next.spans).toEqual(spans);
    expect(next.expected_output_duration_us).toBe(16_000_000);
    expect(sourceToOutputs(42_000_000, next.spans)).toEqual([2_000_000, 13_000_000]);
    expect(next.crop_tracks).toHaveLength(1);
    expect(next.crop_tracks[0]!.span_id).toBe("span-a");
    expect(next.crop_tracks[0]!.keyframes[0]!.source_time_us).toBe(12_000_000);
    expect(base.spans).toHaveLength(2);
    expect(restoreRevision(next, base).spans).toEqual(base.spans);
    const split = applyOperation(base, op("layout.set", { layout: { mode: "stacked", panels: [{ x: 0, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 1, height: 1 }] } }), ctx);
    expect(applyOperation(split, op("timeline.set_spans", { spans }, 4), ctx).layout).toEqual(split.layout);
  });

  it("rejects empty, oversized, duplicate-ID and out-of-bounds reel timelines", () => {
    const span = { id: "moment", source_start_us: 0, source_end_us: 1_000_000 };
    for (const spans of [[], Array.from({ length: 501 }, (_, i) => ({ ...span, id: `m${i}` })), [{ ...span, source_start_us: -1 }]])
      expect(code(() => applyOperation(base, op("timeline.set_spans", { spans }), ctx))).toBe("operation.invalid");
    for (const spans of [[span, span], [{ ...span, source_end_us: 0 }], [{ ...span, source_end_us: 61_000_000 }]])
      expect(code(() => applyOperation(base, op("timeline.set_spans", { spans }), ctx))).toBe("operation.produces_invalid");
  });
  it("layout.set upgrades to v2, survives trims/cuts/reorder and restores single-view crops", () => {
    const layout = { mode: "stacked", panels: [{ x: 0, y: 0, width: 0.5, height: 1 }, { x: 0.5, y: 0, width: 0.5, height: 1 }] };
    const split = applyOperation(base, op("layout.set", { layout }), ctx);
    expect(split).toMatchObject({ schema_version: 2, revision: 4, layout });
    expect(split.crop_tracks).toEqual(base.crop_tracks);
    expect(base.layout).toBeUndefined();
    const cut = applyOperation(split, op("timeline.remove_span", { source_start_us: 12_000_000, source_end_us: 15_000_000 }, 4), ctx);
    const trimmed = applyOperation(cut, op("timeline.trim", { span_id: "span-b", source_start_us: 31_000_000, source_end_us: 39_000_000 }, 5), ctx);
    const reordered = applyOperation(trimmed, op("timeline.reorder", { span_ids: trimmed.spans.map((s) => s.id).reverse() }, 6), ctx);
    expect(reordered.layout).toEqual(layout);
    const single = applyOperation(split, op("layout.set", { layout: null }, 4), ctx);
    expect(single.schema_version).toBe(1);
    expect(single.layout).toBeUndefined();
    expect(single.crop_tracks).toEqual(base.crop_tracks);
    expect(restoreRevision(single, split).layout).toEqual(layout);
  });

  it("rejects layout rectangles outside the source, unsupported modes and malformed payloads", () => {
    const panels = [{ x: 0.8, y: 0, width: 0.5, height: 1 }, { x: 0, y: 0, width: 1, height: 1 }];
    expect(code(() => applyOperation(base, op("layout.set", { layout: { mode: "stacked", panels } }), ctx))).toBe("operation.produces_invalid");
    for (const layout of [{ mode: "unknown", panels }, { mode: "stacked", panels: [] }, { mode: "stacked", panels, source: "another-asset" }])
      expect(code(() => applyOperation(base, op("layout.set", { layout }), ctx))).toBe("operation.invalid");
  });
  it("does not mutate input and bumps revision", () => {
    const before = JSON.stringify(base);
    const next = applyOperation(base, op("audio.set_gain", { gain_db: -3 }), ctx);
    expect(JSON.stringify(base)).toBe(before);
    expect(next.revision).toBe(4);
    expect(next.audio.gain_db).toBe(-3);
  });

  it("EDIT-01: stale base revision is a conflict", () => {
    expect(code(() => applyOperation(base, op("audio.set_gain", { gain_db: 1 }, 2), ctx))).toBe("revision.conflict");
  });

  it("caption correction changes text only, not timing", () => {
    const next = applyOperation(base, op("caption.replace_text", { word_id: "word-001", text: "Hello" }), ctx);
    expect(next.captions.overrides).toEqual({ "word-001": "Hello" });
    expect(next.spans).toEqual(base.spans);
    const cleared = applyOperation(next, op("caption.replace_text", { word_id: "word-001", text: null }, 4), ctx);
    expect(cleared.captions.overrides).toEqual({});
  });

  it("caption correction rejects unknown word when transcript ids are known", () => {
    const c = { ...ctx, knownWordIds: new Set(["word-001"]) };
    expect(code(() => applyOperation(base, op("caption.replace_text", { word_id: "word-999", text: "x" }), c))).toBe("caption.unknown_word");
  });

  it("TIME-01: remove the middle of span-a splits it and remaps output", () => {
    const next = applyOperation(base, op("timeline.remove_span", { source_start_us: 12_000_000, source_end_us: 15_000_000 }), ctx);
    expect(next.spans.map((s) => [s.id, s.source_start_us, s.source_end_us])).toEqual([
      ["span-a", 10_000_000, 12_000_000],
      ["span-a-s2", 15_000_000, 20_000_000],
      ["span-b", 30_000_000, 40_000_000],
    ]);
    expect(next.expected_output_duration_us).toBe(17_000_000);
    expect(sourceToOutputs(32_000_000, next.spans)).toEqual([9_000_000]);
    // crop held across the split piece
    expect(next.crop_tracks.map((t) => [t.span_id, t.keyframes[0]!.source_time_us])).toEqual([
      ["span-a", 10_000_000],
      ["span-a-s2", 15_000_000],
    ]);
  });

  it("removing everything is rejected with a useful error", () => {
    expect(code(() => applyOperation(base, op("timeline.remove_span", { source_start_us: 0, source_end_us: 60_000_000 }), ctx))).toBe(
      "timeline.empty",
    );
  });

  it("reorder requires a permutation", () => {
    const next = applyOperation(base, op("timeline.reorder", { span_ids: ["span-b", "span-a"] }), ctx);
    expect(next.spans.map((s) => s.id)).toEqual(["span-b", "span-a"]);
    expect(sourceToOutputs(32_000_000, next.spans)).toEqual([2_000_000]);
    expect(code(() => applyOperation(base, op("timeline.reorder", { span_ids: ["span-a", "span-a"] }), ctx))).toBe("reorder.not_permutation");
    expect(code(() => applyOperation(base, op("timeline.reorder", { span_ids: ["span-a"] }), ctx))).toBe("reorder.not_permutation");
  });

  it("trim moves crop keyframes into the new span and enforces asset bounds", () => {
    const next = applyOperation(base, op("timeline.trim", { span_id: "span-a", source_start_us: 11_000_000, source_end_us: 21_000_000 }), ctx);
    expect(next.crop_tracks[0]!.keyframes[0]!.source_time_us).toBe(11_000_000);
    expect(next.expected_output_duration_us).toBe(20_000_000);
    expect(
      code(() => applyOperation(base, op("timeline.trim", { span_id: "span-a", source_start_us: 50_000_000, source_end_us: 61_000_000 }), ctx)),
    ).toBe("span.out_of_bounds");
  });

  it("crop keyframe insert keeps order; crop does not touch timing", () => {
    const kf = { source_time_us: 35_000_000, x: 0.1, y: 0, width: 0.31640625, height: 1 };
    const next = applyOperation(base, op("crop.set_keyframe", { span_id: "span-b", keyframe: kf }), ctx);
    expect(next.crop_tracks.find((t) => t.span_id === "span-b")!.keyframes).toEqual([kf]);
    expect(next.spans).toEqual(base.spans);
    expect(code(() => applyOperation(base, op("crop.set_keyframe", { span_id: "span-b", keyframe: { ...kf, x: 0.9 } }), ctx))).toBe(
      "operation.produces_invalid",
    );
  });

  it("restore creates a new revision from history", () => {
    const edited = applyOperation(base, op("audio.set_gain", { gain_db: 5 }), ctx);
    const restored = restoreRevision(edited, base);
    expect(restored.revision).toBe(5);
    expect(restored.audio.gain_db).toBe(0);
  });
});
