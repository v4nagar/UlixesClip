import { useEffect, useMemo, useRef } from "react";
import { layout, projectLength, ratios, spanGain, type Draft, type Shot } from "./sequence";
import { compositor, type ClipFrame } from "./transitions";

type Props = {
  draft: Draft;
  time: number;
  playing: boolean;
  tick: (time: number) => boolean;
  playbackId: number;
  fail: (s: string) => void;
};

function prepare(shot: Shot, refresh: () => void, fail: (s: string) => void) {
  const url = URL.createObjectURL(shot.file);
  const el = shot.image ? new Image() : document.createElement("video");
  let disposed = false;
  const media = {
    el,
    overlay: undefined as ImageBitmap | undefined,
    overlayFile: shot.overlay?.file,
    file: shot.file,
    close() {
      disposed = true;
      media.overlay?.close();
      el.onerror = null;
      el.onload = null;
      if (el instanceof HTMLVideoElement) {
        el.onloadeddata = null;
        el.onseeked = null;
        el.pause();
        el.removeAttribute("src");
        el.load();
      }
      URL.revokeObjectURL(url);
    },
  };
  if (shot.overlay)
    createImageBitmap(shot.overlay.file)
      .then((image) => {
        if (disposed) {
          image.close();
          return;
        }
        media.overlay = image;
        refresh();
      })
      .catch(() => {
        if (!disposed) fail("Cannot read overlay.");
      });
  if (el instanceof HTMLVideoElement) {
    el.playsInline = true;
    el.preload = "auto";
    el.preservesPitch = false;
    el.onloadeddata = refresh;
    el.onseeked = refresh;
  } else el.onload = refresh;
  el.onerror = () => fail("Unable to preview " + shot.file.name);
  el.src = url;
  return media;
}

export function Monitor({ draft, time, playing, tick, fail, playbackId }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cache = useRef(new Map<string, ReturnType<typeof prepare>>());
  const refresh = useRef(() => {});
  const audio = useRef<HTMLAudioElement | null>(null);
  const latest = useRef({ time, tick, fail });
  latest.current = { time, tick, fail };
  const spans = useMemo(() => layout(draft.clips), [draft.clips]);
  const [w, h] = ratios[draft.ratio];
  useEffect(
    () => () => {
      for (const m of cache.current.values()) m.close();
      cache.current.clear();
    },
    [],
  );
  useEffect(() => {
    if (!draft.music) return;
    const url = URL.createObjectURL(draft.music);
    const song = new Audio(url);
    audio.current = song;
    song.onerror = () => latest.current.fail("Cannot play the music file.");
    return () => {
      song.pause();
      song.onerror = null;
      song.removeAttribute("src");
      song.load();
      audio.current = null;
      URL.revokeObjectURL(url);
    };
  }, [draft.music]);
  const pausedAt = playing ? null : time;
  useEffect(() => {
    const composite = compositor(canvas.current!);
    const len = projectLength(draft);
    let position = latest.current.time,
      previous = performance.now(),
      raf = 0,
      blocked = true;
    const song = audio.current;
    function sync(el: HTMLMediaElement, at: number, gain: number, speed: number, run: boolean) {
      el.volume = gain;
      el.playbackRate = speed;
      if (!el.seeking && Math.abs(el.currentTime - at) > (run ? 0.12 : 0.001)) el.currentTime = at;
      if (run && el.paused && !el.ended)
        el.play().catch((e) => {
          if (e.name !== "AbortError" && el.src) latest.current.fail("Playback failed. Check the selected media.");
        });
      if (!run && !el.paused) el.pause();
    }
    function draw() {
      const t = Math.max(0, Math.min(position, len - 0.00001));
      const frames: ClipFrame[] = [];
      const keep = new Set<string>();
      let waiting = false;
      // Preload the incoming clip before the overlap. Keep one clock for both videos.
      for (const span of spans) {
        if (span.until <= t || span.at > t + (playing ? 0.75 : 0)) continue;
        const c = span.shot;
        keep.add(c.id);
        let m = cache.current.get(c.id);
        if (!m || m.file !== c.file || m.overlayFile !== c.overlay?.file) {
          m?.close();
          m = prepare(
            c,
            () => refresh.current(),
            (s) => latest.current.fail(s),
          );
          cache.current.set(c.id, m);
        }
        const el = m.el;
        const active = span.at <= t;
        const local = Math.max(0, t - span.at);
        if (el instanceof HTMLVideoElement) {
          if (el.readyState < 2) {
            if (active) waiting = true;
            continue;
          }
          sync(
            el,
            Math.min(c.end - 0.0001, c.start + local * c.speed),
            active ? spanGain(span, local) : 0,
            c.speed,
            playing && active,
          );
          if (el.seeking && active && !playing) waiting = true;
        } else if (!el.complete || !el.naturalWidth) {
          if (active) waiting = true;
          continue;
        }
        if (active) frames.push({ span, source: el, overlay: m.overlay });
      }
      for (const [id, m] of cache.current)
        if (!keep.has(id)) {
          m.close();
          cache.current.delete(id);
        }
      if (song && !(song.duration <= t)) sync(song, t, draft.level, 1, playing && !waiting);
      else song?.pause();
      if (waiting && playing)
        for (const { el } of cache.current.values()) if (el instanceof HTMLVideoElement) el.pause();
      if (!waiting) composite(frames, t);
      blocked = waiting;
    }
    function step(now: number) {
      if (!blocked) position = Math.min(len, position + Math.max(0, now - previous) / 1000);
      previous = now;
      draw();
      if (latest.current.tick(position) && position < len) raf = requestAnimationFrame(step);
    }
    refresh.current = () => {
      if (!playing) draw();
    };
    draw();
    if (playing) raf = requestAnimationFrame(step);
    return () => {
      refresh.current = () => {};
      cancelAnimationFrame(raf);
      song?.pause();
      for (const { el } of cache.current.values()) if (el instanceof HTMLVideoElement) el.pause();
    };
  }, [draft, spans, playing, pausedAt, playbackId]);
  return <canvas ref={canvas} width={(w * 2) / 3} height={(h * 2) / 3} aria-label="Sequence preview" />;
}
