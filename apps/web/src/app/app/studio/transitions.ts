import { paint, type Span, type TransitionKind } from "./sequence";

export type ClipFrame = { span: Span; source: Parameters<typeof paint>[1]; overlay?: ImageBitmap };
export const effects: Record<TransitionKind, string> = {
  glitch: "Glitch",
  whip: "Whip pan",
  leak: "Light leak",
  burn: "Film burn",
  fade: "Fade",
  zoom: "Zoom",
  slide: "Slide",
  blur: "Blur",
};

export function blendProgress(outgoing: Span, time: number) {
  if (!outgoing.outgoing) return 0;
  const x = Math.min(1, Math.max(0, (time - outgoing.until + outgoing.outgoing) / outgoing.outgoing));
  return x * x * (3 - 2 * x);
}

// Render each fully styled shot before blending. Independent tracks are drawn afterwards.
export function compositor(canvas: HTMLCanvasElement) {
  let buffer: HTMLCanvasElement | undefined;
  const g = canvas.getContext("2d")!;
  return (frames: ClipFrame[], time: number) => {
    const { width: w, height: h } = canvas;
    g.fillStyle = "black";
    g.fillRect(0, 0, w, h);
    if (!frames.length) return;
    const [a, b] = frames;
    function draw(target: HTMLCanvasElement, f: ClipFrame) {
      paint(target, f.source, f.span.shot, Math.max(0, time - f.span.at), f.overlay);
    }
    if (!b) {
      draw(canvas, a);
      return;
    }
    const kind = a.span.shot.transition!.kind;
    const p = blendProgress(a.span, time);
    buffer ??= document.createElement("canvas");
    if (buffer.width !== w || buffer.height !== h) {
      buffer.width = w;
      buffer.height = h;
    }
    const shift = Math.round(w * p);
    const blur = Math.sin(Math.PI * p) * Math.min(w, h) * 0.024;
    for (const f of frames) {
      draw(buffer, f);
      g.save();
      if (kind === "glitch") {
        const intensity = Math.sin(Math.PI * p);
        if (f === b) g.globalAlpha = p;
        const band = Math.max(1, Math.round(h / 36));
        for (let y = 0; y < h; y += band) {
          const x = Math.round(Math.sin(y * 17 + Math.floor(time * 30) * 11) * intensity * w * 0.08);
          g.filter = "hue-rotate(" + Math.round(x * 2) + "deg)";
          g.drawImage(buffer, 0, y, w, band, x, y, w, band);
          g.drawImage(buffer, 0, y, w, band, x + (x > 0 ? -w : w), y, w, band);
        }
      } else if (kind === "whip") {
        g.filter = "blur(" + blur + "px)";
        const slide = Math.round(w * p);
        for (const d of [-2, -1, 0, 1, 2]) g.drawImage(buffer, (f === a ? 0 : w) - slide + 2 * w * d, 0);
      } else if (kind === "slide") {
        g.drawImage(buffer, (f === a ? 0 : w) - shift, 0);
      } else {
        if (f === b) g.globalAlpha = p;
        let scale = 1;
        if (kind === "zoom") scale = 1 + (f === a ? p : 1 - p) * 0.55;
        if (kind === "blur" && blur > 0.01) {
          g.filter = "blur(" + blur + "px)";
          scale += (blur * 6) / Math.min(w, h);
        }
        g.drawImage(buffer, ((1 - scale) * w) / 2, ((1 - scale) * h) / 2, w * scale, h * scale);
      }
      g.restore();
    }
    if (kind === "leak" || kind === "burn") {
      g.save();
      g.globalCompositeOperation = "screen";
      g.globalAlpha = Math.sin(Math.PI * p);
      const x = w * (kind === "burn" ? 1 - p : p),
        y = h * 0.45;
      const glow = g.createRadialGradient(x, y, 0, x, y, Math.hypot(w, h) * (kind === "burn" ? 1 : 0.59));
      glow.addColorStop(0, "#fffbe9");
      glow.addColorStop(0.42, kind === "burn" ? "#ff5100" : "#ff9583");
      glow.addColorStop(1, kind === "burn" ? "#651400" : "#0000");
      g.fillStyle = glow;
      g.fillRect(0, 0, w, h);
      g.restore();
    }
  };
}
