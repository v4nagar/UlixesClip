import type { Shot } from "./sequence";

export type Cube = { name: string; size: number; values: Float32Array };
export function parseCube(text: string, name: string): Cube {
  let size = 0;
  const rows: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const raw = line.split("#")[0].trim();
    if (!raw || /^TITLE\s/.test(raw)) continue;
    const [label, ...args] = raw.split(/\s+/);
    if (label === "LUT_3D_SIZE") {
      size = Number(args[0]);
      if (!Number.isInteger(size) || size < 2 || size > 65) throw Error("Use a 2–65 point 3D LUT.");
      continue;
    }
    if (label === "DOMAIN_MIN" || label === "DOMAIN_MAX") {
      if (args.length !== 3 || args.some((v) => Number(v) !== (label === "DOMAIN_MIN" ? 0 : 1)))
        throw Error("Only a 0–1 LUT domain is supported.");
      continue;
    }
    const rgb = [label, ...args].map(Number);
    if (!size || rgb.length !== 3 || !rgb.every(Number.isFinite) || rows.length >= size ** 3 * 3)
      throw Error("Invalid 3D .cube data.");
    rows.push(...rgb);
  }
  if (!size || rows.length !== size ** 3 * 3) throw Error("Incomplete 3D .cube file.");
  return { name, size, values: Float32Array.from(rows, (n) => n * 255) };
}
// .cube stores red as the fastest-changing index. Interpolate between eight neighboring colors.
export function mapCube(data: Uint8ClampedArray, { size: n, values: v }: Cube) {
  const step = (n - 1) / 255,
    sy = n * 3,
    sz = n * sy;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] * step,
      g = data[i + 1] * step,
      b = data[i + 2] * step;
    const x = Math.min(n - 2, Math.floor(r)),
      y = Math.min(n - 2, Math.floor(g)),
      z = Math.min(n - 2, Math.floor(b));
    const dx = r - x,
      dy = g - y,
      dz = b - z;
    for (let c = 0; c < 3; c++) {
      const a = x * 3 + y * sy + z * sz + c,
        d = a + sz;
      const bottom = (v[a] * (1 - dx) + v[a + 3] * dx) * (1 - dy) + (v[a + sy] * (1 - dx) + v[a + sy + 3] * dx) * dy;
      const top = (v[d] * (1 - dx) + v[d + 3] * dx) * (1 - dy) + (v[d + sy] * (1 - dx) + v[d + sy + 3] * dx) * dy;
      data[i + c] = bottom * (1 - dz) + top * dz;
    }
  }
}
export function applyCube(ctx: CanvasRenderingContext2D, w: number, h: number, cube: Cube) {
  const pixels = ctx.getImageData(0, 0, w, h);
  mapCube(pixels.data, cube);
  ctx.putImageData(pixels, 0, 0);
}
export type Correction = { t: number; x: number; y: number };
export function offsetAt(path: Correction[] | undefined, t: number) {
  if (!path?.length || t < path[0].t) return;
  let lo = 0,
    hi = path.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (path[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = path[lo],
    b = path[hi],
    f = Math.min(1, (t - a.t) / (b.t - a.t || 1));
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
}
export function smoothPath(path: Correction[]) {
  return path.map((p, i) => {
    const neighbors = path.slice(Math.max(0, i - 4), i + 5);
    const axis = (k: "x" | "y") =>
      Math.max(-0.05, Math.min(0.05, neighbors.reduce((s, n) => s + n[k], 0) / neighbors.length - p[k]));
    return { t: p.t, x: axis("x"), y: axis("y") };
  });
}
export async function stabilize(c: Shot, signal: AbortSignal, progress: (n: number) => void) {
  const { Input, BlobSource, ALL_FORMATS, CanvasSink } = await import("mediabunny");
  const { follow } = await import("./tracking");
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(c.file) });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw Error("Missing video.");
    const origin = await input.getFirstTimestamp(),
      first = await track.getFirstTimestamp();
    const times = Array.from({ length: Math.ceil((c.end - c.start) * 15) }, (_, i) => c.start + i / 15);
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 100;
    const g = canvas.getContext("2d", { willReadFrequently: true })!;
    let previous: Uint8ClampedArray | undefined,
      x = 0,
      y = 0;
    const path: Correction[] = [];
    const median = (list: number[]) => list.sort((a, b) => a - b)[list.length >> 1];
    for await (const frame of new CanvasSink(track, { poolSize: 1 }).canvasesAtTimestamps(
      times.map((t) => Math.max(first, origin + t)),
    )) {
      signal.throwIfAborted();
      if (!frame) throw Error("Cannot decode stabilization frames.");
      g.drawImage(frame.canvas, 0, 0, 160, 100);
      const pixels = g.getImageData(0, 0, 160, 100).data;
      if (previous) {
        const dx: number[] = [],
          dy: number[] = [];
        for (const u of [32, 80, 128])
          for (const v of [20, 50, 80]) {
            const match = follow(previous, pixels, 160, 100, { x: u, y: v });
            if (match) {
              dx.push(match.x - u);
              dy.push(match.y - v);
            }
          }
        if (dx.length >= 3) {
          x += median(dx) / 160;
          y += median(dy) / 100;
        }
      }
      path.push({ x, y, t: times[path.length] });
      previous = pixels;
      if (path.length % 10 === 0) progress(Math.round((path.length / times.length) * 100));
    }
    if (path.length < 2) throw Error("Clip too short to stabilize.");
    return smoothPath(path);
  } finally {
    input.dispose();
  }
}

const fonts = new WeakMap<File, Promise<string>>();
export function loadFont(file: File) {
  let task = fonts.get(file);
  if (!task) {
    task = (async () => {
      const family = "Studio" + crypto.randomUUID().replaceAll("-", "");
      const font = await new FontFace(family, await file.arrayBuffer(), { weight: "800" }).load();
      document.fonts.add(font);
      return family;
    })();
    fonts.set(file, task);
  }
  return task;
}
