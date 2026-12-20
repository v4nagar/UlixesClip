import { describe, it, expect } from "vitest";
import {
  duration,
  rateAt,
  sourceTime,
  timelineTime,
  split,
  makeLayer,
  empty,
  clipGain,
  type Shot,
} from "../src/app/app/studio/sequence";
import { musicGain } from "../src/app/app/studio/audio";
import { keyPixels } from "../src/app/app/studio/compositing";
import { follow } from "../src/app/app/studio/tracking";
import { wav } from "../src/app/app/studio/AudioTracks";

describe("Studio speed ramps", () => {
  const shot = { start: 3, end: 8, speed: 0.5, endSpeed: 2, volume: 1 } as Shot;
  it.each([false, true])("round trips source time and preserves a split (reverse=%s)", (reverse) => {
    const c = { ...shot, reverse };
    expect(duration(c)).toBe(4);
    expect(sourceTime(c, 0)).toBe(reverse ? 8 : 3);
    expect(sourceTime(c, 4)).toBe(reverse ? 3 : 8);
    const [left, right] = split(c, 1.5)!;
    expect(duration(left)).toBeCloseTo(1.5);
    expect(duration(right)).toBeCloseTo(2.5);
    expect(rateAt(left, 1.5)).toBeCloseTo(rateAt(right, 0));
    for (let t = 0; t <= 4; t += 0.125) {
      const source = sourceTime(c, t);
      expect(timelineTime(c, source)).toBeCloseTo(t);
      expect(t <= 1.5 ? sourceTime(left, t) : sourceTime(right, t - 1.5)).toBeCloseTo(source);
    }
  });
  it("leaves music unducked on reverse footage and effects", () => {
    const c = { ...shot, reverse: true };
    const fx = { ...makeLayer(c, 0), audioOnly: true, duckMusic: false };
    expect(clipGain(c, 1)).toBe(0);
    expect(musicGain({ ...empty, clips: [c], layers: [fx], level: 0.8, duck: 0.6 }, 1)).toBe(0.8);
  });
});
it("removes green, feathers the edge and preserves the subject's existing alpha", () => {
  const pixels = new Uint8ClampedArray([0, 255, 0, 255, 0, 205, 0, 200, 255, 10, 30, 170]);
  keyPixels(pixels, { color: "#00ff00", tolerance: 30, softness: 40 });
  expect([pixels[3], pixels[7], pixels[11]]).toEqual([0, 100, 170]);
});
it("tracks a moving feature and rejects a scene change", () => {
  const frame = (x: number, y: number) => {
    const data = new Uint8ClampedArray(48 * 48 * 4);
    for (let i = -4; i <= 4; i++)
      for (let j = -4; j <= 4; j++) {
        const start = ((y + i) * 48 + x + j) * 4;
        data.fill(255, start, start + 3);
      }
    return data;
  };
  const p = { x: 20, y: 20 };
  expect(follow(frame(20, 20), frame(26, 17), 48, 48, p)).toEqual({ x: 26, y: 17 });
  expect(follow(frame(20, 20), new Uint8ClampedArray(48 * 48 * 4), 48, 48, p)).toBeNull();
});
it("encodes seekable mono PCM with bounded samples", async () => {
  const file = wav("take", new Float32Array([-2, 0, 2]), 48000);
  const view = new DataView(await file.arrayBuffer());
  expect(view.getUint32(24, true)).toBe(48000);
  expect(view.getUint32(40, true)).toBe(6);
  expect(view.getInt16(44, true)).toBe(-32767);
  expect(view.getInt16(48, true)).toBe(32767);
});
