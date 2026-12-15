import { describe, expect, it } from "vitest";
import {
  activeAt,
  adjustLayer,
  empty,
  layerRect,
  makeLayer,
  projectLength,
  clipGain,
  clock,
  duration,
  exportSettings,
  framing,
  locate,
  pictureScale,
  split,
  titleVisible,
  total,
  type Shot,
} from "../src/app/app/studio/sequence";

const fast = { id: "a", start: 4, end: 10, speed: 2, title: "Intro" } as Shot;
const slow = { id: "b", start: 0, end: 2, speed: 0.5 } as Shot;

describe("Studio sequence", () => {
  it("extends the sequence for independent layers and leaves gaps intact", () => {
    const layer = makeLayer(fast, 5);
    expect(projectLength({ ...empty, clips: [slow], layers: [layer] })).toBe(8);
    expect(activeAt(layer, 4.99)).toBe(false);
    expect(activeAt(layer, 5)).toBe(true);
    expect(activeAt(layer, 8)).toBe(false);
    expect(projectLength({ ...empty, clips: [fast] })).toBe(3);
  });
  it("moves without changing the source range, trims at playback speed and respects source limits", () => {
    const l = makeLayer({ ...fast, length: 12 }, 1);
    expect(adjustLayer(l, "move", -5)).toEqual({ ...l, at: 0 });
    expect(adjustLayer(l, "left", 1)).toEqual({ ...l, at: 2, start: 6 });
    expect(adjustLayer(l, "left", -5)).toEqual({ ...l, at: 0, start: 2 });
    expect(adjustLayer(l, "right", 9).end).toBe(12);
    expect(adjustLayer(l, "right", -9).end).toBeCloseTo(4.1);
  });
  it("keeps matching placement in the preview and 4K export", () => {
    const l = { ...makeLayer({ ...fast, sourceWidth: 1600, sourceHeight: 900 }, 0), scale: 0.5, x: 0.25, y: 0.75 };
    expect(layerRect(l, 1280, 720)).toEqual({ left: 0, top: 360, width: 640, height: 360 });
    expect(layerRect(l, 3840, 2160)).toEqual({ left: 0, top: 1080, width: 1920, height: 1080 });
  });
  it("keeps motion continuous across a split at double speed", () => {
    const c = { ...fast, x: 0, y: 1, zoom: 1, motion: { x: 1, y: 0, zoom: 3 } };
    const [left, right] = split(c, 1.5)!;
    expect(framing(left, 1.5)).toEqual({ x: 0.5, y: 0.5, zoom: 2 });
    expect(framing(right, 0)).toEqual(framing(left, 1.5));
    for (const key of ["x", "y", "zoom"] as const) {
      expect(framing(right, 1)[key]).toBeCloseTo(framing(c, 2.5)[key], 12);
    }
  });

  it("keeps a timed title on the original source frames after splitting", () => {
    const [left, right] = split({ ...fast, titleFrom: 7, titleUntil: 9 }, 1)!;
    expect(titleVisible(left, 0.5)).toBe(false);
    expect(titleVisible(right, 0.5)).toBe(true);
    expect(titleVisible(right, 1.5)).toBe(false);
  });

  it("fades audio in playback seconds and respects mute", () => {
    const c = { ...fast, volume: 0.8, fadeIn: 1, fadeOut: 0.5 };
    expect([0, 0.5, 1, 2.75, 3].map((t) => clipGain(c, t))).toEqual([0, 0.4, 0.8, 0.4, 0]);
    expect(clipGain({ ...c, muted: true }, 1)).toBe(0);
  });

  it("fits a quarter-turned landscape frame in portrait without enlargement", () => {
    expect(pictureScale({ ...fast, fit: "contain", rotation: 90 }, 1080, 1920, 1920, 1080)).toBe(1);
  });
  it("keeps the selected aspect ratio at high resolution", () => {
    expect(exportSettings("9:16", 2160)).toEqual({ width: 2160, height: 3840, bitrate: 60_000_000 });
    expect(exportSettings("16:9", 1080)).toEqual({ width: 1920, height: 1080, bitrate: 20_000_000 });
    expect(exportSettings("4:5", 1440).height).toBe(1800);
    expect(exportSettings("1:1", 720).width).toBe(720);
  });
  it("maps the playhead across trims and speed changes", () => {
    const shots = [fast, slow];
    expect(total(shots)).toBe(7);
    expect(locate(shots, 3)).toEqual({ i: 1, offset: 3, local: 0 });
    expect(locate(shots, 4.25).local).toBe(1.25);
    expect(locate(shots, 10).local).toBe(duration(slow));
    expect(locate(shots, -1).local).toBe(0);
  });

  it("splits at source time without changing playback length or styling", () => {
    const parts = split(fast, 1.5)!;
    expect(parts[0].end).toBe(7);
    expect(parts[1].start).toBe(7);
    expect(parts[1].title).toBe("Intro");
    expect(parts[1].id).not.toBe(fast.id);
    expect(total(parts)).toBe(duration(fast));
    expect(fast.end).toBe(10);
  });

  it("rejects tiny fragments on either side", () => {
    expect(split(slow, 0.1)).toBeNull();
    expect(split(fast, 2.99)).toBeNull();
  });

  it("carries rounded hundredths into the next minute", () => {
    expect(clock(59.999)).toBe("01:00.00");
  });
});
