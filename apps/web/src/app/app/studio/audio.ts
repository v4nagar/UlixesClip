import { duration, layout, sourceTime, type Shot, type MediaLayer, type Draft } from "./sequence";

export type EqPreset = "flat" | "voice" | "warm" | "bass" | "bright" | "clean" | "phone";
type Band = { type: BiquadFilterType; frequency: number; gain?: number; Q?: number };
export const eqPresets: Record<EqPreset, { label: string; bands: Band[] }> = {
  flat: { label: "Flat", bands: [] },
  voice: {
    label: "Voice clarity",
    bands: [
      { type: "highpass", frequency: 90, Q: 0.7 },
      { type: "lowshelf", frequency: 220, gain: -2 },
      { type: "peaking", frequency: 3000, gain: 4, Q: 1 },
    ],
  },
  warm: {
    label: "Warm",
    bands: [
      { type: "lowshelf", frequency: 250, gain: 3 },
      { type: "highshelf", frequency: 8000, gain: -3 },
    ],
  },
  bass: { label: "Bass boost", bands: [{ type: "lowshelf", frequency: 120, gain: 6 }] },
  bright: { label: "Bright", bands: [{ type: "highshelf", frequency: 6000, gain: 5 }] },
  clean: {
    label: "Cut hiss & rumble",
    bands: [
      { type: "highpass", frequency: 100, Q: 0.7 },
      { type: "lowpass", frequency: 9000, Q: 0.7 },
    ],
  },
  phone: {
    label: "Telephone",
    bands: [
      { type: "highpass", frequency: 400, Q: 0.9 },
      { type: "lowpass", frequency: 3400, Q: 0.9 },
      { type: "peaking", frequency: 1500, gain: 4, Q: 1 },
    ],
  },
};
export const EQ_SLOTS = 3;

// Configure a fixed chain of filters; spare slots become transparent peaking filters.
export function setEq(filters: BiquadFilterNode[], preset: EqPreset | undefined) {
  const bands = eqPresets[preset ?? "flat"].bands;
  filters.forEach((f, i) => {
    const b = bands[i] ?? { type: "peaking", frequency: 1000, gain: 0, Q: 1 };
    f.type = b.type;
    f.frequency.value = b.frequency;
    f.gain.value = b.gain ?? 0;
    f.Q.value = b.Q ?? 1;
  });
}
export function eqChain(ctx: BaseAudioContext, preset: EqPreset | undefined, out: AudioNode): AudioNode {
  if (!preset || preset === "flat") return out;
  const filters = Array.from({ length: EQ_SLOTS }, () => ctx.createBiquadFilter());
  setEq(filters, preset);
  filters.slice(1).reduce<AudioNode>((prev, f) => (prev.connect(f), f), filters[0]);
  filters.at(-1)!.connect(out);
  return filters[0];
}

const RAMP = 0.3;
const measured = new WeakMap<File, Analysis | null>();
type Channel = Shot | MediaLayer;
export function warmAudio(d: Draft) {
  return Promise.all(
    [...d.clips, ...(d.layers ?? [])].filter((c) => !c.image && (d.duck || c.noiseGate)).map((c) => analyse(c.file)),
  );
}
// Hold nearby peaks briefly to avoid pumping between syllables.
export function activity(c: Channel, local: number, threshold: number, hold = 0.12) {
  if (!measured.has(c.file)) return 1;
  const a = measured.get(c.file);
  if (!a) return 0;
  const time = sourceTime(c, local);
  let value = 0;
  const window = hold * a.rate;
  const index = time * a.rate;
  for (
    let i = Math.max(Math.floor(c.start * a.rate), Math.ceil(index - window));
    i <= index + window && i < c.end * a.rate && i < a.peaks.length;
    i++
  ) {
    const strength = Math.max(0, Math.min(1, (2 * a.peaks[i]) / threshold - 1));
    value = Math.max(value, strength * Math.min(1, 2 * (1 - Math.abs(index - i) / window)));
  }
  return value;
}
export function gate(c: Channel, local: number) {
  return c.noiseGate && measured.get(c.file) ? 0.08 + 0.92 * activity(c, local, c.noiseGate) : 1;
}
export function speechAt(d: Draft, t: number) {
  let level = 0;
  const near = (from: number, until: number) =>
    t >= from && t < until ? 1 : Math.max(0, 1 - Math.min(Math.abs(t - from), Math.abs(t - until)) / RAMP);
  for (const s of layout(d.clips))
    if (!s.shot.image && !s.shot.reverse && !s.shot.muted && s.shot.volume > 0 && near(s.at, s.until))
      level = Math.max(level, near(s.at, s.until) * activity(s.shot, t - s.at, 0.035, RAMP));
  for (const l of d.layers ?? [])
    if (!l.image && !l.muted && l.duckMusic !== false && l.volume > 0 && near(l.at, l.at + duration(l)))
      level = Math.max(level, near(l.at, l.at + duration(l)) * activity(l, t - l.at, 0.035, RAMP));
  return level;
}
export const musicGain = (d: Draft, t: number) => d.level * (1 - (d.duck ?? 0) * speechAt(d, t));

export type Analysis = { seconds: number; peaks: Float32Array; rate: number; peak: number };
const cache = new WeakMap<File, Promise<Analysis | null>>();
// Peak level per 1/RATE second, streamed so long files never sit in memory at once.
export function analyse(file: File) {
  let job = cache.get(file);
  if (!job) {
    job = run(file)
      .catch(() => null)
      .then((a) => {
        measured.set(file, a);
        return a;
      });
    cache.set(file, job);
  }
  return job;
}
async function run(file: File): Promise<Analysis | null> {
  const { Input, BlobSource, ALL_FORMATS, AudioBufferSink } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return null;
    const rate = 25;
    const origin = (await input.getFirstTimestamp()) ?? 0;
    const seconds = (await track.computeDuration()) - origin;
    const peaks = new Float32Array(Math.ceil(seconds * rate) + 2);
    let peak = 0;
    for await (const { timestamp, buffer } of new AudioBufferSink(track).buffers()) {
      const per = buffer.sampleRate / rate;
      for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < data.length; i += 4) {
          const a = Math.abs(data[i]);
          const bucket = Math.floor((timestamp - origin) * rate + i / per);
          if (bucket >= 0 && bucket < peaks.length && a > peaks[bucket]) peaks[bucket] = a;
          if (a > peak) peak = a;
        }
      }
    }
    return { peaks, rate, peak, seconds };
  } finally {
    input.dispose();
  }
}
// Gain that brings the loudest sample to -1 dBFS, capped at the 200% volume limit.
export const normalizeGain = (peak: number) => (peak > 0.0001 ? Math.min(2, 0.891 / peak) : 1);
