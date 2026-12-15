import { describe, expect, it } from "vitest";
import { animatedPose, motionRange, presets, setMotion, timing, type Preset } from "../src/app/app/studio/layerMotion";
import { transformAt, changeTransform, toggleKey } from "../src/app/app/studio/keyframes";
import { makeLayer, adjustLayer, type Shot } from "../src/app/app/studio/sequence";

const layer = makeLayer(
  { start: 1, end: 9, length: 10, speed: 2, volume: 0.7, sourceWidth: 1600, sourceHeight: 900 } as Shot,
  2,
);
const pose = (l: typeof layer, t: number) => animatedPose(l, t, 1920, 1080);
describe("layer entrances and exits", () => {
  it.each(Object.keys(presets) as Preset[])("composes %s with existing keyframes without altering them", (kind) => {
    const animated = changeTransform(toggleKey(layer, 2), 5, { rotation: 120, x: 0.8, scale: 1.5, opacity: 0.6 });
    const l = setMotion(setMotion(animated, "enter", kind, 30), "exit", kind, 30);
    expect(pose(l, 2.5)).not.toEqual(transformAt(l, 2.5));
    expect(pose(l, 5.5)).not.toEqual(transformAt(l, 5.5));
    expect(pose(l, 4)).toEqual(transformAt(l, 4));
    expect(l.keys).toBe(animated.keys);
    expect(l.volume).toBe(0.7);
  });
  it("keeps both ends attached when moving or trimming and restores durations", () => {
    const l = setMotion(setMotion(layer, "enter", "fade", 30), "exit", "zoom", 60);
    expect(motionRange(l, "exit").start).toBe(4);
    const moved = adjustLayer(l, "move", 2);
    expect(motionRange(moved, "enter").start).toBe(4);
    expect(motionRange(moved, "exit").end).toBe(8);
    const trimmed = adjustLayer(l, "left", 3);
    expect(timing(trimmed)).toEqual({ enter: 10, exit: 20, frames: 30 });
    expect(timing(adjustLayer(trimmed, "left", -3))).toEqual(timing(l));
  });
  it("limits each adjustment to the available time and removes just one end", () => {
    const l = setMotion(setMotion(layer, "enter", "fade", 30), "exit", "pop", 200);
    expect(timing(l)).toEqual({ enter: 30, exit: 90, frames: 120 });
    expect(pose(l, 2).opacity).toBe(0);
    expect(pose(l, 2.5).opacity).toBeCloseTo(0.5);
    const next = setMotion(l, "enter", undefined, 0);
    expect(next.exit).toEqual(l.exit);
    expect(pose(next, 2)).toEqual(transformAt(layer, 2));
  });
  it("moves a rotated layer completely outside the frame", () => {
    const l = setMotion({ ...layer, rotation: 90, scale: 2 }, "exit", "top", 30);
    expect(pose(l, 6).y).toBeCloseTo(-1920 / 1080);
  });
});
