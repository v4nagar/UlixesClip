"use client";

import { useState } from "react";
import { contrast } from "@/lib/preferences";
import { type BrandStyle, CaptionSample, DEFAULT_BRAND, PresetLibrary } from "@/lib/presets";

function BrandFields({
  value,
  onChange,
  disabled,
}: {
  value: BrandStyle;
  onChange: (b: BrandStyle) => void;
  disabled: boolean;
}) {
  const [sample, setSample] = useState("Here’s the best part");
  const [aspect, setAspect] = useState<"9:16" | "1:1" | "16:9">("9:16");
  const [guides, setGuides] = useState(true);
  const [light, setLight] = useState(false);
  const c = value.caption;
  const ratio = contrast(c.fill, c.outline);
  const cramped =
    (aspect === "16:9" ? 1920 : 1080) - 2 * c.safe_margin_x_px < c.font_size_px * 4 ||
    (aspect === "9:16" ? 1920 : 1080) - c.safe_margin_y_px < c.font_size_px * 2.5;
  const setC = (p: Partial<BrandStyle["caption"]>) => onChange({ ...value, caption: { ...c, ...p } });
  const int = (s: string) => Math.round(Number(s));
  return (
    <div className="brand-edit">
      <div className="stack" style={{ gap: 12 }}>
        <label className="row" style={{ gap: 8 }}>
          <input
            type="checkbox"
            checked={value.captions_enabled}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, captions_enabled: e.target.checked })}
          />
          Captions on by default
        </label>
        <div className="style-grid">
          <label>
            <span className="sub">Font</span>
            <select value={c.font_asset_id} disabled>
              <option value="default-sans">Default sans (bundled)</option>
            </select>
          </label>
          <label>
            <span className="sub">Size (px)</span>
            <input
              type="number"
              min={12}
              max={300}
              value={c.font_size_px}
              disabled={disabled}
              onChange={(e) => setC({ font_size_px: int(e.target.value) })}
            />
          </label>
          <label>
            <span className="sub">Text colour</span>
            <input
              type="color"
              value={c.fill}
              disabled={disabled}
              onChange={(e) => setC({ fill: e.target.value.toUpperCase() })}
            />
          </label>
          <label>
            <span className="sub">Outline colour</span>
            <input
              type="color"
              value={c.outline}
              disabled={disabled}
              onChange={(e) => setC({ outline: e.target.value.toUpperCase() })}
            />
          </label>
          <label>
            <span className="sub">Side margin (px)</span>
            <input
              type="number"
              min={0}
              max={1000}
              value={c.safe_margin_x_px}
              disabled={disabled}
              onChange={(e) => setC({ safe_margin_x_px: int(e.target.value) })}
            />
          </label>
          <label>
            <span className="sub">Bottom margin (px)</span>
            <input
              type="number"
              min={0}
              max={1000}
              value={c.safe_margin_y_px}
              disabled={disabled}
              onChange={(e) => setC({ safe_margin_y_px: int(e.target.value) })}
            />
          </label>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn small"
            disabled={disabled}
            onClick={() => setC({ fill: c.outline, outline: c.fill })}
          >
            Swap colors
          </button>
          <button type="button" className="btn small" disabled={disabled} onClick={() => onChange(DEFAULT_BRAND)}>
            Reset style
          </button>
          <span className="sub">Text to outline contrast · {ratio.toFixed(1)}∶1</span>
        </div>
        {value.captions_enabled && ratio < 3 && (
          <div className="alert warn">Low contrast. Try a darker outline or a lighter fill.</div>
        )}
        {value.captions_enabled && cramped && (
          <div className="alert warn">
            The margins leave little room for captions at {aspect}. Reduce the margins or font size.
          </div>
        )}
        <label>
          Preview text
          <input maxLength={140} value={sample} onChange={(e) => setSample(e.target.value)} />
        </label>
        <div className="row">
          <select
            aria-label="Preview aspect ratio"
            style={{ width: "auto" }}
            value={aspect}
            onChange={(e) => setAspect(e.target.value as typeof aspect)}
          >
            <option>9:16</option>
            <option>1:1</option>
            <option>16:9</option>
          </select>
          <label className="row">
            <input type="checkbox" checked={guides} onChange={(e) => setGuides(e.target.checked)} />
            Margin guides
          </label>
          <label className="row">
            <input type="checkbox" checked={light} onChange={(e) => setLight(e.target.checked)} />
            Light background
          </label>
        </div>
        <small className="sub">Preview text, guides and background are for testing only.</small>
      </div>
      <CaptionSample
        style={c}
        enabled={value.captions_enabled}
        aspect={aspect}
        sample={sample}
        guides={guides}
        light={light}
      />
    </div>
  );
}

const problem = (b: BrandStyle): string | null => {
  const c = b.caption;
  if (!Number.isInteger(c.font_size_px) || c.font_size_px < 12 || c.font_size_px > 300)
    return "Caption size must be 12–300 px.";
  if ([c.safe_margin_x_px, c.safe_margin_y_px].some((n) => !Number.isInteger(n) || n < 0 || n > 1000))
    return "Margins must be 0–1000 px.";
  return null;
};

export default function BrandKitsPage() {
  return (
    <PresetLibrary<BrandStyle>
      path="/v1/brand-kits"
      field="style"
      title="Brand kits"
      noun="brand kit"
      intro="Caption styles to apply to new projects or to a clip in the editor. Clips and exports keep their original style when you edit a kit."
      initial={DEFAULT_BRAND}
      describe={(b) => (
        <span className="row" style={{ gap: 6, display: "inline-flex" }}>
          <span className="swatch" style={{ background: b.caption.fill }} />
          <span className="swatch" style={{ background: b.caption.outline }} />
          {b.caption.font_size_px}px · captions {b.captions_enabled ? "on" : "off"}
        </span>
      )}
      starters={[
        {
          name: "High impact",
          description: "Bold yellow with a deep outline",
          body: {
            captions_enabled: true,
            caption: { ...DEFAULT_BRAND.caption, fill: "#FFDD45", outline: "#181410", font_size_px: 84 },
          },
        },
        {
          name: "Studio mint",
          description: "Cool mint with a navy edge",
          body: {
            captions_enabled: true,
            caption: { ...DEFAULT_BRAND.caption, fill: "#98FFDE", outline: "#0B1834", font_size_px: 68 },
          },
        },
        {
          name: "Quiet lower third",
          description: "Compact white captions set lower",
          body: {
            captions_enabled: true,
            caption: { ...DEFAULT_BRAND.caption, font_size_px: 52, safe_margin_y_px: 120 },
          },
        },
      ]}
      Editor={BrandFields}
      validate={problem}
    />
  );
}
