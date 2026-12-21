import type { Draft } from "./sequence";
import { analyse, type Analysis } from "./audio";
export type Cue = { start: number; end: number; text: string };
export function parseCaptions(raw: string) {
  const seconds = (s: string) =>
    s
      .trim()
      .replace(",", ".")
      .split(":")
      .reduce((v, n) => v * 60 + Number(n), 0);
  const cues: Cue[] = [];
  for (const block of raw.replace(/\r/g, "").split(/\n\s*\n/)) {
    const lines = block.split("\n"),
      index = lines.findIndex((s) => s.includes("-->"));
    if (index < 0) continue;
    const [a, b] = lines[index].split("-->");
    const start = seconds(a),
      end = seconds(b.trim().split(/\s/)[0]);
    const text = lines
      .slice(index + 1)
      .join(" ")
      .replace(/<[^>]*>/g, "")
      .trim();
    if (text && start >= 0 && end > start && Number.isFinite(end)) cues.push({ start, end, text });
  }
  if (!cues.length) throw Error("Choose SRT or WebVTT with timed captions.");
  return cues.sort((a, b) => a.start - b.start);
}
export function beats({ peaks, rate, peak }: Analysis, length: number) {
  const result: number[] = [];
  let average = 0;
  for (let i = 0; i < peaks.length && i / rate < length; i++) {
    const value = peaks[i];
    if (
      value > peak * 0.18 &&
      value > average * 1.28 &&
      value >= (peaks[i + 1] ?? 0) &&
      i / rate - (result.at(-1) ?? -1) > 0.22
    )
      result.push(i / rate);
    average = average * 0.78 + value * 0.22;
  }
  return result;
}
export async function soundtrack(d: Draft) {
  if (!d.music || !d.visualizer) return;
  const a = await analyse(d.music);
  if (!a) throw Error("Cannot analyze the music track.");
  return a;
}
export function decorate(g: CanvasRenderingContext2D, d: Draft, t: number, song?: Analysis) {
  const { width: w, height: h } = g.canvas,
    s = Math.min(w, h);
  g.save();
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.lineJoin = "round";
  if (d.visualizer && song && t < song.seconds) {
    g.fillStyle = g.strokeStyle = "#78f5d6";
    g.lineWidth = s * 0.004;
    g.beginPath();
    for (let i = 0; i < 48; i++) {
      const amp = (song.peaks[Math.floor(t * song.rate) + i - 24] ?? 0) / (song.peak || 1);
      const x = w * (0.1 + i / 60),
        y = h * 0.94;
      if (d.visualizer === "line") g.lineTo(x, y - amp * s * 0.08);
      else g.fillRect(x, y, w / 90, -s * (0.005 + amp * 0.07));
    }
    if (d.visualizer === "line") g.stroke();
  }
  const cue = d.captions?.find((c) => c.start <= t && t < c.end);
  if (cue) {
    const words = cue.text.split(/\s+/),
      p = ((t - cue.start) / (cue.end - cue.start)) * words.length;
    const index = Math.floor(p),
      base = Math.floor(index / 5) * 5,
      group = words.slice(base, base + 5);
    const font = s * 0.054;
    g.font = "800 " + font + "px Arial";
    const widths = group.map((v) => g.measureText(v).width + font * 0.34),
      width = widths.reduce((a, b) => a + b, 0);
    g.translate(w / 2, h * 0.79);
    const scale = Math.min(1, (w * 0.92) / width);
    g.scale(scale, scale);
    let x = -width / 2;
    group.forEach((word, i) => {
      const active = base + i === index;
      g.save();
      g.translate(x + widths[i] / 2, 0);
      if (active && d.captionStyle === "box") {
        g.fillStyle = "#6a38e8";
        g.fillRect(-widths[i] / 2, -font * 0.64, widths[i], font * 1.28);
      }
      if (active && d.captionStyle === "pulse") {
        const k = 1 + 0.12 * Math.sin((p - index) * Math.PI);
        g.scale(k, k);
      }
      g.strokeStyle = "#080912";
      g.lineWidth = font * 0.12;
      g.strokeText(word, 0, 0);
      g.fillStyle = active ? "#ffdf4e" : "white";
      g.fillText(word, 0, 0);
      g.restore();
      x += widths[i];
    });
  }
  g.restore();
  const mark = d.watermark;
  if (mark) {
    g.save();
    g.globalAlpha = mark.opacity;
    g.fillStyle = mark.color;
    g.font = "700 " + mark.size * s + "px Arial";
    g.textBaseline = "middle";
    const width = Math.min(w * 0.94, g.measureText(mark.text).width);
    g.fillText(mark.text, w * 0.03 + (w * 0.94 - width) * mark.x, h * (0.06 + 0.88 * mark.y), w * 0.94);
    g.restore();
  }
}
