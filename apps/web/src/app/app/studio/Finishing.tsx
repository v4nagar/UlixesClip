import { useEffect, useRef, useState } from "react";
import { type Draft, projectLength, clock } from "./sequence";
import { beats, decorate, parseCaptions, soundtrack } from "./decorations";
import { analyse, type Analysis } from "./audio";

export function FinishPreview({ draft, time }: { draft: Draft; time: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [audio, setAudio] = useState<Analysis>();
  useEffect(() => {
    let active = true;
    setAudio(undefined);
    soundtrack(draft)
      .then((a) => {
        if (active) setAudio(a);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [draft.music, draft.visualizer]);
  useEffect(() => {
    const canvas = ref.current!,
      base = canvas.parentElement!.querySelector("canvas")!;
    if (canvas.width !== base.width || canvas.height !== base.height) {
      canvas.width = base.width;
      canvas.height = base.height;
    }
    const g = canvas.getContext("2d")!;
    g.clearRect(0, 0, canvas.width, canvas.height);
    decorate(g, draft, time, audio);
  }, [time, draft, audio]);
  return <canvas ref={ref} style={{ position: "absolute", inset: 0, pointerEvents: "none" }} />;
}

export function Finishing({
  d,
  time,
  patch,
  fail,
}: {
  d: Draft;
  time: number;
  patch: (p: Partial<Draft>) => void;
  fail: (s: string) => void;
}) {
  const [text, setText] = useState("");
  const m = d.watermark;
  const cues = d.captions ?? [];
  return (
    <>
      <details className="drawer">
        <summary>Subtitles · {cues.length}</summary>
        <label>
          Import SRT or WebVTT
          <input
            type="file"
            accept=".srt,.vtt"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              try {
                patch({ captions: parseCaptions(await file.text()) });
              } catch (err) {
                fail(String(err));
              }
            }}
          />
        </label>
        <label>
          Highlight
          <select
            value={d.captionStyle ?? "karaoke"}
            onChange={(e) => patch({ captionStyle: e.target.value as Draft["captionStyle"] })}
          >
            <option value="karaoke">Karaoke</option>
            <option value="pulse">Pulse</option>
            <option value="box">Purple box</option>
          </select>
        </label>
        <small>Word timing is evenly spaced within each cue. Import replaces current subtitles.</small>
        <input
          placeholder="Subtitle text"
          aria-label="Subtitle text"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button
          disabled={!text.trim() || time >= projectLength(d)}
          onClick={() => {
            patch({
              captions: [...cues, { start: time, end: Math.min(projectLength(d), time + 3), text: text.trim() }].sort(
                (a, b) => a.start - b.start,
              ),
            });
            setText("");
          }}
        >
          Add at playhead
        </button>
        <div className="cue-list">
          {cues.map((c, i) => (
            <div key={i}>
              <small>
                {clock(c.start)} – {clock(c.end)}
              </small>
              <input
                aria-label={"Caption " + (i + 1)}
                value={c.text}
                onChange={(e) => patch({ captions: cues.map((v) => (v === c ? { ...v, text: e.target.value } : v)) })}
              />
              <div className="pair">
                {(["start", "end"] as const).map((k) => (
                  <label key={k}>
                    {k}
                    <input
                      type="number"
                      min={0}
                      step=".01"
                      key={k + c[k]}
                      defaultValue={c[k]}
                      onBlur={(e) => {
                        const n = e.target.valueAsNumber;
                        if (n >= 0 && (k === "start" ? n < c.end : n > c.start))
                          patch({ captions: cues.map((v) => (v === c ? { ...v, [k]: n } : v)) });
                        else e.target.value = String(c[k]);
                      }}
                    />
                  </label>
                ))}
              </div>
              <button onClick={() => patch({ captions: cues.filter((v) => v !== c) })}>Remove cue</button>
            </div>
          ))}
        </div>
      </details>
      <details className="drawer">
        <summary>Watermark</summary>
        <button
          onClick={() =>
            patch({
              watermark: m ? undefined : { text: d.name, x: 1, y: 0, color: "#ffffff", size: 0.04, opacity: 0.72 },
            })
          }
        >
          {m ? "Remove watermark" : "Add watermark"}
        </button>
        {m && (
          <>
            <input
              aria-label="Watermark text"
              value={m.text}
              onChange={(e) => patch({ watermark: { ...m, text: e.target.value } })}
            />
            <input
              aria-label="Watermark color"
              type="color"
              value={m.color}
              onChange={(e) => patch({ watermark: { ...m, color: e.target.value } })}
            />
            {(["opacity", "size", "x", "y"] as const).map((k) => (
              <label key={k}>
                {{ opacity: "Opacity", size: "Size", x: "Horizontal", y: "Vertical" }[k]}
                <input
                  type="range"
                  min={k === "size" ? 0.01 : 0}
                  max={k === "size" ? 0.16 : 1}
                  step=".01"
                  value={m[k]}
                  onChange={(e) => patch({ watermark: { ...m, [k]: +e.target.value } })}
                />
              </label>
            ))}
          </>
        )}
      </details>
      {d.music && (
        <details className="drawer">
          <summary>Music &amp; beats</summary>
          <label>
            Visualizer
            <select
              value={d.visualizer ?? ""}
              onChange={(e) => patch({ visualizer: (e.target.value as Draft["visualizer"]) || undefined })}
            >
              <option value="">Off</option>
              <option value="bars">Level bars</option>
              <option value="line">Wave line</option>
            </select>
          </label>
          <button
            onClick={async () => {
              const a = await analyse(d.music!);
              const hits = a && beats(a, projectLength(d));
              if (!hits?.length) return fail("No clear beats found.");
              patch({ markers: [...new Set([...(d.markers ?? []), ...hits])].sort((a, b) => a - b) });
            }}
          >
            Add beat markers
          </button>
          <small>Enable snapping to align layers to detected beats.</small>
        </details>
      )}
    </>
  );
}
