import { useRef } from "react";
import { transitionLimit, type Span, type TransitionKind } from "./sequence";
import { effects } from "./transitions";

type Props = {
  spans: Span[];
  len: number;
  selected: number;
  select: (index: number) => void;
  update: (index: number, kind: TransitionKind | null, seconds: number, gesture?: string) => void;
  preview: (index: number) => void;
};

export function TransitionTrack({ spans, len, selected, select, update }: Props) {
  const drag = useRef<{ x: number; seconds: number; rate: number; id: string } | null>(null);
  if (spans.length < 2) return null;
  return (
    <div className="fx-lane" aria-label="Clip transitions">
      {spans.slice(0, -1).map((s, i) => {
        const active = !!s.outgoing;
        const label = active ? effects[s.shot.transition!.kind] + " · " + s.outgoing.toFixed(2) + "s" : "+";
        const title = "Transition between clips " + (i + 1) + " and " + (i + 2);
        return (
          <div
            key={s.shot.id}
            className="fx-join"
            data-open={i === selected}
            style={{ left: (s.right / len) * 100 + "%", width: (s.outgoing / len) * 100 + "%" }}
          >
            <button
              title={title}
              aria-label={title}
              aria-pressed={i === selected}
              className={active ? "fx-on" : "fx-off"}
              onClick={() => select(i)}
            >
              {label}
            </button>
            {active &&
              ([-1, 1] as const).map((side) => (
                <span
                  className="fx-edge"
                  data-side={side}
                  key={side}
                  title="Drag to change duration"
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    const width = e.currentTarget.parentElement!.parentElement!.getBoundingClientRect().width;
                    drag.current = {
                      x: e.clientX,
                      seconds: s.outgoing,
                      rate: (side * 2 * len) / width,
                      id: crypto.randomUUID(),
                    };
                    select(i);
                  }}
                  onPointerMove={(e) => {
                    const d = drag.current;
                    if (!d) return;
                    update(i, s.shot.transition!.kind, d.seconds + (e.clientX - d.x) * d.rate, d.id);
                  }}
                  onLostPointerCapture={() => (drag.current = null)}
                />
              ))}
          </div>
        );
      })}
    </div>
  );
}

export function TransitionEditor({ spans, selected: i, select, update, preview }: Props) {
  if (i < 0 || !spans[i + 1]) return null;
  const s = spans[i],
    limit = transitionLimit(s.shot, spans[i + 1].shot);
  const kind = s.outgoing ? s.shot.transition?.kind : undefined;
  const seconds = s.outgoing || Math.min(0.5, limit);
  return (
    <div className="fx-editor">
      <div className="tools">
        <strong>
          Transition · {i + 1} → {i + 2}
        </strong>
        {Object.entries(effects).map(([id, name]) => (
          <button
            key={id}
            aria-pressed={id === kind}
            disabled={!limit}
            onClick={() => update(i, id as TransitionKind, seconds)}
          >
            {name}
          </button>
        ))}
        <button disabled={!kind} onClick={() => update(i, null, 0)}>
          Remove
        </button>
        <button onClick={() => select(-1)}>Done</button>
      </div>
      {!limit ? (
        <small>Lengthen both clips to at least two frames to use a transition.</small>
      ) : kind ? (
        <div className="tools">
          <label>
            Duration · {seconds.toFixed(2)}s
            <input
              aria-label="Transition duration"
              type="range"
              min={1}
              max={Math.round(limit * 30)}
              step={1}
              value={Math.round(seconds * 30)}
              onChange={(e) => update(i, kind, +e.target.value / 30, "duration")}
            />
          </label>
          <button onClick={() => preview(i)}>▶ Preview cut</button>
          <small>Drag the edges below to adjust the overlap. Maximum {limit.toFixed(2)}s.</small>
        </div>
      ) : (
        <small>Choose an effect. The clips overlap and their audio crossfades.</small>
      )}
    </div>
  );
}
