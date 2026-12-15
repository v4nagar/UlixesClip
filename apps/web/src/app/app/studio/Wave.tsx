import { useEffect, useRef } from "react";
import { analyse } from "./audio";
import type { Shot } from "./sequence";

// Audio peaks of the trimmed part of a clip, drawn along the bottom of its timeline block.
export function Wave({ c }: { c: Shot }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (c.image) return;
    let live = true;
    let a: Awaited<ReturnType<typeof analyse>> = null;
    const el = canvas.current;
    function draw() {
      if (!live || !a || !el) return;
      const w = (el.width = Math.max(1, el.clientWidth * devicePixelRatio)),
        h = (el.height = Math.max(1, el.clientHeight * devicePixelRatio));
      const g = el.getContext("2d")!;
      g.clearRect(0, 0, w, h);
      g.fillStyle = c.muted ? "#ffffff44" : "#7dd3fcbb";
      const level = c.muted ? 1 : Math.min(2, c.volume);
      for (let x = 0; x < w; x++) {
        const from = Math.floor((c.start + ((c.end - c.start) * x) / w) * a.rate),
          to = Math.max(from + 1, Math.floor((c.start + ((c.end - c.start) * (x + 1)) / w) * a.rate));
        let p = 0;
        for (let n = from; n < to && n < a.peaks.length; n++) p = Math.max(p, a.peaks[n]);
        const bar = Math.min(h, Math.max(1, p * level * h));
        g.fillRect(x, h - bar, 1, bar);
      }
    }
    analyse(c.file).then((result) => {
      a = result;
      draw();
    });
    const watch = new ResizeObserver(draw);
    if (el) watch.observe(el);
    return () => {
      live = false;
      watch.disconnect();
    };
  }, [c.file, c.image, c.start, c.end, c.volume, c.muted]);
  if (c.image) return null;
  return <canvas className="wave" ref={canvas} aria-hidden="true" />;
}
