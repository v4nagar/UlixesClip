// Color grading shared by the preview and the export, so both produce the same pixels.
export type Grade = {
  temperature?: number;
  tint?: number;
  shadows?: number;
  highlights?: number;
  grain?: number;
  vignette?: number;
  blur?: number;
  hue?: number;
};
export const gradeKeys = ["temperature", "tint", "shadows", "highlights", "vignette", "grain", "blur", "hue"] as const;

export const needsPixels = (g: Grade) => !!(g.temperature || g.tint || g.shadows || g.highlights || g.grain);

const tables = new Map<string, Uint8ClampedArray[]>();
// One lookup table per channel: a tone curve that keeps pure black and white fixed, then a white balance gain.
export function gradeTables(g: Grade) {
  const s = g.shadows ?? 0,
    h = g.highlights ?? 0,
    t = g.temperature ?? 0,
    k = g.tint ?? 0;
  const id = [s, h, t, k].join();
  const hit = tables.get(id);
  if (hit) return hit;
  const gains = [1 + 0.14 * t + 0.05 * k, 1 - 0.1 * k, 1 - 0.14 * t + 0.05 * k];
  const made = gains.map((gain) => {
    const out = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) {
      const v = i / 255;
      const toned = v + s * 1.6 * v * (1 - v) ** 2 + h * 1.6 * v * v * (1 - v);
      out[i] = Math.round(Math.max(0, Math.min(1, toned * gain)) * 255);
    }
    return out;
  });
  if (tables.size > 64) tables.clear();
  tables.set(id, made);
  return made;
}

export function gradeFilter(g: Grade, w: number, h: number) {
  const parts: string[] = [];
  if (g.blur) parts.push("blur(" + (g.blur * Math.min(w, h) * 0.015).toFixed(2) + "px)");
  if (g.hue) parts.push("hue-rotate(" + Math.round(g.hue) + "deg)");
  return parts;
}

export function applyGrade(ctx: CanvasRenderingContext2D, w: number, h: number, g: Grade, seed: number) {
  if (needsPixels(g)) {
    const [R, G, B] = gradeTables(g);
    const img = ctx.getImageData(0, 0, w, h),
      d = img.data;
    const noise = (g.grain ?? 0) * 48;
    let x = (seed | 0) || 1;
    for (let i = 0; i < d.length; i += 4) {
      let r = R[d[i]],
        gr = G[d[i + 1]],
        b = B[d[i + 2]];
      if (noise) {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        const j = ((x >>> 0) / 4294967296 - 0.5) * noise;
        r += j;
        gr += j;
        b += j;
      }
      d[i] = r;
      d[i + 1] = gr;
      d[i + 2] = b;
    }
    ctx.putImageData(img, 0, 0);
  }
  if (g.vignette) {
    const v = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.25, w / 2, h / 2, Math.hypot(w, h) / 2);
    v.addColorStop(0, "rgba(0,0,0,0)");
    v.addColorStop(1, "rgba(0,0,0," + (g.vignette * 0.85).toFixed(3) + ")");
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }
}
