import { gifFrame, loadGif } from "./gif";
import { applyCube, offsetAt } from "./picture";
import { applyGrade, gradeFilter, type Grade } from "./grade";
import { titleReveal, type Graphic, type ProgressBar, type TitleAnimation } from "./graphics";
import type { EqPreset } from "./audio";
export const ratios = { "9:16": [1080, 1920], "16:9": [1920, 1080], "1:1": [1080, 1080], "4:5": [1080, 1350] };
export const profiles = { 720: 8, 1080: 20, 1440: 32, 2160: 60 };
export type Resolution = keyof typeof profiles;
export function exportSettings(ratio: keyof typeof ratios, resolution: Resolution) {
  const [w, h] = ratios[ratio];
  return {
    width: (w * resolution) / 1080,
    height: (h * resolution) / 1080,
    bitrate: profiles[resolution] * 1_000_000,
  };
}
export type TransitionKind = "glitch" | "whip" | "leak" | "burn" | "fade" | "slide" | "zoom" | "blur";
export type Transition = { to: string; kind: TransitionKind; seconds: number };
export type Shot = Grade & {
  lut?: import("./picture").Cube;
  stabilization?: import("./picture").Correction[];
  backdrop?: boolean;
  customFont?: File;
  endSpeed?: number;
  reverse?: boolean;
  noiseGate?: number;
  transition?: Transition;
  eq?: EqPreset;
  outline?: number;
  outlineColor?: string;
  shadow?: boolean;
  titleAnim?: TitleAnimation;
  rotation?: number;
  mirror?: boolean;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  background?: string;
  motion?: { x: number; y: number; zoom: number };
  titleFrom?: number;
  titleUntil?: number;
  titleBox?: boolean;
  font?: string;
  fadeIn?: number;
  fadeOut?: number;
  muted?: boolean;
  overlay?: { file: File; x: number; y: number; width: number; opacity: number };
  sourceWidth?: number;
  sourceHeight?: number;
  id: string;
  file: File;
  thumb: string;
  image: boolean;
  length: number;
  start: number;
  end: number;
  speed: number;
  volume: number;
  fit: "contain" | "cover";
  x: number;
  y: number;
  zoom: number;
  look: string;
  title: string;
  position: number;
  color: string;
  size: number;
  fade: number;
};
export type MediaLayer = {
  locked?: boolean;
  hidden?: boolean;
  audioOnly?: boolean;
  eq?: EqPreset;
  noiseGate?: number;
  duckMusic?: boolean;
  adjustment?: string;
  mask?: "ellipse" | "diamond" | "inset";
  chroma?: { color: string; tolerance: number; softness: number };
  graphic?: Graphic;
  enter?: import("./layerMotion").Motion;
  exit?: import("./layerMotion").Motion;
  rotation?: number;
  keys?: import("./keyframes").Keyframe[];
  id: string;
  file: File;
  thumb: string;
  image: boolean;
  length: number;
  sourceWidth: number;
  sourceHeight: number;
  at: number;
  start: number;
  end: number;
  speed: number;
  x: number;
  y: number;
  scale: number;
  opacity: number;
  volume: number;
  muted: boolean;
};
export type Draft = {
  folder?: string;
  favorite?: boolean;
  captions?: import("./decorations").Cue[];
  captionStyle?: "pulse" | "karaoke" | "box";
  watermark?: { text: string; color: string; opacity: number; x: number; y: number; size: number };
  visualizer?: "bars" | "line";
  name: string;
  ratio: keyof typeof ratios;
  clips: Shot[];
  layers?: MediaLayer[];
  music?: File;
  level: number;
  duck?: number;
  markers?: number[];
  progress?: ProgressBar;
};
export const empty: Draft = { name: "Untitled edit", ratio: "9:16", clips: [], level: 0.25 };
export const looks: Record<string, string> = {
  "Silver screen": "grayscale(1) contrast(1.25) brightness(1.06)",
  "Desert dusk": "sepia(.42) contrast(1.16) saturate(1.35)",
  "Cold steel": "sepia(.32) hue-rotate(155deg) saturate(.88) contrast(1.2)",
  Original: "none",
  Mono: "grayscale(1)",
  Warm: "sepia(.38) saturate(1.2)",
  Vivid: "saturate(1.5) contrast(1.12)",
  Faded: "contrast(.8) brightness(1.1)",
  Noir: "grayscale(1) contrast(1.45) brightness(.95)",
  Vintage: "sepia(.5) contrast(.9) brightness(1.05) saturate(.85)",
  Drama: "contrast(1.35) saturate(.8) brightness(.95)",
  Pop: "saturate(1.8) contrast(1.06)",
  Soft: "contrast(.9) brightness(1.06) saturate(.9)",
  Matte: "contrast(.82) brightness(1.08) saturate(.85)",
  Golden: "sepia(.25) saturate(1.35) brightness(1.04)",
};
type Timing = Pick<Shot, "end" | "start" | "speed" | "endSpeed" | "reverse">;
export const duration = (c: Timing) => (2 * (c.end - c.start)) / (c.speed + (c.endSpeed ?? c.speed));
export function rateAt(c: Timing, t: number) {
  return c.speed + ((c.endSpeed ?? c.speed) - c.speed) * Math.max(0, Math.min(1, t / duration(c)));
}
// Integrate the linear rate curve in timeline seconds.
export function sourceTime(c: Timing, t: number) {
  const distance = (Math.min(duration(c), Math.max(0, t)) * (c.speed + rateAt(c, t))) / 2;
  return c.reverse ? c.end - distance : c.start + distance;
}
export function timelineTime(c: Timing, source: number) {
  const distance = Math.max(0, Math.min(c.end - c.start, c.reverse ? c.end - source : source - c.start));
  const acceleration = ((c.endSpeed ?? c.speed) - c.speed) / duration(c);
  return (2 * distance) / (c.speed + Math.sqrt(Math.max(0, c.speed ** 2 + 2 * acceleration * distance)));
}
export const projectLength = (d: Draft) =>
  (d.layers ?? []).reduce((end, l) => Math.max(end, l.at + duration(l)), total(d.clips));
export const activeAt = (l: MediaLayer, t: number) => t >= l.at && t < l.at + duration(l);
export function makeLayer(c: Shot, at: number): MediaLayer {
  return {
    id: crypto.randomUUID(),
    file: c.file,
    thumb: c.thumb,
    image: c.image,
    length: c.image ? 86400 : c.length,
    sourceWidth: c.sourceWidth ?? 16,
    sourceHeight: c.sourceHeight ?? 9,
    at,
    start: c.start,
    end: c.end,
    speed: c.speed,
    x: 0.5,
    y: 0.5,
    scale: 0.48,
    opacity: 1,
    volume: c.volume,
    muted: !!c.muted,
  };
}
export function layerRect(l: MediaLayer, w: number, h: number) {
  const ratio = Math.min(w / l.sourceWidth, h / l.sourceHeight) * l.scale;
  const width = l.sourceWidth * ratio,
    height = l.sourceHeight * ratio;
  return { left: l.x * w - width / 2, top: l.y * h - height / 2, width, height };
}
export function adjustLayer(l: MediaLayer, mode: "move" | "left" | "right", delta: number) {
  if (mode === "move") return { ...l, at: Math.max(0, l.at + delta) };
  const min = Math.min(0.1, l.end - l.start);
  if (mode === "right") return { ...l, end: Math.min(l.length, Math.max(l.start + min, l.end + delta * l.speed)) };
  const shift = Math.max(-l.at, -l.start / l.speed, Math.min(delta, (l.end - l.start - min) / l.speed));
  return { ...l, at: l.at + shift, start: l.start + shift * l.speed };
}
export function clipGain(c: Shot, t: number) {
  if (c.muted || c.reverse) return 0;
  return (
    c.volume * Math.max(0, Math.min(1, c.fadeIn ? t / c.fadeIn : 1, c.fadeOut ? (duration(c) - t) / c.fadeOut : 1))
  );
}
export function framing(c: Shot, t: number) {
  const f = Math.max(0, Math.min(1, t / duration(c)));
  const value = (k: "x" | "y" | "zoom") => c[k] + ((c.motion?.[k] ?? c[k]) - c[k]) * f;
  return { x: value("x"), y: value("y"), zoom: value("zoom") };
}
export function titleVisible(c: Shot, t: number) {
  const source = sourceTime(c, t);
  return !!c.title && source >= (c.titleFrom ?? 0) && source < (c.titleUntil ?? Infinity);
}
export function pictureScale(c: Shot, w: number, h: number, sw: number, sh: number) {
  const sideways = (c.rotation ?? 0) % 180 !== 0;
  return (c.fit === "cover" ? Math.max : Math.min)(w / (sideways ? sh : sw), h / (sideways ? sw : sh));
}
// Reserve at most half of each neighbor so adjacent transitions never need a third source.
export function transitionLimit(a: Shot, b: Shot) {
  return Math.floor(Math.min(5, duration(a) / 2, duration(b) / 2) * 30 + 1e-7) / 30;
}
export function layout(clips: Shot[]) {
  let at = 0,
    incoming = 0;
  return clips.map((shot, i) => {
    const next = clips[i + 1],
      fx = shot.transition;
    const outgoing = next && fx?.to === next.id ? Math.min(fx.seconds, transitionLimit(shot, next)) : 0;
    const until = at + duration(shot);
    const span = { shot, at, until, incoming, outgoing, left: at + incoming / 2, right: until - outgoing / 2 };
    at = until - outgoing;
    incoming = outgoing;
    return span;
  });
}
export type Span = ReturnType<typeof layout>[number];
export function spanGain(span: Span, t: number) {
  const { shot, incoming, outgoing } = span;
  return (
    clipGain(shot, t) *
    Math.max(0, Math.min(1, incoming ? t / incoming : 1, outgoing ? (duration(shot) - t) / outgoing : 1))
  );
}
export const total = (clips: Shot[]) => layout(clips).at(-1)?.until ?? 0;
export function locate(clips: Shot[], time: number) {
  const spans = layout(clips);
  for (let i = 0; i < spans.length; i++) {
    const { at, right, shot } = spans[i];
    if (time < right || i === clips.length - 1)
      return { i, offset: at, local: Math.max(0, Math.min(time - at, duration(shot))) };
  }
  return { i: 0, offset: 0, local: 0 };
}
export function split(c: Shot, local: number) {
  const cut = sourceTime(c, local);
  const midSpeed = c.endSpeed ? rateAt(c, local) : undefined;
  if (cut - c.start < 0.1 || c.end - cut < 0.1) return null;
  const mid = c.motion ? framing(c, local) : undefined;
  return [
    {
      ...c,
      ...(c.reverse ? { start: cut } : { end: cut }),
      endSpeed: midSpeed,
      motion: mid,
      fadeOut: 0,
      transition: undefined,
    },
    {
      ...c,
      ...mid,
      ...(c.reverse ? { end: cut } : { start: cut }),
      speed: midSpeed ?? c.speed,
      id: crypto.randomUUID(),
      fadeIn: 0,
    },
  ];
}
export function clock(t: number) {
  const n = Math.round(t * 100);
  return (
    [Math.floor(n / 6000), Math.floor(n / 100) % 60].map((x) => String(x).padStart(2, "0")).join(":") +
    "." +
    String(n % 100).padStart(2, "0")
  );
}

export async function inspect(file: File): Promise<Shot> {
  await loadGif(file);
  const image = file.type.startsWith("image/");
  const media = image ? new Image() : document.createElement("video");
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      media.addEventListener(image ? "load" : "loadeddata", () => resolve(), { once: true });
      media.onerror = () => reject(new Error("Cannot open " + file.name + ". Try an H.264 MP4, JPEG or PNG."));
      if (media instanceof HTMLVideoElement) {
        media.muted = true;
        media.playsInline = true;
      }
      media.src = url;
    });
    const length = media instanceof HTMLVideoElement ? media.duration : 60;
    if (!Number.isFinite(length) || length < 0.1) throw Error("No usable duration in " + file.name);
    const thumb = document.createElement("canvas");
    thumb.width = 160;
    thumb.height = 90;
    const ratio =
      media instanceof HTMLVideoElement
        ? media.videoWidth / media.videoHeight
        : media.naturalWidth / media.naturalHeight;
    if (!ratio) throw Error("No video in " + file.name);
    if (media instanceof HTMLVideoElement) {
      await new Promise<void>((resolve, reject) => {
        media.onseeked = () => resolve();
        media.onerror = () => reject(new Error("Could not read a frame from " + file.name));
        media.currentTime = Math.min(1, length / 4);
      });
    }
    const w = Math.min(160, ratio * 90),
      h = w / ratio;
    thumb.getContext("2d")!.drawImage(media, (160 - w) / 2, (90 - h) / 2, w, h);
    return {
      file,
      sourceWidth: media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth,
      sourceHeight: media instanceof HTMLVideoElement ? media.videoHeight : media.naturalHeight,
      image,
      length,
      id: crypto.randomUUID(),
      thumb: thumb.toDataURL("image/jpeg", 0.7),
      start: 0,
      end: image ? 4 : length,
      speed: 1,
      volume: 1,
      fit: "contain",
      x: 0.5,
      y: 0.5,
      zoom: 1,
      look: "Original",
      title: "",
      color: "#ffffff",
      position: 0.75,
      size: 6,
      fade: 0,
    };
  } finally {
    if (media instanceof HTMLVideoElement) {
      media.removeAttribute("src");
      media.load();
    }
    URL.revokeObjectURL(url);
  }
}

export function paint(
  canvas: HTMLCanvasElement,
  src: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap,
  c: Shot,
  t: number,
  overlay?: ImageBitmap,
) {
  const ctx = canvas.getContext("2d")!,
    w = canvas.width,
    h = canvas.height;
  src = gifFrame(c.file, sourceTime(c, t)) ?? src;
  const sw = src instanceof HTMLVideoElement ? src.videoWidth : src.width,
    sh = src instanceof HTMLVideoElement ? src.videoHeight : src.height;
  if (!sw || !sh) return;
  const frame = framing(c, t);
  const correction = offsetAt(c.stabilization, sourceTime(c, t));
  const scale = (correction ? 1.12 : 1) * pictureScale(c, w, h, sw, sh) * frame.zoom;
  const sideways = (c.rotation ?? 0) % 180 !== 0;
  const dw = (sideways ? sh : sw) * scale,
    dh = (sideways ? sw : sh) * scale;
  ctx.save();
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, w, h);
  if (c.fade) ctx.globalAlpha = Math.max(0, Math.min(1, t / c.fade, (duration(c) - t) / c.fade));
  if (c.background) {
    ctx.fillStyle = c.background;
    ctx.fillRect(0, 0, w, h);
  }
  if (c.backdrop) {
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(((c.rotation ?? 0) * Math.PI) / 180);
    const fill = pictureScale({ ...c, fit: "cover" }, w, h, sw, sh) * 1.15;
    ctx.filter = "blur(" + Math.round(Math.min(w, h) * 0.035) + "px) brightness(.75)";
    ctx.drawImage(src, (-sw * fill) / 2, (-sh * fill) / 2, sw * fill, sh * fill);
    ctx.restore();
  }
  ctx.save();
  ctx.translate((w - dw) * frame.x + dw / 2, (h - dh) * frame.y + dh / 2);
  if (c.mirror) ctx.scale(-1, 1);
  ctx.rotate(((c.rotation ?? 0) * Math.PI) / 180);
  if (correction) ctx.translate(correction.x * sw * scale, correction.y * sh * scale);
  const filters = [looks[c.look] === "none" ? "" : looks[c.look]];
  if (c.brightness !== undefined) filters.push("brightness(" + c.brightness + ")");
  if (c.contrast !== undefined) filters.push("contrast(" + c.contrast + ")");
  if (c.saturation !== undefined) filters.push("saturate(" + c.saturation + ")");
  filters.push(...gradeFilter(c, w, h));
  ctx.filter = filters.join(" ").trim() || "none";
  ctx.drawImage(src, (-sw * scale) / 2, (-sh * scale) / 2, sw * scale, sh * scale);
  ctx.restore();
  if (c.lut) applyCube(ctx, w, h, c.lut);
  applyGrade(ctx, w, h, c, Math.round(t * 30) + 1);
  if (c.overlay && overlay) {
    const o = c.overlay;
    const ratio = Math.min((w * o.width) / overlay.width, h / overlay.height);
    const ow = overlay.width * ratio,
      oh = overlay.height * ratio;
    ctx.save();
    ctx.globalAlpha *= o.opacity;
    ctx.drawImage(overlay, (w - ow) * o.x, (h - oh) * o.y, ow, oh);
    ctx.restore();
  }
  if (!titleVisible(c, t)) {
    ctx.restore();
    return;
  }
  const font = Math.round((Math.min(w, h) * c.size) / 100);
  const shownFrom = timelineTime(c, c.reverse ? (c.titleUntil ?? c.end) : (c.titleFrom ?? c.start));
  const reveal = titleReveal(c.titleAnim, t - shownFrom, c.title);
  ctx.font = "800 " + font + "px " + (c.font ?? "Arial, sans-serif");
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = font * 2 * (c.outline ?? 0.06);
  ctx.strokeStyle = c.outlineColor ? c.outlineColor : "#111b";
  ctx.globalAlpha *= reveal.alpha;
  ctx.translate(w / 2, h * c.position + reveal.rise * font * 1.2);
  ctx.scale(reveal.scale, reveal.scale);
  if (c.shadow) {
    ctx.shadowColor = "#000b";
    ctx.shadowBlur = font * 0.18;
    ctx.shadowOffsetY = font * 0.06;
  }
  let left = reveal.chars;
  const lines = c.title.split("\n");
  lines.forEach((full, i) => {
    const line = full.slice(0, Math.max(0, left));
    left -= full.length + 1;
    const y = (i - (lines.length - 1) / 2) * font * 1.15;
    if (c.titleBox && full) {
      const width = Math.min(w * 0.98, ctx.measureText(full).width + font * 0.6);
      ctx.fillStyle = "#000c";
      ctx.fillRect(-width / 2, y - font * 0.57, width, font * 1.15);
    }
    ctx.fillStyle = c.color;
    if (!line) return;
    if (ctx.lineWidth) ctx.strokeText(line, 0, y, w * 0.92);
    ctx.fillText(line, 0, y, w * 0.92);
  });
  ctx.restore();
}

function openDrafts() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("ulixes-studio", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("drafts");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export type ProjectInfo = {
  key: string;
  name: string;
  folder: string;
  favorite: boolean;
  time: number;
  versions: number[];
};
export async function listProjects(scope: string) {
  const db = await openDrafts();
  try {
    const prefix = "catalog:" + scope;
    return await new Promise<ProjectInfo[]>((resolve, reject) => {
      const req = db
        .transaction("drafts")
        .objectStore("drafts")
        .getAll(IDBKeyRange.bound(prefix, prefix + "\uffff"));
      req.onsuccess = () =>
        resolve(
          req.result.filter((p) => p.key === scope || p.key.startsWith(scope + ":")).sort((a, b) => b.time - a.time),
        );
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}
export const versionKey = (key: string, time: number) => "version:" + key + ":" + time;
export async function draftStore(key: string, value?: Draft, checkpoint = false): Promise<Draft | undefined> {
  const db = await openDrafts();
  try {
    return await new Promise<Draft | undefined>((resolve, reject) => {
      const tx = db.transaction("drafts", value ? "readwrite" : "readonly");
      const store = tx.objectStore("drafts");
      const req = value ? store.get("catalog:" + key) : store.get(key);
      if (value)
        req.onsuccess = () => {
          const prev = req.result as ProjectInfo | undefined;
          const time = Date.now(),
            versions = prev?.versions ?? [];
          if (
            checkpoint ||
            ((value.clips.length || value.layers?.length) && (!versions.length || time - versions[0] >= 60000))
          ) {
            if (versions[0] !== time) versions.unshift(time);
            store.put(value, versionKey(key, time));
            while (versions.length > 10) store.delete(versionKey(key, versions.pop()!));
          }
          store.put(value, key);
          store.put(
            {
              key,
              name: value.name,
              folder: value.folder ?? "",
              favorite: !!value.favorite,
              time,
              versions,
            } satisfies ProjectInfo,
            "catalog:" + key,
          );
        };
      tx.oncomplete = () => resolve(value ? undefined : req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
