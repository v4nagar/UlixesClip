import { adjustLayer, duration, layout, type Draft, type MediaLayer, type Shot } from "./sequence";

export const styleGroups = {
  color: [
    "look",
    "lut",
    "backdrop",
    "brightness",
    "contrast",
    "saturation",
    "temperature",
    "tint",
    "shadows",
    "highlights",
    "vignette",
    "grain",
    "blur",
    "hue",
    "fade",
    "background",
  ],
  text: [
    "color",
    "size",
    "position",
    "font",
    "customFont",
    "titleBox",
    "outline",
    "outlineColor",
    "shadow",
    "titleAnim",
  ],
  audio: ["volume", "eq", "noiseGate", "fadeIn", "fadeOut"],
} as const satisfies Record<string, readonly (keyof Shot)[]>;
export type Style = Partial<Shot>;
export function pickStyle(c: Shot, groups: (keyof typeof styleGroups)[] = ["color", "text", "audio"]): Style {
  const out: Record<string, unknown> = {};
  for (const g of groups) for (const k of styleGroups[g]) out[k] = c[k];
  return out as Style;
}
export const applyStyle = (c: Shot, s: Style): Shot => ({ ...c, ...s, ...(c.image ? { volume: c.volume } : {}) });

// Every point an edit can snap or jump to: cuts, layer edges, markers and both ends.
export function editPoints(d: Draft, skip?: string) {
  const points = [0];
  for (const s of layout(d.clips)) points.push(s.at, s.until);
  for (const l of d.layers ?? []) if (l.id !== skip) points.push(l.at, l.at + duration(l));
  points.push(...(d.markers ?? []));
  return [...new Set(points.map((p) => Math.round(p * 1000) / 1000))].sort((a, b) => a - b);
}
export function nextPoint(points: number[], t: number, dir: 1 | -1) {
  const eps = 1 / 60;
  return dir > 0 ? points.find((p) => p > t + eps) : points.findLast((p) => p < t - eps);
}
export function nearest(points: number[], t: number, tolerance: number) {
  let best: number | undefined;
  for (const p of points)
    if (Math.abs(p - t) <= tolerance && (best === undefined || Math.abs(p - t) < Math.abs(best - t))) best = p;
  return best;
}
// Drag a layer by `delta`, then pull the edge being dragged onto the closest snap point.
export function snapLayer(
  initial: MediaLayer,
  mode: "move" | "left" | "right",
  delta: number,
  points: number[],
  tolerance: number,
) {
  const next = adjustLayer(initial, mode, delta);
  if (!points.length || tolerance <= 0) return next;
  const start = next.at,
    end = next.at + duration(next);
  let shift: number | undefined;
  if (mode === "left") shift = sub(nearest(points, start, tolerance), start);
  else if (mode === "right") shift = sub(nearest(points, end, tolerance), end);
  else {
    const a = sub(nearest(points, start, tolerance), start),
      b = sub(nearest(points, end, tolerance), end);
    shift = a === undefined ? b : b === undefined || Math.abs(a) <= Math.abs(b) ? a : b;
  }
  return shift ? adjustLayer(initial, mode, delta + shift) : next;
}
const sub = (p: number | undefined, x: number) => (p === undefined ? undefined : p - x);

export function toggleMarker(markers: number[] = [], t: number) {
  const hit = markers.findIndex((m) => Math.abs(m - t) < 1 / 30);
  if (hit >= 0) return markers.filter((_, i) => i !== hit);
  return [...markers, Math.round(t * 1000) / 1000].sort((a, b) => a - b);
}

// A still PNG of one source frame, for freeze frames.
export async function grabFrame(file: File, at: number): Promise<File> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(Error("Cannot read " + file.name));
      video.src = url;
    });
    await new Promise<void>((resolve, reject) => {
      video.onseeked = () => resolve();
      video.onerror = () => reject(Error("Cannot seek " + file.name));
      video.currentTime = Math.max(0, Math.min(video.duration - 0.001, at));
    });
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")!.drawImage(video, 0, 0);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (!blob) throw Error("Could not capture the frame.");
    return new File([blob], file.name.replace(/\.[^.]+$/, "") + " freeze.png", { type: "image/png" });
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}
