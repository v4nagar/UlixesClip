import type { Draft, MediaLayer } from "./sequence";

export const fonts: Record<string, string> = {
  "Sans serif": "Arial, sans-serif",
  Serif: "Georgia, serif",
  Monospace: "monospace",
  Impact: "Impact, sans-serif",
  Rounded: "'Trebuchet MS', sans-serif",
  Typewriter: "'Courier New', monospace",
  Wide: "Verdana, sans-serif",
  Elegant: "'Palatino Linotype', Palatino, serif",
  Script: "'Brush Script MT', cursive",
  Comic: "'Comic Sans MS', cursive",
};

export type TitleAnimation = "none" | "fade" | "pop" | "rise" | "type";
export const titleAnimations: Record<TitleAnimation, string> = {
  none: "None",
  fade: "Fade in",
  pop: "Pop",
  rise: "Rise",
  type: "Typewriter",
};

// How much of a title is revealed `since` seconds after it appears.
export function titleReveal(kind: TitleAnimation | undefined, since: number, text: string) {
  const p = Math.max(0, Math.min(1, since / 0.45));
  const ease = 1 - (1 - p) ** 3;
  const back = p >= 1 ? 1 : 1 + 2.7 * (p - 1) ** 3 + 1.7 * (p - 1) ** 2;
  switch (kind) {
    case "fade":
      return { alpha: ease, scale: 1, rise: 0, chars: text.length };
    case "pop":
      return { alpha: Math.min(1, p * 3), scale: 0.4 + 0.6 * back, rise: 0, chars: text.length };
    case "rise":
      return { alpha: ease, scale: 1, rise: 1 - ease, chars: text.length };
    case "type":
      return { alpha: 1, scale: 1, rise: 0, chars: Math.min(text.length, Math.floor(since * 18)) };
    default:
      return { alpha: 1, scale: 1, rise: 0, chars: text.length };
  }
}

export type Graphic = {
  kind: "text" | "shape";
  text: string;
  shape: "rect" | "round" | "circle" | "arrow" | "bar";
  font: string;
  color: string;
  background?: string;
  outline: number;
  outlineColor: string;
  shadow: boolean;
  align: "left" | "center" | "right";
};
export const newText = (text = "Your text"): Graphic => ({
  kind: "text",
  text,
  shape: "rect",
  font: fonts["Sans serif"],
  color: "#ffffff",
  outline: 0.1,
  outlineColor: "#111111",
  shadow: true,
  align: "center",
});
export const newShape = (shape: Graphic["shape"], color = "#ff4f8b"): Graphic => ({
  ...newText(""),
  kind: "shape",
  shape,
  color,
  outline: 0,
  shadow: false,
});
export const stickers = ["🔥", "😂", "😍", "👍", "🎉", "💯", "⭐", "❤️", "👀", "🚀", "✅", "⚡"];

const SIZE = 160;
// Draw a graphic at high resolution; the layer transform scales it on the canvas.
export function drawGraphic(g: Graphic) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  if (g.kind === "shape") {
    const [w, h] = g.shape === "arrow" ? [720, 300] : g.shape === "bar" ? [960, 140] : [600, g.shape === "circle" ? 600 : 400];
    canvas.width = w;
    canvas.height = h;
    ctx.fillStyle = g.color;
    ctx.beginPath();
    if (g.shape === "circle") ctx.arc(w / 2, h / 2, w / 2, 0, Math.PI * 2);
    else if (g.shape === "round" || g.shape === "bar") ctx.roundRect(0, 0, w, h, h * 0.24);
    else if (g.shape === "arrow") {
      ctx.moveTo(0, h * 0.34);
      ctx.lineTo(w * 0.62, h * 0.34);
      ctx.lineTo(w * 0.62, 0);
      ctx.lineTo(w, h / 2);
      ctx.lineTo(w * 0.62, h);
      ctx.lineTo(w * 0.62, h * 0.66);
      ctx.lineTo(0, h * 0.66);
      ctx.closePath();
    } else ctx.rect(0, 0, w, h);
    ctx.fill();
    return canvas;
  }
  const lines = (g.text || " ").split("\n");
  const font = "800 " + SIZE + "px " + g.font;
  ctx.font = font;
  const pad = SIZE * (g.background ? 0.45 : 0.25) + SIZE * g.outline;
  const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), SIZE * 0.5);
  const line = SIZE * 1.18;
  canvas.width = Math.ceil(widest + pad * 2);
  canvas.height = Math.ceil(line * lines.length + pad * 2);
  if (g.background) {
    ctx.fillStyle = g.background;
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, canvas.height, SIZE * 0.3);
    ctx.fill();
  }
  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.textAlign = g.align;
  ctx.lineJoin = "round";
  const x = g.align === "left" ? pad : g.align === "right" ? canvas.width - pad : canvas.width / 2;
  lines.forEach((text, i) => {
    const y = pad + line * (i + 0.5);
    if (g.shadow) {
      ctx.save();
      ctx.shadowColor = "#000a";
      ctx.shadowBlur = SIZE * 0.12;
      ctx.shadowOffsetY = SIZE * 0.05;
      ctx.fillStyle = g.color;
      ctx.fillText(text, x, y);
      ctx.restore();
    }
    if (g.outline) {
      ctx.lineWidth = SIZE * g.outline * 2;
      ctx.strokeStyle = g.outlineColor;
      ctx.strokeText(text, x, y);
    }
    ctx.fillStyle = g.color;
    ctx.fillText(text, x, y);
  });
  return canvas;
}

export function graphicName(g: Graphic) {
  if (g.kind === "shape") return "Shape · " + g.shape;
  const first = g.text.split("\n")[0].trim();
  return "Text · " + (first.length > 24 ? first.slice(0, 24) + "…" : first || "empty");
}

async function render(g: Graphic) {
  const canvas = drawGraphic(g);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
  if (!blob) throw Error("Could not draw the graphic.");
  const thumb = document.createElement("canvas");
  const ratio = Math.min(160 / canvas.width, 90 / canvas.height);
  thumb.width = 160;
  thumb.height = 90;
  thumb
    .getContext("2d")!
    .drawImage(
      canvas,
      (160 - canvas.width * ratio) / 2,
      (90 - canvas.height * ratio) / 2,
      canvas.width * ratio,
      canvas.height * ratio,
    );
  return {
    file: new File([blob], graphicName(g) + ".png", { type: "image/png" }),
    thumb: thumb.toDataURL("image/png"),
    sourceWidth: canvas.width,
    sourceHeight: canvas.height,
  };
}

export async function graphicLayer(g: Graphic, at: number, seconds = 4): Promise<MediaLayer> {
  const art = await render(g);
  const sticker = g.kind === "text" && [...g.text.trim()].length <= 2;
  return {
    ...art,
    graphic: g,
    id: crypto.randomUUID(),
    image: true,
    length: 86400,
    at,
    start: 0,
    end: seconds,
    speed: 1,
    x: 0.5,
    y: g.kind === "shape" && g.shape === "bar" ? 0.85 : 0.5,
    scale: sticker ? 0.22 : g.kind === "text" ? 0.7 : 0.4,
    opacity: 1,
    volume: 0,
    muted: true,
  };
}

// Redraw a graphic layer, keeping its timing, position and animation.
export async function restyle(l: MediaLayer, g: Graphic): Promise<MediaLayer> {
  return { ...l, ...(await render(g)), graphic: g };
}

export type ProgressBar = { color: string; height: number; top: boolean };
export function drawProgress(ctx: CanvasRenderingContext2D, w: number, h: number, d: Draft, t: number, len: number) {
  const bar = d.progress;
  if (!bar || !len) return;
  const height = Math.max(2, Math.round(h * bar.height));
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.filter = "none";
  ctx.fillStyle = "#0006";
  ctx.fillRect(0, bar.top ? 0 : h - height, w, height);
  ctx.fillStyle = bar.color;
  ctx.fillRect(0, bar.top ? 0 : h - height, w * Math.max(0, Math.min(1, t / len)), height);
  ctx.restore();
}
