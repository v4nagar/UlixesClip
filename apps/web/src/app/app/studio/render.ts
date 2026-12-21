import { adjustPicture, matte } from "./compositing";
import { compositor, type ClipFrame } from "./transitions";
import { animatedPose } from "./layerMotion";
import { gate, warmAudio, eqChain, musicGain, type EqPreset } from "./audio";
import { gifFrame, loadGif } from "./gif";
import { decorate, soundtrack } from "./decorations";
import { drawProgress } from "./graphics";
import {
  ALL_FORMATS,
  AudioBufferSink,
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  CanvasSink,
  CanvasSource,
  Input,
  Mp4OutputFormat,
  Output,
  canEncodeVideo,
  canEncodeAudio,
  type InputAudioTrack,
} from "mediabunny";
import {
  sourceTime,
  timelineTime,
  layout,
  spanGain,
  duration,
  exportSettings,
  layerRect,
  projectLength,
  type MediaLayer,
  type Shot,
  type Draft,
  type Resolution,
} from "./sequence";

const input = (file: File) => new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
const hz = 48000,
  fps = 30;

async function mix(
  ctx: OfflineAudioContext,
  track: InputAudioTrack,
  start: number,
  length: number,
  speed: number,
  gain: number | ((time: number) => number),
  signal: AbortSignal,
  eq?: EqPreset,
  ramp?: { shot: Shot; local: number; origin: number },
) {
  const sink = new AudioBufferSink(track);
  const bus = ctx.createGain();
  const entry = eqChain(ctx, eq, bus);
  if (typeof gain === "number") bus.gain.value = gain;
  else {
    const steps = Math.ceil(length * 100);
    const curve = Float32Array.from({ length: steps + 1 }, (_, i) => gain((length * i) / steps));
    bus.gain.setValueCurveAtTime(curve, 0, length);
  }
  bus.connect(ctx.destination);
  const stop = ramp ? ramp.origin + sourceTime(ramp.shot, ramp.local + length) : start + length * speed;
  for await (const { timestamp, buffer } of sink.buffers(start, stop)) {
    signal.throwIfAborted();
    const skip = Math.max(0, start - timestamp);
    if (skip >= buffer.duration) continue;
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    // Match packet boundaries to the inverse ramp. Interpolate within each short packet.
    const at = (stamp: number) =>
      ramp ? timelineTime(ramp.shot, stamp - ramp.origin) - ramp.local : (stamp - start) / speed;
    const from = Math.max(start, timestamp),
      until = Math.min(stop, timestamp + buffer.duration);
    const when = Math.max(0, at(from)),
      seconds = at(until) - when;
    if (seconds <= 0) continue;
    node.playbackRate.value = (until - from) / seconds;
    node.connect(entry);
    node.start(when, skip, until - from);
  }
}

export async function render(d: Draft, resolution: Resolution, signal: AbortSignal, progress: (n: number) => void) {
  const canvas = document.createElement("canvas");
  const settings = exportSettings(d.ratio, resolution);
  canvas.width = settings.width;
  canvas.height = settings.height;
  if (!(await canEncodeVideo("avc", settings)))
    throw Error(
      `H.264 at ${canvas.width} × ${canvas.height} is unavailable. Try a lower resolution or Chrome on localhost or HTTPS.`,
    );
  let aacRate = 0;
  for (const bitrate of [256000, 192000, 160000]) {
    if (await canEncodeAudio("aac", { numberOfChannels: 2, sampleRate: hz, bitrate })) {
      aacRate = bitrate;
      break;
    }
  }
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const video = new CanvasSource(canvas, {
    codec: "avc",
    bitrate: settings.bitrate,
    latencyMode: "quality",
    keyFrameInterval: 2,
  });
  const audio = new AudioBufferSource({ codec: aacRate ? "aac" : "opus", bitrate: aacRate || 256000 });
  output.addVideoTrack(video, { frameRate: fps });
  output.addAudioTrack(audio);
  const music = d.music && d.level ? input(d.music) : null;
  const length = projectLength(d);
  const opened = new Map<string, Awaited<ReturnType<typeof openMedia>>>();
  const base = layout(d.clips);
  const buffer = document.createElement("canvas");
  const composite = compositor(canvas);
  const layers = d.layers ?? [];
  // Bound each block by the next edit so its set of audio and video sources stays constant.
  const frameAt = (t: number) => Math.round(t * fps);
  const cuts = [
    ...new Set([
      0,
      frameAt(length),
      ...base.flatMap((b) => [frameAt(b.at), frameAt(b.until)]),
      ...layers.flatMap((l) => [frameAt(l.at), frameAt(l.at + duration(l))]),
    ]),
  ].sort((a, b) => a - b);
  try {
    const song = await music?.getPrimaryAudioTrack();
    if (music && !song) throw Error("No audio track in the music file.");
    const musicStart = (await song?.getFirstTimestamp()) ?? 0;
    await warmAudio(d);
    const visualization = await soundtrack(d);
    await Promise.all([...d.clips, ...layers].map((c) => loadGif(c.file)));
    await output.start();
    for (let k = 1; k < cuts.length; k++) {
      const begin = cuts[k - 1],
        end = cuts[k];
      const main = base.filter((b) => frameAt(b.at) <= begin && frameAt(b.until) > begin);
      const active = layers.filter((l) => frameAt(l.at) <= begin && frameAt(l.at + duration(l)) > begin);
      const sources = [
        ...main.map((span) => ({ item: span.shot, at: span.at, span })),
        ...active.map((item) => ({ item, at: item.at, span: undefined })),
      ];
      for (const [id, media] of opened) {
        if (!sources.some((s) => s.item.id === id)) {
          media.close();
          opened.delete(id);
        }
      }
      for (const { item } of sources) {
        signal.throwIfAborted();
        if (!opened.has(item.id)) opened.set(item.id, await openMedia(item));
      }
      for (let first = begin; first < end; first += fps * 10) {
        const last = Math.min(end, first + fps * 10);
        const ctx = new OfflineAudioContext(2, ((last - first) * hz) / fps, hz);
        const readers = sources.map(({ item, at, span }) => {
          const media = opened.get(item.id)!;
          const times = Array.from({ length: last - first }, (_, n) => Math.max(0, (first + n) / fps - at));
          const stamps = times.map((t) => media.origin + Math.min(item.end - 0.00001, sourceTime(item, t)));
          return {
            item,
            span,
            media,
            times,
            stamps,
            iter: media.sink?.canvasesAtTimestamps(stamps.map((t) => Math.max(t, media.firstFrame))),
          };
        });
        try {
          for (const { item, span, media, times, stamps } of readers) {
            if (media.sound)
              await mix(
                ctx,
                media.sound,
                stamps[0],
                ctx.length / hz,
                item.speed,
                (t) => gate(item, times[0] + t) * ("at" in item ? item.volume : spanGain(span!, times[0] + t)),
                signal,
                item.eq,
                span?.shot.endSpeed ? { shot: span.shot, local: times[0], origin: media.origin } : undefined,
              );
          }
          if (song)
            await mix(
              ctx,
              song,
              musicStart + first / fps,
              ctx.length / hz,
              1,
              (t) => musicGain(d, first / fps + t),
              signal,
            );
          await audio.add(await ctx.startRendering());
          const g = canvas.getContext("2d")!;
          for (let frame = first; frame < last; frame++) {
            signal.throwIfAborted();
            const frames: ClipFrame[] = [];
            for (const { span, iter, media } of readers) {
              if (!span) continue;
              const source = media.image || (await iter?.next())?.value?.canvas;
              if (source) frames.push({ span, source, overlay: media.overlay });
            }
            composite(frames, frame / fps);
            adjustPicture(canvas, d, frame / fps);
            for (const { item, media, iter } of readers) {
              if ("at" in item && !item.hidden && !item.audioOnly && !item.adjustment) {
                const src =
                  gifFrame(item.file, item.start + (frame / fps - item.at) * item.speed) ||
                  media.image ||
                  (await iter?.next())?.value?.canvas;
                if (!src) continue;
                const pose = animatedPose(item, frame / fps, canvas.width, canvas.height);
                const r = layerRect({ ...item, ...pose }, canvas.width, canvas.height);
                g.save();
                g.globalAlpha = pose.opacity;
                g.translate(r.left + r.width / 2, r.top + r.height / 2);
                g.rotate((pose.rotation * Math.PI) / 180);
                g.imageSmoothingQuality = "high";
                g.drawImage(
                  item.mask || item.chroma ? matte(buffer, src, item) : src,
                  -r.width / 2,
                  -r.height / 2,
                  r.width,
                  r.height,
                );
                g.restore();
              }
            }
            drawProgress(g, canvas.width, canvas.height, d, frame / fps, length);
            decorate(g, d, frame / fps, visualization);
            await video.add(frame / fps, 1 / fps);
            if (frame % 5 === 0) progress(Math.min(99, Math.floor((frame / fps / length) * 100)));
          }
        } finally {
          for (const { iter } of readers) await iter?.return();
        }
      }
    }
    signal.throwIfAborted();
    await output.finalize();
    return new Blob([target.buffer!], { type: "video/mp4" });
  } catch (e) {
    if (output.state === "started") await output.cancel().catch(() => {});
    throw e;
  } finally {
    for (const media of opened.values()) media.close();
    music?.dispose();
  }
}

async function openMedia(item: Shot | MediaLayer) {
  if ("adjustment" in item && item.adjustment)
    return { firstFrame: 0, origin: 0, close() {}, image: undefined, sink: null, sound: null, overlay: undefined };
  const source = item.image ? null : input(item.file);
  let image: ImageBitmap | undefined, overlay: ImageBitmap | undefined;
  function close() {
    image?.close();
    overlay?.close();
    source?.dispose();
  }
  try {
    if ("overlay" in item && item.overlay) overlay = await createImageBitmap(item.overlay.file);
    if (item.image) image = await createImageBitmap(item.file);
    const track = "audioOnly" in item && item.audioOnly ? null : await source?.getPrimaryVideoTrack();
    if (!track && !image && !("audioOnly" in item && item.audioOnly)) throw Error("Cannot decode " + item.file.name);
    const sound =
      item.volume && !item.muted && !("reverse" in item && item.reverse) ? await source?.getPrimaryAudioTrack() : null;
    if ("audioOnly" in item && item.audioOnly && item.volume && !item.muted && !sound)
      throw Error("No sound in " + item.file.name);
    const origin = (await source?.getFirstTimestamp()) ?? 0;
    const firstFrame = (await track?.getFirstTimestamp()) ?? origin;
    return {
      firstFrame,
      image,
      overlay,
      sound,
      origin,
      sink: track ? new CanvasSink(track, { poolSize: 2 }) : null,
      close,
    };
  } catch (e) {
    close();
    throw e;
  }
}
