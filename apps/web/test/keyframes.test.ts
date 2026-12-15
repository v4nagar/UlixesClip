import { describe, expect, it } from "vitest";
import {
  changeTransform,
  keyTime,
  moveKey,
  toggleKey,
  transformAt,
  visibleKeys,
} from "../src/app/app/studio/keyframes";
import { adjustLayer, makeLayer, type Shot } from "../src/app/app/studio/sequence";

const layer = makeLayer({ start: 2, end: 10, length: 15, speed: 2, volume: 1 } as Shot, 3);
const start = toggleKey(layer, 3);
const animated = changeTransform(start, 5, { x: 1, y: 0, opacity: 0, scale: 1.48, rotation: 720 });

describe("layer animation", () => {
  it("supports old static layers and enables automatic keys only after the first diamond", () => {
    expect(transformAt(layer, 4).rotation).toBe(0);
    expect(changeTransform(layer, 4, { opacity: 0.4 }).keys).toBeUndefined();
    expect(animated.keys?.map((k) => k.source)).toEqual([2, 6]);
    expect(changeTransform(animated, 5.001, { rotation: -90 }).keys).toHaveLength(2);
    expect(changeTransform(animated, 4, { rotation: 90 }).keys).toHaveLength(3);
  });
  it("interpolates the entire transform, retaining full turns", () => {
    expect(transformAt(animated, 4)).toEqual({ x: 0.75, y: 0.25, opacity: 0.5, scale: 0.98, rotation: 360 });
    expect(transformAt(animated, 6).rotation).toBe(720);
  });
  it.each([
    ["in", 0.25],
    ["out", 0.75],
    ["smooth", 0.5],
    ["hold", 0],
  ] as const)("uses %s easing from the preceding key", (ease, factor) => {
    const l = { ...animated, keys: animated.keys!.map((k) => ({ ...k, ease })) };
    expect(transformAt(l, 4).rotation).toBe(720 * factor);
    expect(transformAt(l, 5).rotation).toBe(720);
  });
  it("preserves source timing when trimming, moving, and splitting", () => {
    const trimmed = adjustLayer(animated, "left", 0.6);
    expect(visibleKeys(trimmed)).toHaveLength(1);
    expect(transformAt(trimmed, 4)).toEqual(transformAt(animated, 4));
    const moved = transformAt(adjustLayer(trimmed, "move", 4), 8);
    for (const k of ["x", "y", "opacity", "rotation", "scale"] as const) {
      expect(moved[k]).toBeCloseTo(transformAt(animated, 4)[k], 10);
    }
    expect(transformAt({ ...animated, start: 4, at: 4 }, 4)).toEqual(transformAt(animated, 4));
  });
  it("prevents diamonds from crossing and keeps a static pose when deleting the last key", () => {
    const moved = moveKey(animated, animated.keys![0], 6);
    expect(keyTime(moved, moved.keys![0])).toBeCloseTo(5 - 1 / 30);
    const cleared = toggleKey(toggleKey(animated, 3), 5);
    expect(cleared.keys).toBeUndefined();
    expect(cleared.rotation).toBe(720);
  });
});
