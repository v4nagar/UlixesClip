import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import type { MediaLayer } from "./sequence";
import { analyse, eqPresets, type EqPreset } from "./audio";

export function ChannelTools({
  channel,
  patch,
}: {
  channel: Pick<MediaLayer, "eq" | "noiseGate">;
  patch: (p: Pick<MediaLayer, "eq" | "noiseGate">) => void;
}) {
  return (
    <>
      <label>
        Equalizer
        <select value={channel.eq ?? "flat"} onChange={(e) => patch({ eq: e.target.value as EqPreset })}>
          {Object.entries(eqPresets).map(([k, v]) => (
            <option key={k} value={k}>
              {v.label}
            </option>
          ))}
        </select>
      </label>
      <button aria-pressed={channel.eq === "voice"} onClick={() => patch({ eq: "voice", noiseGate: 0.02 })}>
        Enhance voice
      </button>
      <label>
        Noise gate · {channel.noiseGate ? Math.round(20 * Math.log10(channel.noiseGate)) + " dB" : "Off"}
        <input
          type="range"
          min="0"
          max=".1"
          step=".005"
          value={channel.noiseGate ?? 0}
          onChange={(e) => patch({ noiseGate: +e.target.value })}
        />
      </label>
      <small>Reduces background sound in quiet passages. Lower the threshold if words drop out.</small>
    </>
  );
}

// PCM files give recordings a seekable duration even when the browser writes streaming WebM.
export function wav(name: string, samples: Float32Array, rate: number) {
  const bytes = new ArrayBuffer(44 + samples.length * 2),
    view = new DataView(bytes);
  const str = (i: number, s: string) => Array.from(s).forEach((ch, j) => view.setUint8(i + j, ch.charCodeAt(0)));
  str(0, "RIFF");
  view.setUint32(4, bytes.byteLength - 8, true);
  str(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, bytes.byteLength - 44, true);
  samples.forEach((v, i) => view.setInt16(44 + 2 * i, Math.max(-1, Math.min(1, v)) * 32767, true));
  return new File([bytes], name + ".wav", { type: "audio/wav" });
}
export const sounds = ["Chime", "Pop", "Whoosh", "Click", "Rise", "Thud"];
function effect(name: string) {
  const rate = 48000,
    length = [1.2, 0.22, 0.65, 0.12, 1.5, 0.48][sounds.indexOf(name)];
  const samples = Float32Array.from({ length: Math.round(rate * length) }, (_, i) => {
    const t = i / rate,
      p = t / length;
    const tone = (hz: number) => Math.sin(2 * Math.PI * hz * t);
    const noise = Math.random() * 2 - 1;
    const value =
      name === "Chime"
        ? (tone(880) + tone(1320) * 0.5) * Math.exp(-4 * p)
        : name === "Pop"
          ? tone(320 + 450 * p) * Math.exp(-5 * p)
          : name === "Click"
            ? noise * Math.exp(-14 * p)
            : name === "Whoosh"
              ? noise * 0.45 * Math.sin(Math.PI * p) ** 3
              : name === "Rise"
                ? tone(150 + 430 * p) * Math.sin(Math.PI * p)
                : tone(110 - 50 * p) * Math.exp(-6 * p);
    return 0.58 * value * Math.min(1, i / 60, (1 - p) * 50);
  });
  return wav(name, samples, rate);
}
async function track(file: File, at: number, duckMusic: boolean): Promise<MediaLayer> {
  const a = await analyse(file);
  if (!a || a.seconds < 0.1) throw Error("Cannot read audio from " + file.name);
  return {
    file,
    at,
    duckMusic,
    id: crypto.randomUUID(),
    thumb: "",
    image: false,
    audioOnly: true,
    length: a.seconds,
    start: 0,
    end: a.seconds,
    speed: 1,
    sourceWidth: 1,
    sourceHeight: 1,
    x: 0.5,
    y: 0.5,
    scale: 1,
    opacity: 0,
    volume: 1,
    muted: false,
  };
}
export function AudioTracks({
  time,
  add,
  fail,
  pause,
  locked = false,
  recording,
}: {
  locked?: boolean;
  recording?: (active: boolean) => void;
  time: number;
  add: (tracks: MediaLayer[]) => void;
  fail: (s: string) => void;
  pause: () => void;
}) {
  const files = useRef<HTMLInputElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const live = useRef(false);
  const [state, setState] = useState("");
  useEffect(() => {
    recording?.(!!state);
  }, [state, recording]);
  const [sound, setSound] = useState(sounds[0]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      recorder.current?.stream.getTracks().forEach((t) => t.stop());
    };
  }, []);
  const report = (e: unknown) => {
    if (live.current) {
      fail(String(e));
      setState("");
    }
  };
  function insert(list: File[], duck = true) {
    setState("Reading audio…");
    Promise.all(list.map((f) => track(f, time, duck)))
      .then((tracks) => {
        if (live.current) {
          add(tracks);
          setState("");
        }
      })
      .catch(report);
  }
  async function record() {
    pause();
    setState("Waiting for microphone…");
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, noiseSuppression: true } });
      if (!live.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const rec = new MediaRecorder(stream);
      recorder.current = rec;
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => chunks.push(e.data);
      rec.onerror = () => {
        rec.stream.getTracks().forEach((t) => t.stop());
        report("Recording failed.");
      };
      rec.onstop = async () => {
        rec.stream.getTracks().forEach((t) => t.stop());
        recorder.current = null;
        if (!live.current) return;
        setState("Preparing take…");
        try {
          const ctx = new OfflineAudioContext(1, 1, 48000);
          const buffer = await ctx.decodeAudioData(await new Blob(chunks).arrayBuffer());
          if (live.current) insert([wav("Voiceover", buffer.getChannelData(0), buffer.sampleRate)]);
        } catch (e) {
          report(e);
        }
      };
      rec.start();
      setState("Recording");
    } catch (e) {
      stream?.getTracks().forEach((t) => t.stop());
      report(e);
    }
  }
  const stop = () => {
    setState("Saving…");
    recorder.current?.stop();
  };
  return (
    <>
      {locked &&
        state === "Recording" &&
        createPortal(
          <button type="button" className="studio-stop" onClick={stop}>
            ● Stop &amp; add voiceover
          </button>,
          document.body,
        )}
      <h3>Audio tracks</h3>
      <input
        hidden
        multiple
        type="file"
        accept="audio/*"
        ref={files}
        onChange={(e) => {
          const list = Array.from(e.target.files ?? []);
          if (list.length) insert(list);
          e.target.value = "";
        }}
      />
      <button disabled={!!state} onClick={() => files.current?.click()}>
        ＋ Import audio tracks
      </button>
      {state === "Recording" ? (
        <button className="recording" onClick={stop}>
          ● Stop &amp; add voiceover
        </button>
      ) : (
        <button disabled={!!state} onClick={record}>
          {state || "Record voiceover"}
        </button>
      )}
      <small>New tracks start at the playhead. Use headphones when recording along with playback.</small>
      <label>
        Sound effects
        <select value={sound} onChange={(e) => setSound(e.target.value)}>
          {sounds.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      <button disabled={!!state} onClick={() => insert([effect(sound)], false)}>
        ＋ Insert {sound}
      </button>
    </>
  );
}
