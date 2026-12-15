import { describe, expect, it } from "vitest";
import { empty, makeLayer, type Shot } from "../src/app/app/studio/sequence";
import { gradeTables, needsPixels } from "../src/app/app/studio/grade";
import { titleReveal } from "../src/app/app/studio/graphics";
import { musicGain, normalizeGain, speechAt } from "../src/app/app/studio/audio";
import {
  applyStyle,
  editPoints,
  nextPoint,
  pickStyle,
  snapLayer,
  toggleMarker,
} from "../src/app/app/studio/timeline";

const shot = (id: string, end: number, extra: Partial<Shot> = {}) =>
  ({ id, start: 0, end, length: 10, speed: 1, volume: 1, image: false, ...extra }) as Shot;

describe("color grade", () => {
  it("is a no-op until a pixel effect is set", () => {
    expect(needsPixels({})).toBe(false);
    expect(needsPixels({ vignette: 1, blur: 1 })).toBe(false);
    const [r, g, b] = gradeTables({});
    expect([r[0], g[128], b[255]]).toEqual([0, 128, 255]);
  });
  it("keeps black and white fixed while shadows and highlights bend the middle", () => {
    const [lift] = gradeTables({ shadows: 1 });
    expect(lift[0]).toBe(0);
    expect(lift[255]).toBe(255);
    expect(lift[64]).toBeGreaterThan(64);
    const [crush] = gradeTables({ highlights: -1 });
    expect(crush[192]).toBeLessThan(192);
  });
  it("warms red and cools blue with temperature", () => {
    const [r, , b] = gradeTables({ temperature: 1 });
    expect(r[128]).toBeGreaterThan(128);
    expect(b[128]).toBeLessThan(128);
  });
});

describe("title animation", () => {
  it("reveals typewriter text over time and finishes other entrances in under half a second", () => {
    expect(titleReveal("type", 0, "Hello").chars).toBe(0);
    expect(titleReveal("type", 0.2, "Hello").chars).toBe(3);
    expect(titleReveal("type", 5, "Hello").chars).toBe(5);
    expect(titleReveal("fade", 0, "Hi").alpha).toBe(0);
    expect(titleReveal("pop", 0.45, "Hi").scale).toBeCloseTo(1);
    expect(titleReveal("rise", 1, "Hi").rise).toBe(0);
    expect(titleReveal(undefined, 0, "Hi")).toEqual({ alpha: 1, scale: 1, rise: 0, chars: 2 });
  });
});

describe("audio tools", () => {
  it("ducks music while a clip with sound plays and eases back after it", () => {
    const d = { ...empty, level: 0.5, duck: 0.8, clips: [shot("a", 2), shot("b", 2, { muted: true })] };
    expect(speechAt(d, 1)).toBe(1);
    expect(musicGain(d, 1)).toBeCloseTo(0.1);
    expect(speechAt(d, 2.15)).toBeCloseTo(0.5);
    expect(musicGain(d, 3.5)).toBe(0.5);
    expect(musicGain({ ...d, duck: 0 }, 1)).toBe(0.5);
  });
  it("counts audible video layers as dialogue", () => {
    const layer = { ...makeLayer(shot("v", 3), 10), muted: false };
    const d = { ...empty, duck: 1, level: 1, clips: [shot("s", 1, { image: true })], layers: [layer] };
    expect(musicGain(d, 11)).toBe(0);
    expect(musicGain(d, 0.5)).toBe(1);
  });
  it("normalizes peaks to -1 dBFS within the 200% limit", () => {
    expect(normalizeGain(0.891)).toBeCloseTo(1);
    expect(normalizeGain(0.1)).toBe(2);
    expect(normalizeGain(0)).toBe(1);
  });
});

describe("timeline tools", () => {
  const d = { ...empty, clips: [shot("a", 2), shot("b", 3)], markers: [4] };
  it("lists cuts, markers and layer edges as edit points", () => {
    const layer = makeLayer(shot("l", 1), 0.5);
    expect(editPoints({ ...d, layers: [layer] })).toEqual([0, 0.5, 1.5, 2, 4, 5]);
    expect(editPoints({ ...d, layers: [layer] }, layer.id)).toEqual([0, 2, 4, 5]);
    expect(nextPoint([0, 2, 4, 5], 2, 1)).toBe(4);
    expect(nextPoint([0, 2, 4, 5], 2, -1)).toBe(0);
    expect(nextPoint([0, 2], 2, 1)).toBeUndefined();
  });
  it("toggles markers at the playhead", () => {
    expect(toggleMarker([4], 1)).toEqual([1, 4]);
    expect(toggleMarker([1, 4], 1.01)).toEqual([4]);
  });
  it("snaps whichever layer edge is closer", () => {
    const layer = makeLayer(shot("l", 1), 0);
    expect(snapLayer(layer, "move", 1.95, [2], 0.1).at).toBe(2);
    expect(snapLayer(layer, "move", 0.93, [2], 0.1).at).toBeCloseTo(1);
    expect(snapLayer(layer, "move", 1.5, [2], 0.1).at).toBe(1.5);
    expect(snapLayer(layer, "move", 1.95, [2], 0).at).toBe(1.95);
    const right = snapLayer(layer, "right", -0.08, [0.9], 0.1);
    expect(right.end).toBeCloseTo(0.9);
  });
  it("copies style without giving still images a volume", () => {
    const source = shot("a", 2, { look: "Noir", temperature: 0.4, volume: 1.6, eq: "voice", size: 9 });
    const style = pickStyle(source);
    const still = applyStyle(shot("b", 2, { image: true, volume: 1 }), style);
    expect(still).toMatchObject({ look: "Noir", temperature: 0.4, size: 9, volume: 1 });
    const color = pickStyle(source, ["color"]);
    expect(color).not.toHaveProperty("eq");
    expect(applyStyle(shot("c", 2), style).volume).toBe(1.6);
  });
});
