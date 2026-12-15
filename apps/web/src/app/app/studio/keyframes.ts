import type { MediaLayer } from "./sequence";

export type Transform = { x: number; y: number; scale: number; rotation: number; opacity: number };
export const easing = {
  linear: "Linear",
  smooth: "Ease in & out",
  in: "Ease in",
  out: "Ease out",
  hold: "Hold",
};
export type Keyframe = Transform & { source: number; ease: keyof typeof easing };

// Source seconds keep animation attached to the footage when moving, trimming or splitting.
export const keyTime = (l: MediaLayer, k: Keyframe) => l.at + (k.source - l.start) / l.speed;
export const visibleKeys = (l: MediaLayer) =>
  (l.keys ?? []).filter((k) => k.source >= l.start - 1e-8 && k.source < l.end - 1e-8);
export const editTime = (l: MediaLayer, t: number) =>
  Math.max(l.at, Math.min(t, l.at + (l.end - l.start) / l.speed - 0.00001));
const sourceAt = (l: MediaLayer, t: number) => l.start + (editTime(l, t) - l.at) * l.speed;
export const keyAt = (l: MediaLayer, t: number) => visibleKeys(l).find((k) => Math.abs(keyTime(l, k) - t) < 1 / 60);

function values(p: Omit<Transform, "rotation"> & { rotation?: number }): Transform {
  return { x: p.x, y: p.y, scale: p.scale, rotation: p.rotation ?? 0, opacity: p.opacity };
}

export function transformAt(l: MediaLayer, t: number): Transform {
  const keys = l.keys;
  if (!keys?.length) return values(l);
  const source = sourceAt(l, t);
  const i = keys.findIndex((k) => k.source > source + 1e-8);
  if (i === 0) return values(keys[0]);
  if (i < 0) return values(keys[keys.length - 1]);
  const a = keys[i - 1],
    b = keys[i];
  const f = Math.max(0, (source - a.source) / (b.source - a.source));
  const u = { linear: f, smooth: f * f * (3 - 2 * f), in: f * f, out: f * (2 - f), hold: 0 }[a.ease];
  const lerp = (k: keyof Transform) => a[k] + (b[k] - a[k]) * u;
  return { x: lerp("x"), y: lerp("y"), scale: lerp("scale"), rotation: lerp("rotation"), opacity: lerp("opacity") };
}

export function changeTransform(l: MediaLayer, t: number, patch: Partial<Transform>, force = false): MediaLayer {
  if (!force && !l.keys?.length) return { ...l, ...patch };
  const existing = keyAt(l, t);
  const previous = l.keys?.findLast((k) => k.source <= sourceAt(l, t));
  const key: Keyframe = {
    ...transformAt(l, t),
    ease: previous?.ease ?? "linear",
    source: sourceAt(l, t),
    ...existing,
    ...patch,
  };
  return { ...l, keys: [...(l.keys ?? []).filter((k) => k !== existing), key].sort((a, b) => a.source - b.source) };
}

export function toggleKey(l: MediaLayer, time: number): MediaLayer {
  const at = keyAt(l, time);
  if (!at) return changeTransform(l, time, {}, true);
  const keys = l.keys!.filter((k) => k !== at);
  return keys.length ? { ...l, keys } : { ...l, ...values(at), keys: undefined };
}

export function moveKey(l: MediaLayer, key: Keyframe, t: number): MediaLayer {
  const keys = [...(l.keys ?? [])],
    index = keys.indexOf(key);
  if (index < 0) return l;
  const gap = l.speed / 30;
  const lower = Math.max(l.start, (keys[index - 1]?.source ?? -Infinity) + gap);
  const upper = Math.min(l.end - 0.00001 * l.speed, (keys[index + 1]?.source ?? Infinity) - gap);
  if (lower > upper) return l;
  keys[index] = { ...key, source: Math.max(lower, Math.min(upper, sourceAt(l, t))) };
  return { ...l, keys };
}
