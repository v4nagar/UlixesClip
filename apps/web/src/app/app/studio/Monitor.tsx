import { useEffect, useMemo, useRef } from "react";
import { sourceTime, rateAt, layout, projectLength, ratios, spanGain, type Draft, type Shot } from "./sequence";
import { compositor, type ClipFrame } from "./transitions";
import { gate, warmAudio, EQ_SLOTS, musicGain, setEq, type EqPreset } from "./audio";
import { adjustPicture } from "./compositing";
import { drawProgress } from "./graphics";

let speakers: AudioContext | undefined;
// Route a clip through EQ and a gain stage, so previews hear EQ and volume above 100%.
export function route(el: HTMLVideoElement) {
  try {
    speakers ??= new AudioContext();
    const source = speakers.createMediaElementSource(el);
    const filters = Array.from({ length: EQ_SLOTS }, () => speakers!.createBiquadFilter());
    const gain = speakers.createGain();
    setEq(filters, "flat");
    ([source, ...filters, gain] as AudioNode[]).reduce((a, b) => (a.connect(b), b));
    gain.connect(speakers.destination);
    let eq: EqPreset | undefined = "flat";
    return {
      set(level: number, preset: EqPreset | undefined, run: boolean) {
        gain.gain.value = level;
        if ((preset ?? "flat") !== eq) setEq(filters, (eq = preset ?? "flat"));
        if (run && speakers!.state === "suspended") void speakers!.resume();
      },
      close() {
        source.disconnect();
        gain.disconnect();
        for (const f of filters) f.disconnect();
      },
    };
  } catch {
    return null;
  }
}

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
  const sound = el instanceof HTMLVideoElement ? route(el) : null;
  const media = {
    el,
    sound,
    reverseFrame: undefined as HTMLCanvasElement | undefined,
    overlay: undefined as ImageBitmap | undefined,
    overlayFile: shot.overlay?.file,
    file: shot.file,
    close() {
      disposed = true;
      sound?.close();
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
    void warmAudio(draft);
    const composite = compositor(canvas.current!);
    const len = projectLength(draft);
    let position = latest.current.time,
      previous = performance.now(),
      raf = 0,
      blocked = true;
    const song = audio.current;
    function sync(el: HTMLMediaElement, at: number, gain: number, speed: number, run: boolean) {
      el.volume = Math.min(1, gain);
      el.playbackRate = speed;
      if (!el.seeking && Math.abs(el.currentTime - at) > (run ? 0.08 : 0.001)) el.currentTime = at;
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
            if (active && playing && c.reverse && m.reverseFrame)
              frames.push({ span, source: m.reverseFrame, overlay: m.overlay });
            else if (active) waiting = true;
            continue;
          }
          // Seeking immediately lowers readyState. Hold the decoded frame while fetching the next one.
          if (c.reverse && playing && active && !el.seeking) {
            const still = (m.reverseFrame ??= document.createElement("canvas"));
            if (still.width !== el.videoWidth || still.height !== el.videoHeight) {
              still.width = el.videoWidth;
              still.height = el.videoHeight;
            }
            still.getContext("2d")!.drawImage(el, 0, 0);
          }
          const gain = active ? spanGain(span, local) * gate(c, local) : 0;
          if (m.sound) m.sound.set(gain, c.eq, playing && active);
          sync(
            el,
            Math.min(c.end - 0.0001, sourceTime(c, local)),
            m.sound ? 1 : gain,
            rateAt(c, local),
            playing && active && !c.reverse,
          );
          if (el.seeking && active && !playing) waiting = true;
        } else if (!el.complete || !el.naturalWidth) {
          if (active) waiting = true;
          continue;
        }
        if (active)
          frames.push({
            span,
            source: c.reverse && playing && m.reverseFrame ? m.reverseFrame : el,
            overlay: m.overlay,
          });
      }
      for (const [id, m] of cache.current)
        if (!keep.has(id)) {
          m.close();
          cache.current.delete(id);
        }
      if (song && !(song.duration <= t)) sync(song, t, musicGain(draft, t), 1, playing && !waiting);
      else song?.pause();
      if (waiting && playing)
        for (const { el } of cache.current.values()) if (el instanceof HTMLVideoElement) el.pause();
      if (!waiting) {
        composite(frames, t);
        const c = canvas.current!;
        adjustPicture(c, draft, t);
        drawProgress(c.getContext("2d")!, c.width, c.height, draft, t, len);
      }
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
