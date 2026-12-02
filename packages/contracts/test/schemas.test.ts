import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  fixturesDir,
  mergePatch,
  validateCompositionSchema,
  validateEditOperationSchema,
  validateTranscriptSchema,
} from "../src/index.js";

const read = (p: string) => JSON.parse(readFileSync(join(fixturesDir, p), "utf8"));
const cases = read("compositions/cases.json");

describe("composition schema vectors (shared with Python)", () => {
  for (const c of cases.cases) {
    const doc = mergePatch(read(`compositions/${c.base}.json`), c.merge_patch);
    const schemaShouldPass = c.valid || c.layer === "semantic";
    it(`${c.name} -> schema ${schemaShouldPass ? "accepts" : "rejects"}`, () => {
      expect(validateCompositionSchema(doc)).toBe(schemaShouldPass);
    });
  }
});

describe("edit operation schema", () => {
  const ok = { operation_id: "op-00000001", base_revision: 3 };
  it("accepts a typed trim", () => {
    expect(
      validateEditOperationSchema({ ...ok, type: "timeline.trim", payload: { span_id: "span-a", source_start_us: 1, source_end_us: 2 } }),
    ).toBe(true);
  });
  it("rejects payload that belongs to another type", () => {
    expect(validateEditOperationSchema({ ...ok, type: "timeline.trim", payload: { gain_db: 3 } })).toBe(false);
  });
  it("rejects unknown operation type", () => {
    expect(validateEditOperationSchema({ ...ok, type: "ffmpeg.raw_filter", payload: {} })).toBe(false);
  });
  it("accepts crop keyframe via cross-schema ref and rejects out-of-range values", () => {
    const kf = { source_time_us: 0, x: 0, y: 0, width: 0.5, height: 1 };
    expect(validateEditOperationSchema({ ...ok, type: "crop.set_keyframe", payload: { span_id: "s", keyframe: kf } })).toBe(true);
    expect(
      validateEditOperationSchema({ ...ok, type: "crop.set_keyframe", payload: { span_id: "s", keyframe: { ...kf, width: 2 } } }),
    ).toBe(false);
  });
});

describe("transcript schema", () => {
  const word = {
    id: "word-001",
    source_start_us: 10000000,
    source_end_us: 10400000,
    text_original: "Welcome",
    text_corrected: null,
    language: "en",
    speaker_id: null,
    confidence: 0.92,
  };
  it("accepts spec example word", () => {
    expect(validateTranscriptSchema({ schema_version: 1, language: "en", provider: "faster-whisper", model: "small", words: [word] })).toBe(true);
  });
  it("allows null confidence but not out-of-range", () => {
    const t = (w: object) => ({ schema_version: 1, language: "hi", provider: "x", model: "y", words: [w] });
    expect(validateTranscriptSchema(t({ ...word, confidence: null }))).toBe(true);
    expect(validateTranscriptSchema(t({ ...word, confidence: 1.5 }))).toBe(false);
  });
});
