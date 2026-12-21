import { describe, it, expect } from "vitest";
import { bezier } from "../src/app/app/studio/keyframes";
import { parseCube, mapCube, smoothPath, offsetAt } from "../src/app/app/studio/picture";
import { parseCaptions, beats } from "../src/app/app/studio/decorations";
import { calendarDays } from "../src/app/app/publishing/Calendar";

describe("3D LUT", () => {
  it("interpolates colors, including upper endpoints, and preserves alpha", () => {
    const cube = parseCube(
      "LUT_3D_SIZE 2\n" + Array.from({ length: 8 }, (_, i) => [1 - (i & 1), (i >> 1) & 1, i >> 2].join(" ")).join("\n"),
      "invert red",
    );
    const colors = new Uint8ClampedArray([50, 73, 255, 32, 255, 0, 0, 255]);
    mapCube(colors, cube);
    expect([...colors]).toEqual([205, 73, 255, 32, 0, 0, 0, 255]);
  });
  it("rejects incomplete or incompatible cubes", () => {
    expect(() => parseCube("LUT_3D_SIZE 2\n0 0 0", "x")).toThrow();
    expect(() => parseCube("DOMAIN_MIN -1 -1 -1", "x")).toThrow();
  });
});
it("keeps Bézier endpoints and uses both time handles", () => {
  expect(bezier(0)).toBe(0);
  expect(bezier(1)).toBe(1);
  expect(bezier(0.25, [0, 0, 1, 1])).toBeCloseTo(0.25, 4);
  expect(bezier(0.5, [0.1, 0.8, 0.2, 0.9])).toBeGreaterThan(0.8);
});
it("smooths excursions and interpolates stabilization between sampled frames", () => {
  const path = smoothPath([0, 0.1, 0].map((x, t) => ({ t, x, y: 0 })));
  expect(path[1].x).toBe(-0.05);
  expect(offsetAt(path, 1.5)?.x).toBeCloseTo((path[1].x + path[2].x) / 2);
});
it("reads multiline SRT and timed WebVTT with optional cue settings", () => {
  expect(parseCaptions("1\r\n00:00:00,500 --> 00:00:02,000\r\nFirst\r\nline")).toEqual([
    { start: 0.5, end: 2, text: "First line" },
  ]);
  expect(parseCaptions("WEBVTT\n\n01:02.300 --> 01:05.000 align:start\n<b>Hi</b>")).toEqual([
    { start: 62.3, end: 65, text: "Hi" },
  ]);
  expect(() => parseCaptions("not timed")).toThrow();
});
it("marks onsets without rapid doubles or peaks after the timeline", () => {
  const peaks = new Float32Array(40);
  peaks[2] = 1;
  peaks[4] = 0.8;
  peaks[14] = 1;
  peaks[34] = 1;
  expect(beats({ peaks, rate: 25, peak: 1, seconds: 1.6 }, 1)).toEqual([0.08, 0.56]);
});
it("places February 29 and year boundaries in Monday-based calendar grids", () => {
  expect(calendarDays("2024-02")[31]).toBe("2024-02-29");
  expect(calendarDays("2025-01")[0]).toBe("2024-12-30");
});
