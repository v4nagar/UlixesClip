import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixturesDir, mergePatch } from "@ulixes/contracts";
import {
  durationUs,
  frameIndex,
  frameStartUs,
  outputToSource,
  remapInterval,
  sourceToOutputs,
  validateComposition,
  type SpanInterval,
} from "../src/index.js";

const read = (p: string) => JSON.parse(readFileSync(join(fixturesDir, p), "utf8"));
const vectors = read("timing-vectors.json");
const toSpans = (pairs: number[][]): SpanInterval[] => pairs.map(([a, b]) => ({ source_start_us: a!, source_end_us: b! }));

describe("shared timing vectors", () => {
  for (const c of vectors.cases) {
    const spans = toSpans(c.spans);
    describe(c.name, () => {
      it("duration", () => expect(durationUs(spans)).toBe(c.duration_us));
      for (const [t, want] of c.source_to_outputs) it(`source ${t} -> ${JSON.stringify(want)}`, () => expect(sourceToOutputs(t, spans)).toEqual(want));
      for (const [t, want] of c.output_to_source) it(`output ${t} -> ${want}`, () => expect(outputToSource(t, spans)).toBe(want));
      for (const [[a, b], want] of c.remap_interval)
        it(`remap [${a},${b})`, () => expect(remapInterval(a, b, spans)).toEqual(want));
    });
  }
  it("rejects invalid spans", () => {
    for (const bad of vectors.invalid_spans) expect(() => durationUs(toSpans(bad))).toThrow();
  });
  it("rejects empty intervals", () => {
    for (const [a, b] of vectors.invalid_intervals) expect(() => remapInterval(a, b, toSpans([[0, 10]]))).toThrow();
  });
  for (const f of vectors.frame_rounding.cases) {
    it(`frame math ${f.fps_num}/${f.fps_den} @ ${f.time_us}`, () => {
      expect(frameIndex(f.time_us, f.fps_num, f.fps_den)).toBe(f.frame);
      expect(frameStartUs(f.frame, f.fps_num, f.fps_den)).toBe(f.frame_start_us);
    });
  }
});

describe("shared composition validation vectors", () => {
  const cases = read("compositions/cases.json");
  for (const c of cases.cases) {
    it(c.name, () => {
      const doc = mergePatch(read(`compositions/${c.base}.json`), c.merge_patch);
      const r = validateComposition(doc, { assetDurationUs: cases.asset_duration_us });
      expect(r.ok).toBe(c.valid);
      if (!r.ok && !c.valid) {
        const codes = r.issues.map((i) => i.code);
        expect(codes).toContain(c.layer === "schema" ? "schema" : c.error_code);
      }
    });
  }
});
