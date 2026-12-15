import { duration, layerRect, type MediaLayer } from "./sequence";
import { transformAt } from "./keyframes";

export const presets = {
  fade: "Fade",
  zoom: "Zoom",
  pop: "Pop",
  spin: "Spin",
  left: "Slide left",
  right: "Slide right",
  top: "Slide top",
  bottom: "Slide bottom",
};
export type Side = "enter" | "exit";
export type Preset = keyof typeof presets;
export type Motion = { kind: Preset; seconds: number };
export const FPS = 30;

// Keep requested times on trim so extending a layer restores its previous timing.
export function timing(l: MediaLayer) {
  const frames = Math.max(1, Math.floor(duration(l) * FPS + 1e-7));
  const a = l.enter ? Math.max(1, Math.round(l.enter.seconds * FPS)) : 0;
  const b = l.exit ? Math.max(1, Math.round(l.exit.seconds * FPS)) : 0;
  if (a + b <= frames) return { enter: a, exit: b, frames };
  const enter =
    a && b && frames > 1 ? Math.max(1, Math.min(frames - 1, Math.round((frames * a) / (a + b)))) : a ? frames : 0;
  return { enter, exit: frames - enter, frames };
}

export function setMotion(l: MediaLayer, side: Side, kind: Preset | undefined, frames: number): MediaLayer {
  if (!kind) return { ...l, [side]: undefined };
  const sizes = timing(l);
  const opposite = side === "enter" ? "exit" : "enter";
  const other = l[opposite];
  const reserved = other ? Math.min(sizes.frames - 1, sizes[opposite]) : 0;
  if (other && sizes.frames < 2) return l;
  const count = Math.max(1, Math.min(sizes.frames - reserved, Math.round(frames)));
  return { ...l, [opposite]: other && { ...other, seconds: reserved / FPS }, [side]: { kind, seconds: count / FPS } };
}

export function motionRange(l: MediaLayer, side: Side) {
  const size = timing(l)[side] / FPS;
  const start = l.at + (side === "enter" ? 0 : duration(l) - size);
  return { start, end: start + size, mid: start + size / 2, size };
}

export function animatedPose(l: MediaLayer, time: number, w: number, h: number) {
  const pose = transformAt(l, time);
  if (!l.enter && !l.exit) return pose;
  const lengths = timing(l);
  const local = time - l.at,
    remaining = duration(l) - local;
  const entering = lengths.enter > 0 && local * FPS < lengths.enter;
  const motion = entering ? l.enter : l.exit;
  if (!motion || (!entering && (!lengths.exit || remaining * FPS >= lengths.exit))) return pose;
  // u goes from hidden (0) to the keyframed pose (1), in reverse for exits.
  const u = Math.max(
    0,
    Math.min(1, ((entering ? local : remaining) * FPS) / (entering ? lengths.enter : lengths.exit)),
  );
  const p = u * u * (3 - 2 * u);
  switch (motion.kind) {
    case "fade":
      return { ...pose, opacity: pose.opacity * p };
    case "zoom":
      return { ...pose, scale: pose.scale * (0.32 + 0.68 * p), opacity: pose.opacity * p };
    case "spin":
      return {
        ...pose,
        rotation: pose.rotation + (entering ? -1 : 1) * 180 * (1 - p),
        scale: pose.scale * (0.5 + 0.5 * p),
        opacity: pose.opacity * p,
      };
    case "pop": {
      const x = u - 1;
      return {
        ...pose,
        scale: pose.scale * Math.max(0, 1 + 2.70158 * x * x * x + 1.70158 * x * x),
        opacity: pose.opacity * Math.min(1, u * 4),
      };
    }
    default: {
      // Use the rotated bounds so even a tilted or oversized image clears the edge.
      const box = layerRect({ ...l, ...pose }, w, h);
      const theta = (pose.rotation * Math.PI) / 180;
      const cos = Math.abs(Math.cos(theta)),
        sin = Math.abs(Math.sin(theta));
      const horizontal = motion.kind === "left" || motion.kind === "right";
      const half = horizontal
        ? (box.width * cos + box.height * sin) / (2 * w)
        : (box.height * cos + box.width * sin) / (2 * h);
      const from = motion.kind === "left" || motion.kind === "top" ? -half : 1 + half;
      const axis = horizontal ? "x" : "y";
      return { ...pose, [axis]: from + (pose[axis] - from) * p };
    }
  }
}
