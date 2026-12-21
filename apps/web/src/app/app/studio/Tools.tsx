import { useRef, useState } from "react";
import { sourceTime, timelineTime, duration, type Shot } from "./sequence";
import { ChannelTools } from "./AudioTracks";
import { analyse, normalizeGain } from "./audio";
import { fonts, titleAnimations, type TitleAnimation } from "./graphics";
import { gradeKeys } from "./grade";

type Props = { c: Shot; update: (patch: Partial<Shot>) => void };
function range(label: string, value: number, set: (n: number) => void, max = 1, min = 0, seconds = false) {
  return (
    <label>
      {label} · {seconds ? value.toFixed(2) + "s" : Math.round(value * 100) + "%"}
      <input
        type="range"
        aria-label={label}
        value={value}
        min={min}
        max={max}
        step=".01"
        onChange={(e) => set(+e.target.value)}
      />
    </label>
  );
}
export function Sound({ c, update, detach }: Props & { detach: () => void }) {
  const [status, setStatus] = useState("");
  if (c.image) return <small>Still images have no clip audio. Add a soundtrack in Media.</small>;
  async function normalize() {
    setStatus("Measuring loudness…");
    const a = await analyse(c.file);
    if (!a) return setStatus("No audio track found in this clip.");
    const from = Math.floor(c.start * a.rate),
      to = Math.ceil(c.end * a.rate);
    let peak = 0;
    for (let n = from; n <= to && n < a.peaks.length; n++) peak = Math.max(peak, a.peaks[n]);
    setStatus(peak ? "Peak set to −1 dB." : "This section is silent.");
    if (peak) update({ volume: Math.round(normalizeGain(peak) * 100) / 100, muted: false });
  }
  return (
    <>
      <button aria-pressed={!!c.muted} onClick={() => update({ muted: !c.muted })}>
        {c.muted ? "Unmute clip" : "Mute clip"}
      </button>
      {range("Volume", c.volume, (volume) => update({ volume }), 2)}
      <div className="pair">
        <button onClick={normalize}>Normalize level</button>
        <button
          disabled={!!c.reverse || !!c.endSpeed}
          onClick={detach}
          title="Move the sound to its own layer and mute this clip"
        >
          Detach audio
        </button>
      </div>
      {status && <small role="status">{status}</small>}
      <ChannelTools channel={c} patch={update} />
      {range("Audio fade in", c.fadeIn ?? 0, (fadeIn) => update({ fadeIn }), Math.min(duration(c), 10), 0, true)}
      {range("Audio fade out", c.fadeOut ?? 0, (fadeOut) => update({ fadeOut }), Math.min(duration(c), 10), 0, true)}
      <button
        onClick={() => update({ volume: 1, muted: false, fadeIn: 0, fadeOut: 0, eq: undefined, noiseGate: undefined })}
      >
        Reset sound
      </button>
    </>
  );
}
export function Picture({ c, update }: Props) {
  return (
    <>
      <div className="pair">
        <button onClick={() => update({ rotation: ((c.rotation ?? 0) + 90) % 360 })}>↻ Rotate</button>
        <button aria-pressed={!!c.mirror} onClick={() => update({ mirror: !c.mirror })}>
          Mirror
        </button>
      </div>
      <label>
        Canvas color
        <input
          type="color"
          value={c.background ?? "#000000"}
          onChange={(e) => update({ background: e.target.value })}
        />
      </label>
      {(["brightness", "contrast", "saturation"] as const).map((k) => (
        <div key={k}>{range(k[0].toUpperCase() + k.slice(1), c[k] ?? 1, (v) => update({ [k]: v }), 2)}</div>
      ))}
      <button
        onClick={() =>
          update({
            look: "Original",
            brightness: undefined,
            contrast: undefined,
            saturation: undefined,
            background: undefined,
            rotation: 0,
            mirror: false,
            fade: 0,
          })
        }
      >
        Reset picture
      </button>
    </>
  );
}
export function Movement({ c, update, seek }: Props & { seek: (t: number) => void }) {
  const m = c.motion;
  return (
    <>
      {!m ? (
        <button
          onClick={() => update({ motion: { x: c.x, y: c.y, zoom: c.zoom < 3 ? Math.min(3, c.zoom + 0.3) : 1 } })}
        >
          ＋ Animate framing
        </button>
      ) : (
        <>
          <div className="pair">
            <button onClick={() => seek(0)}>View start</button>
            <button onClick={() => seek(duration(c) - 0.001)}>View end</button>
          </div>
          <h3>End frame</h3>
          {range("End zoom", m.zoom, (zoom) => update({ motion: { ...m, zoom } }), 3, 1)}
          {range("End horizontal", m.x, (x) => update({ motion: { ...m, x } }))}
          {range("End vertical", m.y, (y) => update({ motion: { ...m, y } }))}
          <button onClick={() => update({ motion: undefined })}>Remove motion</button>
        </>
      )}
      <button onClick={() => update({ motion: undefined, zoom: 1, x: 0.5, y: 0.5 })}>Reset framing</button>
    </>
  );
}
export function TextStyle({ c, update }: Props) {
  const len = duration(c);
  const start = timelineTime(c, c.reverse ? (c.titleUntil ?? c.end) : (c.titleFrom ?? c.start));
  const end = timelineTime(c, c.reverse ? (c.titleFrom ?? c.start) : (c.titleUntil ?? c.end));
  return (
    <>
      <label>
        Typeface
        <select
          value={c.font ?? "Arial, sans-serif"}
          onChange={(e) => update({ font: e.target.value, customFont: undefined })}
        >
          {c.customFont && <option value={c.font}>{c.customFont.name}</option>}
          {Object.entries(fonts).map(([label, value]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Entrance
        <select value={c.titleAnim ?? "none"} onChange={(e) => update({ titleAnim: e.target.value as TitleAnimation })}>
          {Object.entries(titleAnimations).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      <div className="pair">
        <button aria-pressed={!!c.titleBox} onClick={() => update({ titleBox: !c.titleBox })}>
          Text background
        </button>
        <button aria-pressed={!!c.shadow} onClick={() => update({ shadow: !c.shadow })}>
          Drop shadow
        </button>
      </div>
      {range("Outline", c.outline ?? 0.06, (outline) => update({ outline }), 0.25)}
      <label>
        Outline color
        <input
          type="color"
          value={c.outlineColor ?? "#111111"}
          onChange={(e) => update({ outlineColor: e.target.value })}
        />
      </label>
      <h3>On screen</h3>
      {range(
        "Show from",
        start,
        (n) =>
          update({ [c.reverse ? "titleUntil" : "titleFrom"]: sourceTime(c, Math.max(0, Math.min(end - 0.01, n))) }),
        len,
        0,
        true,
      )}
      {range(
        "Hide at",
        end,
        (n) =>
          update({ [c.reverse ? "titleFrom" : "titleUntil"]: sourceTime(c, Math.min(len, Math.max(start + 0.01, n))) }),
        len,
        0,
        true,
      )}
      <button onClick={() => update({ titleFrom: undefined, titleUntil: undefined })}>Show entire clip</button>
    </>
  );
}
export function Layer({ c, update }: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const o = c.overlay;
  return (
    <>
      <small>Place a logo or photo above this clip. Transparent PNGs keep their background clear.</small>
      <input
        hidden
        ref={picker}
        aria-label="Overlay file"
        type="file"
        accept="image/png,image/jpeg,image/webp"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) update({ overlay: o ? { ...o, file } : { file, x: 0.96, y: 0.04, width: 0.25, opacity: 1 } });
          e.target.value = "";
        }}
      />
      <button onClick={() => picker.current?.click()}>{o ? "Replace image" : "＋ Add image overlay"}</button>
      {o && (
        <>
          <small>{o.file.name}</small>
          {range("Overlay width", o.width, (width) => update({ overlay: { ...o, width } }), 1, 0.05)}
          {range("Overlay opacity", o.opacity, (opacity) => update({ overlay: { ...o, opacity } }))}
          {range("Overlay horizontal", o.x, (x) => update({ overlay: { ...o, x } }))}
          {range("Overlay vertical", o.y, (y) => update({ overlay: { ...o, y } }))}
          <button onClick={() => update({ overlay: undefined })}>Remove overlay</button>
        </>
      )}
    </>
  );
}

const gradeLabels: Record<(typeof gradeKeys)[number], [string, number, number]> = {
  temperature: ["Temperature", -1, 1],
  tint: ["Tint", -1, 1],
  shadows: ["Shadows", -1, 1],
  highlights: ["Highlights", -1, 1],
  vignette: ["Vignette", 0, 1],
  grain: ["Film grain", 0, 1],
  blur: ["Blur", 0, 1],
  hue: ["Hue shift", -180, 180],
};
export function Effects({ c, update }: Props) {
  return (
    <>
      <h3>Color grade</h3>
      {gradeKeys.map((k) => {
        const [label, min, max] = gradeLabels[k];
        const value = c[k] ?? 0;
        return (
          <label key={k}>
            {label} · {k === "hue" ? Math.round(value) + "°" : Math.round(value * 100)}
            <input
              type="range"
              aria-label={label}
              min={min}
              max={max}
              step={k === "hue" ? 1 : 0.01}
              value={value}
              onChange={(e) => update({ [k]: +e.target.value || undefined })}
              onDoubleClick={() => update({ [k]: undefined })}
            />
          </label>
        );
      })}
      <small>Double-click a slider to reset it.</small>
      <button onClick={() => update(Object.fromEntries(gradeKeys.map((k) => [k, undefined])))}>Reset effects</button>
    </>
  );
}
