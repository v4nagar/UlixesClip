"use client";

import { useState } from "react";

export interface PanelRect { x: number; y: number; width: number; height: number }
export interface SplitLayout { mode: "stacked" | "side_by_side"; panels: PanelRect[] }
const halves = (): PanelRect[] => [{ x: 0, y: 0, width: 0.5, height: 1 }, { x: 0.5, y: 0, width: 0.5, height: 1 }];
const COLORS = ["#38bdf8", "#fbbf24"];

export default function LayoutPanel({ layout, source, startUs, disabled, push }: {
  layout?: SplitLayout;
  source: { width: number; height: number; proxy: { url: string } | null };
  startUs: number;
  disabled: boolean;
  push: (type: string, payload: Record<string, unknown>, label: string) => void;
}) {
  const [mode, setMode] = useState<"single" | SplitLayout["mode"]>(layout?.mode ?? "single");
  const [panels, setPanels] = useState<PanelRect[]>(() => layout?.panels.map((p) => ({ ...p })) ?? halves());
  const draft = mode === "single" ? null : { mode, panels };
  const dirty = JSON.stringify(draft) !== JSON.stringify(layout ?? null);
  const update = (index: number, field: keyof PanelRect, percent: number) => {
    if (!Number.isFinite(percent)) return;
    setPanels((old) => old.map((p, i) => {
      if (i !== index) return p;
      const next = { ...p, [field]: Math.max(field === "width" || field === "height" ? 0.01 : 0, Math.min(1, percent / 100)) };
      next.x = Math.min(next.x, 1 - next.width);
      next.y = Math.min(next.y, 1 - next.height);
      return next;
    }));
  };
  return <section className="card stack">
    <h2>Layout</h2>
    <p className="sub">Show two regions of this source at the same time. Framing stays fixed across the clip; position the rectangles over each speaker, or over a shared screen and face.</p>
    <label>Arrangement<select disabled={disabled} value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
      <option value="single">Single view</option><option value="stacked">Top and bottom</option><option value="side_by_side">Side by side</option>
    </select></label>
    {mode !== "single" && <>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button type="button" className="btn small" disabled={disabled} onClick={() => setPanels(halves())}>Left / right speakers</button>
        <button type="button" className="btn small" disabled={disabled} onClick={() => setPanels([{ x: 0, y: 0, width: 1, height: 1 }, { x: 0.65, y: 0.55, width: 0.35, height: 0.45 }])}>Full screen + face</button>
        <button type="button" className="btn small" disabled={disabled} onClick={() => setPanels((p) => [p[1]!, p[0]!])}>Swap panels</button>
      </div>
      {source.proxy && <div className="crop-stage" style={{ aspectRatio: `${source.width} / ${source.height}` }}>
        <video src={`${source.proxy.url}#t=${startUs / 1e6}`} muted controls playsInline preload="metadata" aria-label="Source for split-screen framing" />
        {panels.map((p, i) => <div key={i} aria-hidden style={{ position: "absolute", pointerEvents: "none", boxSizing: "border-box", border: `3px solid ${COLORS[i]}`, left: `${100 * p.x}%`, top: `${100 * p.y}%`, width: `${100 * p.width}%`, height: `${100 * p.height}%` }}><span style={{ background: COLORS[i], color: "#111", padding: "2px 6px" }}>{i + 1}</span></div>)}
      </div>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: 12 }}>
        {panels.map((p, i) => <fieldset key={i} disabled={disabled} className="stack" style={{ minWidth: 0, borderColor: COLORS[i] }}>
          <legend>Panel {i + 1} · {mode === "stacked" ? (i === 0 ? "top" : "bottom") : (i === 0 ? "left" : "right")}</legend>
          {(["x", "y", "width", "height"] as const).map((field) => <label key={field} className="row" style={{ gap: 8 }}>
            <span style={{ minWidth: 80 }}>{({ x: "Left", y: "Top", width: "Width", height: "Height" })[field]} (%)</span>
            <input type="number" min={field === "width" || field === "height" ? 1 : 0} max={100} step="0.1" value={Number((p[field] * 100).toFixed(1))} onChange={(e) => update(i, field, e.target.valueAsNumber)} />
          </label>)}
        </fieldset>)}
      </div>
      <p className="sub">Each region fits inside an equal panel with black padding where needed. Captions cover the combined canvas. The existing single-view crop is kept for when you switch back.</p>
    </>}
    {dirty && <p className="sub" role="status">Layout changes are not saved. The main player shows the last rendered revision.</p>}
    <button type="button" className="btn primary" disabled={disabled || !dirty} onClick={() => push("layout.set", { layout: draft }, mode === "single" ? "Single-view layout" : `Split-screen: ${mode === "stacked" ? "top and bottom" : "side by side"}`)}>Save layout</button>
  </section>;
}
