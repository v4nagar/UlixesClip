import { useRef } from "react";
import type { LayerActions } from "./Layers";
import type { MediaLayer } from "./sequence";
import { FPS, motionRange, presets, setMotion, timing, type Preset, type Side } from "./layerMotion";

type Props = { l: MediaLayer; actions: LayerActions };
const sides = ["enter", "exit"] as const;
const label = (side: Side) => (side === "enter" ? "In" : "Out");
const name = (side: Side, kind: Preset) => presets[kind].replace("Slide ", side === "enter" ? "From " : "To ");

function bounds(l: MediaLayer, side: Side) {
  const size = timing(l);
  const other = side === "enter" ? "exit" : "enter";
  const limit = Math.max(1, size.frames - size[other]);
  return { limit, value: size[side], available: size.frames >= 2 || !l[other] };
}

export function AnimationControls({ l, actions }: Props) {
  return (
    <section className="layer-animations" aria-label="Layer animations">
      <h3>Animations</h3>
      {sides.map((side) => {
        const title = label(side);
        const motion = l[side];
        const { limit, value, available } = bounds(l, side);
        function update(
          kind?: Preset,
          count = value || Math.min(15, Math.ceil(timing(l).frames / 2)),
          gesture?: string,
        ) {
          const next = setMotion(l, side, kind, count);
          actions.update(next, kind ? motionRange(next, side).mid : undefined, gesture);
        }
        return (
          <div className="animation-setting" key={side} data-side={side}>
            <label className="animation-select">
              {title}
              <select
                aria-label={title + " animation"}
                disabled={!motion && !available}
                value={motion?.kind ?? ""}
                onChange={(e) => update((e.target.value || undefined) as Preset | undefined)}
              >
                <option value="">None</option>
                {(Object.keys(presets) as Preset[]).map((k) => (
                  <option key={k} value={k}>
                    {name(side, k)}
                  </option>
                ))}
              </select>
            </label>
            {motion && value > 0 && (
              <div className="animation-duration">
                <label>
                  {(value / FPS).toFixed(2)}s
                  <input
                    aria-label={title + " duration"}
                    type="range"
                    min={1}
                    max={limit}
                    step={1}
                    value={value}
                    onChange={(e) => update(motion.kind, Number(e.target.value), side + "-duration")}
                  />
                </label>
                <button
                  aria-label={"Preview " + title + " animation"}
                  title={"Preview " + title + " animation"}
                  onClick={() => {
                    const r = motionRange(l, side);
                    actions.preview(Math.max(0, r.start - 0.2), r.end + 0.2);
                  }}
                >
                  ▶
                </button>
              </div>
            )}
          </div>
        );
      })}
      {(l.enter || l.exit) && <small>Drag the colored bars below the layer to adjust timing.</small>}
    </section>
  );
}

export function AnimationLane({ l, actions, len }: { len: number } & Props) {
  const drag = useRef<{ l: MediaLayer; id: string; side: Side; x: number; rate: number; count: number } | null>(null);
  if (!l.enter && !l.exit) return null;
  return (
    <div className="animation-lane">
      {sides.map((side) => {
        const motion = l[side],
          r = motionRange(l, side);
        if (!motion || !r.size) return null;
        const title = label(side) + " · " + name(side, motion.kind) + " · " + r.size.toFixed(2) + "s";
        function update(count: number, base = l, gesture?: string) {
          const next = setMotion(base, side, motion!.kind, count);
          actions.update(next, motionRange(next, side).mid, gesture);
        }
        return (
          <button
            key={side}
            className="animation-bar"
            data-side={side}
            title={title}
            aria-label={"Adjust " + label(side) + " animation"}
            style={{ left: (r.start / len) * 100 + "%", width: (r.size / len) * 100 + "%" }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              const width = e.currentTarget.parentElement!.getBoundingClientRect().width;
              drag.current = {
                l,
                id: crypto.randomUUID(),
                side,
                x: e.clientX,
                rate: ((side === "enter" ? 1 : -1) * len * FPS) / width,
                count: timing(l)[side],
              };
              actions.select(l.id, r.mid);
            }}
            onPointerMove={(e) => {
              const d = drag.current;
              if (!d || d.side !== side) return;
              const count = Math.round(d.count + (e.clientX - d.x) * d.rate);
              if (count !== timing(l)[side]) update(count, d.l, d.id);
            }}
            onLostPointerCapture={() => (drag.current = null)}
            onClick={(e) => {
              if (!e.detail) actions.select(l.id, r.mid);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                e.stopPropagation();
                update(
                  timing(l)[side] +
                    (e.key === "ArrowRight" ? 1 : -1) * (side === "enter" ? 1 : -1) * (e.shiftKey ? 10 : 1),
                  l,
                  side + "-arrow",
                );
              } else if (e.key === "Delete" || e.key === "Backspace") {
                e.preventDefault();
                e.stopPropagation();
                actions.update(setMotion(l, side, undefined, 0), r.mid);
              }
            }}
          >
            <span>{title}</span>
          </button>
        );
      })}
    </div>
  );
}
