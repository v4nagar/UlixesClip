import { activeAt, looks, type Draft, type MediaLayer } from "./sequence";

export function adjustPicture(canvas: HTMLCanvasElement, d: Draft, t: number) {
  const filters = d.layers
    ?.filter((l) => !l.hidden && l.adjustment && activeAt(l, t))
    .map((l) => looks[l.adjustment!])
    .filter((f) => f && f !== "none");
  if (!filters?.length) return;
  const g = canvas.getContext("2d")!;
  g.save();
  g.filter = filters.join(" ");
  g.drawImage(canvas, 0, 0);
  g.restore();
}

export function keyPixels(data: Uint8ClampedArray, key: NonNullable<MediaLayer["chroma"]>) {
  const rgb = parseInt(key.color.slice(1), 16),
    r = rgb >> 16,
    g = (rgb >> 8) & 255,
    b = rgb & 255;
  for (let i = 0; i < data.length; i += 4) {
    const distance = Math.hypot(data[i] - r, data[i + 1] - g, data[i + 2] - b);
    data[i + 3] *= Math.min(1, Math.max(0, (distance - key.tolerance) / Math.max(1, key.softness)));
  }
}
export function matte(canvas: HTMLCanvasElement, src: CanvasImageSource, l: MediaLayer, limit = Infinity) {
  const factor = Math.min(1, limit / Math.max(l.sourceWidth, l.sourceHeight));
  const w = Math.max(1, Math.round(l.sourceWidth * factor)),
    h = Math.max(1, Math.round(l.sourceHeight * factor));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const g = canvas.getContext("2d", { willReadFrequently: true })!;
  g.clearRect(0, 0, w, h);
  g.save();
  if (l.mask) {
    g.beginPath();
    if (l.mask === "ellipse") g.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, 2 * Math.PI);
    if (l.mask === "diamond") {
      g.moveTo(w / 2, 0);
      g.lineTo(w, h / 2);
      g.lineTo(w / 2, h);
      g.lineTo(0, h / 2);
      g.closePath();
    }
    if (l.mask === "inset") g.rect(w * 0.1, h * 0.1, w * 0.8, h * 0.8);
    g.clip();
  }
  g.drawImage(src, 0, 0, w, h);
  g.restore();
  if (l.chroma) {
    const frame = g.getImageData(0, 0, w, h);
    keyPixels(frame.data, l.chroma);
    g.putImageData(frame, 0, 0);
  }
  return canvas;
}
