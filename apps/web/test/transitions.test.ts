import { describe, it, expect } from "vitest";
import { layout, locate, total, spanGain, split, transitionLimit, type Shot } from "../src/app/app/studio/sequence";
import { blendProgress } from "../src/app/app/studio/transitions";

const a = {
  id: "a",
  start: 0,
  end: 4,
  speed: 2,
  volume: 1,
  transition: { kind: "zoom", seconds: 0.8, to: "b" },
} as Shot;
const b = { id: "b", start: 3, end: 5, speed: 1, volume: 1 } as Shot;
describe("main track transitions", () => {
  it("shares playback time and crossfades at the middle of a cut", () => {
    const [outgoing, incoming] = layout([a, b]);
    expect(total([a, b])).toBeCloseTo(3.2);
    expect(incoming.at).toBeCloseTo(1.2);
    expect(locate([a, b], 1.5).i).toBe(0);
    expect(locate([a, b], 1.7).local).toBeCloseTo(0.5);
    expect(spanGain(outgoing, 1.6)).toBeCloseTo(0.5);
    expect(spanGain(incoming, 0.4)).toBeCloseTo(0.5);
    expect(blendProgress(outgoing, 1.2)).toBeCloseTo(0);
    expect(blendProgress(outgoing, 1.6)).toBeCloseTo(0.5);
    expect(blendProgress(outgoing, 2)).toBe(1);
  });
  it("caps adjacent effects when the middle clip is shortened", () => {
    const middle = { ...b, end: 4, transition: { ...a.transition!, to: "c" } };
    const spans = layout([a, middle, { ...b, id: "c" }]);
    expect(spans[1].incoming).toBe(0.5);
    expect(spans[1].outgoing).toBe(0.5);
    expect(spans[2].at).toBe(spans[0].until);
    expect(transitionLimit(a, { ...b, end: 3.04 })).toBe(0);
  });
  it("keeps a transition with its own pair and moves it to the right half on split", () => {
    expect(total([a, { ...b, id: "other" }])).toBe(4);
    const halves = split(a, 0.3)!;
    expect(halves[0].transition).toBeUndefined();
    expect(layout([...halves, b])[1].outgoing).toBe(0.8);
  });
});
