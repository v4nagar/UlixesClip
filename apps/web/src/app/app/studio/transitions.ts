import { paint, type Span, type TransitionKind } from "./sequence";

export type ClipFrame = { span: Span; source: Parameters<typeof paint>[1]; overlay?: ImageBitmap };
export const effects: Record<TransitionKind, string> = { fade: "Fade", zoom: "Zoom", slide: "Slide", blur: "Blur" };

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
      if (kind === "slide") {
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
  };
}
