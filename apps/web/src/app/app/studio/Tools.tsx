import { useRef } from "react";
import { duration, type Shot } from "./sequence";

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
export function Sound({ c, update }: Props) {
  if (c.image) return <small>Still images have no clip audio. Add a soundtrack in Media.</small>;
  return (
    <>
      <button aria-pressed={!!c.muted} onClick={() => update({ muted: !c.muted })}>
        {c.muted ? "Unmute clip" : "Mute clip"}
      </button>
      {range("Volume", c.volume, (volume) => update({ volume }))}
      {range("Audio fade in", c.fadeIn ?? 0, (fadeIn) => update({ fadeIn }), Math.min(duration(c), 10), 0, true)}
      {range("Audio fade out", c.fadeOut ?? 0, (fadeOut) => update({ fadeOut }), Math.min(duration(c), 10), 0, true)}
      <button onClick={() => update({ volume: 1, muted: false, fadeIn: 0, fadeOut: 0 })}>Reset sound</button>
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
  const start = Math.max(0, Math.min(len, ((c.titleFrom ?? c.start) - c.start) / c.speed));
  const end = Math.max(0, Math.min(len, ((c.titleUntil ?? c.end) - c.start) / c.speed));
  return (
    <>
      <label>
        Typeface
        <select value={c.font ?? "Arial, sans-serif"} onChange={(e) => update({ font: e.target.value })}>
          <option value="Arial, sans-serif">Sans serif</option>
          <option value="Georgia, serif">Serif</option>
          <option value="monospace">Monospace</option>
          <option value="Impact, sans-serif">Impact</option>
        </select>
      </label>
      <button aria-pressed={!!c.titleBox} onClick={() => update({ titleBox: !c.titleBox })}>
        Text background
      </button>
      <h3>On screen</h3>
      {range(
        "Show from",
        start,
        (n) => update({ titleFrom: c.start + Math.max(0, Math.min(end - 0.01, n)) * c.speed }),
        len,
        0,
        true,
      )}
      {range(
        "Hide at",
        end,
        (n) => update({ titleUntil: c.start + Math.min(len, Math.max(start + 0.01, n)) * c.speed }),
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
