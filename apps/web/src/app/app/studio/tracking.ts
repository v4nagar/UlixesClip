import { ALL_FORMATS, Input, BlobSource, CanvasSink } from "mediabunny";
import { duration, paint, ratios, sourceTime, type Draft, type MediaLayer, type Span } from "./sequence";
import { transformAt, type Keyframe } from "./keyframes";

type Point = { x: number; y: number };
// Search for the previous 13×13 patch in a small neighborhood of the current frame.
export function follow(previous: Uint8ClampedArray, next: Uint8ClampedArray, w: number, h: number, p: Point) {
  let best = Infinity,
    match = p;
  const { x, y } = p;
  for (let dy = -12; dy <= 12; dy++)
    for (let dx = -12; dx <= 12; dx++) {
      if (x + dx < 6 || y + dy < 6 || x + dx >= w - 6 || y + dy >= h - 6) continue;
      let cost = (dx * dx + dy * dy) * 0.1;
      for (let j = -6; j <= 6 && cost < best; j++)
        for (let i = -6; i <= 6; i++) {
          const offset = 4 * ((y + j) * w + x + i),
            other = offset + 4 * (dy * w + dx);
          for (let c = 0; c < 3; c++) cost += Math.abs(previous[offset + c] - next[other + c]);
        }
      if (cost < best) {
        best = cost;
        match = { x: x + dx, y: y + dy };
      }
    }
  return best > 13 * 13 * 3 * 45 ? null : match;
}
export async function trackMotion(l: MediaLayer, span: Span, ratio: Draft["ratio"], time: number) {
  const c = span.shot;
  const end = Math.min(time + 5, span.until - span.outgoing, l.at + duration(l) - 0.001);
  if (c.image || time < span.at + span.incoming || time < l.at || end - time < 0.1)
    throw Error("Place the playhead inside both the layer and a main video, outside transitions.");
  const canvas = document.createElement("canvas");
  const [width, height] = ratios[ratio];
  const w = (canvas.width = Math.round(width / 6)),
    h = (canvas.height = Math.round(height / 6));
  const g = canvas.getContext("2d", { willReadFrequently: true })!;
  const start = transformAt(l, time);
  let p = { x: Math.round(start.x * w), y: Math.round(start.y * h) };
  if (p.x < 6 || p.y < 6 || p.x >= w - 6 || p.y >= h - 6) throw Error("Move the layer center farther from the edge.");
  const initial = p;
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(c.file) });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw Error("No video to track.");
    const origin = await input.getFirstTimestamp();
    const firstFrame = await video.getFirstTimestamp();
    const times = Array.from({ length: 1 + Math.floor((end - time) * 10) }, (_, i) => time + i / 10);
    const frames = new CanvasSink(video, { poolSize: 1 }).canvasesAtTimestamps(
      times.map((t) => Math.max(firstFrame, origin + Math.min(c.end - 0.00001, sourceTime(c, t - span.at)))),
    );
    const keys: Keyframe[] = [];
    let previous: Uint8ClampedArray | undefined;
    for await (const frame of frames) {
      if (!frame) break;
      const t = times[keys.length];
      paint(canvas, frame.canvas, { ...c, title: "", grain: 0 }, t - span.at);
      const pixels = g.getImageData(0, 0, w, h).data;
      if (previous) {
        const next = follow(previous, pixels, w, h, p);
        if (!next) break;
        p = next;
      }
      keys.push({
        ...transformAt(l, t),
        source: l.start + (t - l.at) * l.speed,
        x: start.x + (p.x - initial.x) / w,
        y: start.y + (p.y - initial.y) / h,
        ease: "linear",
      });
      previous = pixels;
    }
    if (keys.length < 2) throw Error("Could not follow that feature. Try a higher-contrast area.");
    const retained = (l.keys ?? []).filter(
      (k) => k.source < keys[0].source - 1e-6 || k.source > keys.at(-1)!.source + 1e-6,
    );
    return { ...l, keys: [...retained, ...keys].sort((a, b) => a.source - b.source) };
  } finally {
    input.dispose();
  }
}
