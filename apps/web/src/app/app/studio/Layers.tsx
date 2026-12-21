import { route } from "./Monitor";
import { gate } from "./audio";
import { Wave } from "./Wave";
import { ChannelTools } from "./AudioTracks";
import { gifFrame } from "./gif";
import { matte } from "./compositing";
import { looks } from "./sequence";
import { AnimationControls, AnimationLane } from "./LayerAnimations";
import { animatedPose } from "./layerMotion";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  defaultCurve,
  changeTransform,
  editTime,
  keyAt,
  keyTime,
  moveKey,
  toggleKey,
  transformAt,
  visibleKeys,
  easing,
  type Keyframe,
  type Transform,
} from "./keyframes";
import { clock, adjustLayer, duration, layerRect, ratios, type MediaLayer, type Draft } from "./sequence";
import { fonts, graphicName, restyle, type Graphic } from "./graphics";

export type LayerActions = {
  track: (l: MediaLayer) => void;
  drag: (initial: MediaLayer, mode: "move" | "left" | "right", delta: number, tolerance: number) => MediaLayer;
  preview: (start: number, end: number) => void;
  select: (id: string, at?: number) => void;
  update: (l: MediaLayer, t?: number, field?: string) => void;
  reorder: (id: string, delta: number, gesture?: string) => void;
  fail: (s: string) => void;
};

type Drag = {
  x: number;
  y: number;
  w: number;
  h: number;
  initial: MediaLayer;
  mode: "move" | "left" | "right";
  span: number;
  key: string;
  resize?: boolean;
  turn?: { cx: number; cy: number; last: number; degrees: number };
  time?: number;
};
function capture(e: PointerEvent<HTMLElement>, l: MediaLayer, span: number, mode: Drag["mode"]): Drag {
  const { width, height } = e.currentTarget.parentElement!.getBoundingClientRect();
  e.currentTarget.setPointerCapture(e.pointerId);
  return { x: e.clientX, y: e.clientY, w: width, h: height, initial: l, mode, span, key: crypto.randomUUID() };
}

export function PreviewLayer({
  l,
  ratio,
  time,
  playing,
  selected,
  actions,
  locked,
}: {
  l: MediaLayer;
  ratio: Draft["ratio"];
  time: number;
  playing: boolean;
  selected: boolean;
  actions: LayerActions;
  locked: boolean;
}) {
  const [src, setSrc] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const sound = useRef<ReturnType<typeof route>>(null);
  const keyed = !!(l.mask || l.chroma || l.file.type === "image/gif");
  useEffect(() => {
    if (!src || !video.current) return;
    sound.current = route(video.current);
    return () => {
      sound.current?.close();
      sound.current = null;
    };
  }, [src]);
  useEffect(() => {
    const target = canvas.current,
      el = image.current ?? video.current;
    if (!target || !el || !src) return;
    function redraw() {
      if (!target || !el) return;
      if (el instanceof HTMLVideoElement ? el.readyState >= 2 : el.complete && el.naturalWidth)
        matte(target, gifFrame(l.file, l.start + (time - l.at) * l.speed) ?? el, l, 1080);
    }
    redraw();
    el.addEventListener("load", redraw);
    el.addEventListener("seeked", redraw);
    el.addEventListener("loadeddata", redraw);
    return () => {
      el.removeEventListener("load", redraw);
      el.removeEventListener("seeked", redraw);
      el.removeEventListener("loadeddata", redraw);
    };
  }, [src, l, time]);
  const drag = useRef<Drag | null>(null);
  const [w, h] = ratios[ratio];
  const pose = animatedPose(l, time, w, h);
  const box = layerRect({ ...l, ...pose }, w, h);
  useEffect(() => {
    const url = URL.createObjectURL(l.file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [l.file]);
  const t = Math.min(l.end - 0.0001, l.start + (time - l.at) * l.speed);
  useEffect(() => {
    const v = video.current;
    if (!v || !src) return;
    v.playbackRate = l.speed;
    const level = l.volume * gate(l, time - l.at);
    sound.current?.set(level, l.eq, playing);
    v.volume = sound.current ? 1 : Math.min(1, level);
    v.muted = l.muted;
    v.preservesPitch = false;
    if (!playing || Math.abs(v.currentTime - t) > 0.1) v.currentTime = Math.max(0, t);
    if (playing && v.paused && !v.ended)
      v.play().catch((e) => {
        if (e.name !== "AbortError" && v.isConnected) actions.fail("Could not play " + l.file.name);
      });
    if (!playing) v.pause();
  }, [src, t, playing, l]);
  useEffect(() => {
    const v = video.current;
    return () => {
      v?.pause();
    };
  }, [src]);
  return (
    <div
      className="floating-media"
      hidden={l.audioOnly || l.hidden}
      data-selected={selected}
      style={{
        transform: "rotate(" + pose.rotation + "deg)",
        left: (box.left / w) * 100 + "%",
        top: (box.top / h) * 100 + "%",
        width: (box.width / w) * 100 + "%",
        height: (box.height / h) * 100 + "%",
        pointerEvents: locked || l.locked ? "none" : "auto",
      }}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        actions.select(l.id);
        drag.current = capture(e, l, 0, "move");
        drag.current.time = time;
        drag.current.resize = (e.target as HTMLElement).dataset.resize === "true";
        if ((e.target as HTMLElement).dataset.rotate) {
          const r = e.currentTarget.getBoundingClientRect();
          const cx = r.left + r.width / 2,
            cy = r.top + r.height / 2;
          drag.current.turn = {
            cx,
            cy,
            last: Math.atan2(e.clientY - cy, e.clientX - cx),
            degrees: transformAt(l, time).rotation,
          };
        }
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const dx = (e.clientX - d.x) / d.w,
          dy = (e.clientY - d.y) / d.h;
        const at = d.time!;
        const initial = transformAt(d.initial, at);
        let patch: Partial<Transform>;
        if (d.turn) {
          const turn = d.turn;
          const angle = Math.atan2(e.clientY - turn.cy, e.clientX - turn.cx);
          const diff = angle - turn.last;
          turn.last = angle;
          turn.degrees = Math.max(
            -720,
            Math.min(720, turn.degrees + (Math.atan2(Math.sin(diff), Math.cos(diff)) * 180) / Math.PI),
          );
          patch = { rotation: Math.round(turn.degrees) };
        } else if (d.resize) {
          const applied = animatedPose(d.initial, at, d.w, d.h);
          const r = layerRect({ ...d.initial, ...applied }, d.w, d.h);
          if (!r.width || !r.height) return;
          const a = (applied.rotation * Math.PI) / 180;
          const rx = r.width * Math.cos(a) - r.height * Math.sin(a);
          const ry = r.width * Math.sin(a) + r.height * Math.cos(a);
          const factor = 1 + (2 * (dx * d.w * rx + dy * d.h * ry)) / (rx ** 2 + ry ** 2);
          patch = { scale: Math.min(3, Math.max(0.05, initial.scale * factor)) };
        } else {
          patch = { x: Math.max(-1, Math.min(2, initial.x + dx)), y: Math.max(-1, Math.min(2, initial.y + dy)) };
        }
        actions.update(changeTransform(d.initial, at, patch), at, d.key);
      }}
      onLostPointerCapture={() => (drag.current = null)}
    >
      {selected && <span data-resize="true" title="Drag to resize" className="resize-layer" />}
      {selected && (
        <span data-rotate="true" title="Drag to rotate" className="rotate-layer">
          ↻
        </span>
      )}
      {src &&
        (l.image ? (
          <img
            ref={image}
            alt={l.file.name}
            src={src}
            draggable={false}
            style={{ opacity: pose.opacity, display: keyed ? "none" : undefined }}
          />
        ) : (
          <video
            ref={video}
            src={src}
            playsInline
            preload="auto"
            style={{ opacity: pose.opacity, display: keyed ? "none" : undefined }}
            onError={() => actions.fail("Cannot preview " + l.file.name)}
          />
        ))}
      {keyed && <canvas ref={canvas} style={{ opacity: pose.opacity, pointerEvents: "none" }} />}
    </div>
  );
}

export function LayerRow({
  time,
  l,
  len,
  selected,
  actions,
  index,
}: {
  l: MediaLayer;
  len: number;
  time: number;
  selected: boolean;
  actions: LayerActions;
  index: number;
}) {
  const drag = useRef<Drag | null>(null);
  const [lift, setLift] = useState(0);
  const keys = visibleKeys(l);
  const active = keyAt(l, time);
  const marker = useRef<{ initial: MediaLayer; key: Keyframe; x: number; width: number; gesture: string } | null>(null);
  return (
    <div>
      <div
        className="layer-lane"
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget) return;
          const r = e.currentTarget.getBoundingClientRect();
          actions.select(l.id, (len * (e.clientX - r.left)) / r.width);
        }}
      >
        <button
          className={
            "layer-item " +
            (l.audioOnly ? "audio-track" : l.adjustment ? "adjustment-track" : l.image ? "photo" : "movie")
          }
          aria-pressed={selected}
          title={l.adjustment ? "Adjustment · " + l.adjustment : l.file.name}
          style={{
            left: (l.at / len) * 100 + "%",
            width: (duration(l) / len) * 100 + "%",
            transform: lift ? "translateY(" + lift + "px)" : undefined,
            zIndex: lift ? 3 : undefined,
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              e.stopPropagation();
              const next = adjustLayer(l, "move", (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : 1 / 30));
              actions.update(next, next.at, "nudge");
            }
          }}
          onClick={(e) => {
            if (!e.detail) actions.select(l.id, l.at);
          }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            if (l.locked) {
              actions.select(l.id, l.at);
              return;
            }
            const mode = (e.target as HTMLElement).dataset.edge as Drag["mode"] | undefined;
            drag.current = capture(e, l, len, mode ?? "move");
            const r = e.currentTarget.getBoundingClientRect();
            const position = Math.max(0, Math.min(duration(l) - 0.001, ((e.clientX - r.left) * len) / drag.current.w));
            actions.select(
              l.id,
              mode === "right" ? l.at + duration(l) - 0.001 : mode === "left" ? l.at : l.at + position,
            );
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d) return;
            const delta = ((e.clientX - d.x) * d.span) / d.w;
            if (d.mode === "move") setLift(e.clientY - d.y);
            if (!delta && l.at === d.initial.at && l.start === d.initial.start && l.end === d.initial.end) return;
            const next = e.altKey
              ? adjustLayer(d.initial, d.mode, delta)
              : actions.drag(d.initial, d.mode, delta, (10 * d.span) / d.w);
            actions.update(next, d.mode === "right" ? next.at + duration(next) - 0.001 : next.at, d.key);
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            if (d?.mode === "move") {
              // Animation and keyframe lanes make the distance between rows variable.
              const lanes = Array.from(e.currentTarget.closest(".track")!.querySelectorAll(".layer-lane"));
              const from = lanes.indexOf(e.currentTarget.parentElement!);
              const target = lanes[from].getBoundingClientRect().top + e.clientY - d.y;
              const distance = (i: number) => Math.abs(lanes[i].getBoundingClientRect().top - target);
              const to = lanes.reduce((best, _, i) => (distance(i) < distance(best) ? i : best), from);
              if (from !== to) actions.reorder(l.id, from - to, d.key);
            }
            drag.current = null;
            setLift(0);
          }}
          onLostPointerCapture={() => {
            drag.current = null;
            setLift(0);
          }}
        >
          <i data-edge="left" title="Trim start" />
          {l.audioOnly ? <Wave c={l} /> : l.adjustment ? null : <img draggable={false} src={l.thumb} alt="" />}
          <span>
            {l.locked ? "🔒 " : ""}
            {l.hidden ? "Hidden · " : ""}
            {index + 1} · {l.adjustment ? "Adjustment · " + l.adjustment : l.file.name} · {duration(l).toFixed(2)}s
            {l.muted && !l.image ? " · Muted" : ""}
          </span>
          <i data-edge="right" title="Trim end" />
        </button>
      </div>
      <AnimationLane l={l} len={len} actions={actions} />
      {!!keys.length && (
        <div
          className="key-lane"
          style={
            {
              "--from": (l.at / len) * 100 + "%",
              "--until": ((l.at + duration(l)) / len) * 100 + "%",
            } as React.CSSProperties
          }
        >
          {keys.map((key, j) => {
            const at = keyTime(l, key);
            const title = "Keyframe " + (j + 1) + " at " + clock(at);
            return (
              <button
                key={j}
                className="key-dot"
                title={title}
                aria-label={title}
                aria-pressed={selected && active === key}
                style={{ left: "clamp(9px," + (at / len) * 100 + "%,100% - 9px)" }}
                onClick={(e) => {
                  if (!e.detail) actions.select(l.id, at);
                }}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  marker.current = {
                    initial: l,
                    key,
                    x: e.clientX,
                    width: e.currentTarget.parentElement!.getBoundingClientRect().width,
                    gesture: crypto.randomUUID(),
                  };
                  actions.select(l.id, at);
                }}
                onPointerMove={(e) => {
                  const m = marker.current;
                  if (!m) return;
                  const delta = ((e.clientX - m.x) * len) / m.width;
                  const next = moveKey(m.initial, m.key, keyTime(m.initial, m.key) + delta);
                  actions.update(next, keyTime(next, next.keys![m.initial.keys!.indexOf(m.key)]), m.gesture);
                }}
                onLostPointerCapture={() => (marker.current = null)}
                onKeyDown={(e) => {
                  if (e.key === "Delete" || e.key === "Backspace") {
                    e.stopPropagation();
                    e.preventDefault();
                    actions.update(toggleKey(l, at), at);
                  }
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    e.stopPropagation();
                    e.preventDefault();
                    const next = moveKey(l, key, at + (e.key === "ArrowLeft" ? -1 : 1) / 30);
                    actions.update(next, keyTime(next, next.keys![l.keys!.indexOf(key)]), "key" + j);
                  }
                }}
              >
                ◆
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function NumberBox({ name, value, apply }: { name: string; value: number; apply: (n: number) => void }) {
  return (
    <label>
      {name}
      <input
        type="number"
        key={value}
        min="0"
        step=".01"
        defaultValue={+value.toFixed(3)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        onBlur={(e) => {
          const n = e.target.valueAsNumber;
          e.target.value = String(+value.toFixed(3));
          if (Number.isFinite(n) && n >= 0 && n <= 86400 && n !== +value.toFixed(3)) apply(n);
        }}
      />
    </label>
  );
}
export function LayerInspector({
  time,
  l,
  index,
  count,
  actions,
}: {
  l: MediaLayer;
  index: number;
  count: number;
  time: number;
  actions: LayerActions;
}) {
  function patch(next: Partial<MediaLayer>) {
    actions.update({ ...l, ...next }, undefined, Object.keys(next)[0]);
  }
  const t = editTime(l, time);
  const pose = transformAt(l, t);
  const keys = visibleKeys(l),
    current = keyAt(l, t);
  const before = keys.findLast((k) => keyTime(l, k) < t - 1 / 60);
  const after = keys.find((k) => keyTime(l, k) > t + 1 / 60);
  function transform(patch: Partial<Transform>) {
    actions.update(changeTransform(l, t, patch), t, Object.keys(patch)[0] + ":" + t);
  }
  function slider(k: keyof Transform | "volume", name: string, min = 0, max = 1) {
    const value = k === "volume" ? l.volume : pose[k];
    return (
      <label>
        {name} · {k === "rotation" ? Math.round(value) + "°" : Math.round(value * 100) + "%"}
        <input
          aria-label={name}
          type="range"
          min={min}
          max={max}
          step={k === "rotation" ? 1 : 0.01}
          value={value}
          onChange={(e) => (k === "volume" ? patch({ volume: +e.target.value }) : transform({ [k]: +e.target.value }))}
        />
      </label>
    );
  }
  return (
    <>
      <h2>
        {l.adjustment
          ? "Adjustment"
          : l.audioOnly
            ? "Audio"
            : l.graphic
              ? l.graphic.kind === "text"
                ? "Text"
                : "Shape"
              : l.image
                ? "Image"
                : "Video"}{" "}
        layer {index + 1}
      </h2>
      {l.adjustment && (
        <>
          <label>
            Color preset
            <select value={l.adjustment} onChange={(e) => patch({ adjustment: e.target.value })}>
              {Object.keys(looks).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          <small>Grades the main track across cuts. Overlay layers keep their colors.</small>
        </>
      )}
      {!l.adjustment && <small>{l.graphic ? graphicName(l.graphic) : l.file.name}</small>}
      {!l.adjustment && !l.audioOnly && (
        <>
          {l.graphic && <GraphicEditor l={l} actions={actions} />}
          <AnimationControls l={l} actions={actions} />
          <div className="key-tools">
            <div className="key-nav">
              <button
                aria-label="Previous keyframe"
                disabled={!before}
                onClick={() => before && actions.select(l.id, keyTime(l, before))}
              >
                ‹
              </button>
              <button
                className="key-toggle"
                aria-pressed={!!current}
                title="Toggle keyframe"
                onClick={() => actions.update(toggleKey(l, t), t)}
              >
                {current ? "◆ Remove key" : "◇ Add key"}
              </button>
              <button
                aria-label="Next keyframe"
                disabled={!after}
                onClick={() => after && actions.select(l.id, keyTime(l, after))}
              >
                ›
              </button>
            </div>
            <small>
              {keys.length
                ? keys.length + " keyframe" + (keys.length === 1 ? "" : "s") + " · " + clock(t)
                : "Add a key, move the playhead, then adjust the layer."}
            </small>
            {!!l.keys?.length && (
              <label>
                Ease to next key
                <select
                  disabled={!current}
                  value={current?.ease ?? before?.ease ?? "linear"}
                  onChange={(e) =>
                    actions.update(
                      {
                        ...l,
                        keys: l.keys!.map((k) =>
                          k === current ? { ...k, ease: e.target.value as Keyframe["ease"] } : k,
                        ),
                      },
                      t,
                    )
                  }
                >
                  {Object.entries(easing).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {current?.ease === "bezier" && (
              <>
                <svg viewBox="0 0 110 110" width="100%" height="105" aria-label="Timing curve">
                  <path d="M5 105 L105 5" stroke="currentColor" opacity=".25" />
                  <path
                    d={
                      "M5 105 C" +
                      (current.curve ?? defaultCurve).map((v, i) => 5 + 100 * (i % 2 ? 1 - v : v)).join(" ") +
                      " 105 5"
                    }
                    fill="none"
                    stroke="var(--hot)"
                    strokeWidth="3"
                  />
                </svg>
                <div className="pair">
                  {(current.curve ?? defaultCurve).map((v, i) => (
                    <label key={i}>
                      {["X1", "Y1", "X2", "Y2"][i]} · {v.toFixed(2)}
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step=".01"
                        value={v}
                        onChange={(e) => {
                          const curve = [...(current.curve ?? defaultCurve)];
                          curve[i] = +e.target.value;
                          patch({ keys: l.keys!.map((k) => (k === current ? { ...k, curve } : k)) });
                        }}
                      />
                    </label>
                  ))}
                </div>
              </>
            )}
            {!!l.keys?.length && <small>Changes at the playhead add or update a key automatically.</small>}
          </div>
          {slider("x", "Horizontal", -1, 2)}
          {slider("y", "Vertical", -1, 2)}
          {slider("scale", "Layer size", 0.05, 3)}
          {slider("rotation", "Rotation", -720, 720)}
          {slider("opacity", "Layer opacity")}
          <div className="pair">
            <button onClick={() => transform({ scale: 1, x: 0.5, y: 0.5 })}>Fit frame</button>
            <button onClick={() => transform({ scale: 0.32, x: 0.8, y: 0.2 })}>Corner</button>
          </div>
          {!!l.keys?.length && (
            <button onClick={() => actions.update({ ...l, ...pose, keys: undefined }, t)}>Clear keyframes</button>
          )}
          <h3>Mask &amp; chroma key</h3>
          <label>
            Mask
            <select
              value={l.mask ?? ""}
              onChange={(e) => patch({ mask: (e.target.value as MediaLayer["mask"]) || undefined })}
            >
              <option value="">None</option>
              <option value="ellipse">Ellipse</option>
              <option value="diamond">Diamond</option>
              <option value="inset">Inset rectangle</option>
            </select>
          </label>
          <button
            aria-pressed={!!l.chroma}
            onClick={() => patch({ chroma: l.chroma ? undefined : { color: "#00ff00", tolerance: 125, softness: 45 } })}
          >
            {l.chroma ? "Remove chroma key" : "Green screen"}
          </button>
          {l.chroma && (
            <>
              <label>
                Key color
                <input
                  type="color"
                  value={l.chroma.color}
                  onChange={(e) => patch({ chroma: { ...l.chroma!, color: e.target.value } })}
                />
              </label>
              {(["tolerance", "softness"] as const).map((k) => (
                <label key={k}>
                  {k === "tolerance" ? "Tolerance" : "Softness"} · {l.chroma![k]}
                  <input
                    type="range"
                    min="1"
                    max={k === "tolerance" ? 360 : 150}
                    value={l.chroma![k]}
                    onChange={(e) => patch({ chroma: { ...l.chroma!, [k]: +e.target.value } })}
                  />
                </label>
              ))}
            </>
          )}
          <h3>Motion tracking</h3>
          <small>
            Center the layer on a distinct feature in the main video. Track up to 5 seconds from here, replacing keys in
            that range.
          </small>
          <button onClick={() => actions.track(l)}>Track motion forward</button>
        </>
      )}
      <h3>Timing &amp; order</h3>

      <div className="pair">
        <button disabled={index === count - 1} onClick={() => actions.reorder(l.id, 1)}>
          ↑ Forward
        </button>
        <button disabled={!index} onClick={() => actions.reorder(l.id, -1)}>
          ↓ Back
        </button>
      </div>
      <div className="pair">
        <NumberBox name="Start (s)" value={l.at} apply={(at) => actions.update({ ...l, at }, at)} />
        <NumberBox
          name="Length (s)"
          value={duration(l)}
          apply={(n) => actions.update(adjustLayer(l, "right", n - duration(l)), l.at)}
        />
      </div>
      {!l.image && (
        <div className="pair">
          <NumberBox name="Source in" value={l.start} apply={(n) => patch({ start: Math.min(n, l.end - 0.1) })} />
          <NumberBox
            name="Source out"
            value={l.end}
            apply={(n) => patch({ end: Math.min(l.length, Math.max(n, l.start + 0.1)) })}
          />
        </div>
      )}
      {!l.image && (
        <>
          <h3>Layer audio</h3>
          <button onClick={() => patch({ muted: !l.muted })}>{l.muted ? "Unmute layer" : "Mute layer"}</button>
          {slider("volume", "Layer volume")}
          <ChannelTools channel={l} patch={patch} />
          <button aria-pressed={l.duckMusic !== false} onClick={() => patch({ duckMusic: l.duckMusic === false })}>
            {l.duckMusic === false ? "Enable music ducking" : "Ducks music"}
          </button>
        </>
      )}
    </>
  );
}

// Edits redraw the layer's PNG; one gesture per field keeps undo steps sensible.
function GraphicEditor({ l, actions }: { l: MediaLayer; actions: LayerActions }) {
  const g = l.graphic!;
  const [text, setText] = useState(g.text);
  const pending = useRef(0);
  function set(patch: Partial<Graphic>) {
    const id = ++pending.current;
    restyle(l, { ...g, ...patch })
      .then((next) => {
        if (id === pending.current) actions.update(next, undefined, "graphic:" + Object.keys(patch)[0]);
      })
      .catch((e) => actions.fail(String(e)));
  }
  if (g.kind === "shape")
    return (
      <label>
        Shape color
        <input type="color" value={g.color} onChange={(e) => set({ color: e.target.value })} />
      </label>
    );
  return (
    <>
      <textarea
        aria-label="Layer text"
        rows={2}
        maxLength={240}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          set({ text: e.target.value });
        }}
      />
      <label>
        Typeface
        <select value={g.font} onChange={(e) => set({ font: e.target.value })}>
          {Object.entries(fonts).map(([label, value]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div className="pair">
        <label>
          Text
          <input type="color" value={g.color} onChange={(e) => set({ color: e.target.value })} />
        </label>
        <label>
          Outline
          <input type="color" value={g.outlineColor} onChange={(e) => set({ outlineColor: e.target.value })} />
        </label>
      </div>
      <label>
        Outline width · {Math.round(g.outline * 100)}
        <input
          type="range"
          min="0"
          max="0.25"
          step=".01"
          value={g.outline}
          onChange={(e) => set({ outline: +e.target.value })}
        />
      </label>
      <div className="pair">
        <button aria-pressed={g.shadow} onClick={() => set({ shadow: !g.shadow })}>
          Shadow
        </button>
        <button
          aria-pressed={!!g.background}
          onClick={() => set({ background: g.background ? undefined : "#000000b3" })}
        >
          Background
        </button>
      </div>
      {g.background && (
        <label>
          Background color
          <input
            type="color"
            value={g.background.slice(0, 7)}
            onChange={(e) => set({ background: e.target.value + "b3" })}
          />
        </label>
      )}
      <div className="pair" role="group" aria-label="Alignment">
        {(["left", "center", "right"] as const).map((a) => (
          <button key={a} aria-pressed={g.align === a} onClick={() => set({ align: a })}>
            {a[0].toUpperCase() + a.slice(1)}
          </button>
        ))}
      </div>
    </>
  );
}
