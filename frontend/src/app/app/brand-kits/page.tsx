"use client";

import { type BrandStyle, CaptionSample, DEFAULT_BRAND, PresetLibrary } from "@/lib/presets";

function BrandFields({ value, onChange, disabled }: { value: BrandStyle; onChange: (b: BrandStyle) => void; disabled: boolean }) {
  const c = value.caption;
  const setC = (p: Partial<BrandStyle["caption"]>) => onChange({ ...value, caption: { ...c, ...p } });
  const int = (s: string) => Math.round(Number(s));
  return (
    <div className="brand-edit">
      <div className="stack" style={{ gap: 12 }}>
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={value.captions_enabled} disabled={disabled} onChange={(e) => onChange({ ...value, captions_enabled: e.target.checked })} />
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
            <input type="number" min={12} max={300} value={c.font_size_px} disabled={disabled} onChange={(e) => setC({ font_size_px: int(e.target.value) })} />
          </label>
          <label>
            <span className="sub">Text colour</span>
            <input type="color" value={c.fill} disabled={disabled} onChange={(e) => setC({ fill: e.target.value.toUpperCase() })} />
          </label>
          <label>
            <span className="sub">Outline colour</span>
            <input type="color" value={c.outline} disabled={disabled} onChange={(e) => setC({ outline: e.target.value.toUpperCase() })} />
          </label>
          <label>
            <span className="sub">Side margin (px)</span>
            <input type="number" min={0} max={1000} value={c.safe_margin_x_px} disabled={disabled} onChange={(e) => setC({ safe_margin_x_px: int(e.target.value) })} />
          </label>
          <label>
            <span className="sub">Bottom margin (px)</span>
            <input type="number" min={0} max={1000} value={c.safe_margin_y_px} disabled={disabled} onChange={(e) => setC({ safe_margin_y_px: int(e.target.value) })} />
          </label>
        </div>
        <p className="sub" style={{ margin: 0 }}>
          Sizes are in pixels of a 1080-wide frame. Custom font uploads and logos are not available yet.
        </p>
      </div>
      <CaptionSample style={c} enabled={value.captions_enabled} />
    </div>
  );
}

const problem = (b: BrandStyle): string | null => {
  const c = b.caption;
  if (!Number.isInteger(c.font_size_px) || c.font_size_px < 12 || c.font_size_px > 300) return "Caption size must be 12–300 px.";
  if ([c.safe_margin_x_px, c.safe_margin_y_px].some((n) => !Number.isInteger(n) || n < 0 || n > 1000)) return "Margins must be 0–1000 px.";
  return null;
};

export default function BrandKitsPage() {
  return (
    <PresetLibrary<BrandStyle>
      path="/v1/brand-kits"
      field="style"
      title="Brand kits"
      noun="brand kit"
      intro="Caption styles to apply to new projects or to a clip in the editor. Editing a kit saves a new version; clips and exports already made keep their style."
      initial={DEFAULT_BRAND}
      describe={(b) => (
        <span className="row" style={{ gap: 6, display: "inline-flex" }}>
          <span className="swatch" style={{ background: b.caption.fill }} />
          <span className="swatch" style={{ background: b.caption.outline }} />
          {b.caption.font_size_px}px · captions {b.captions_enabled ? "on" : "off"}
        </span>
      )}
      Editor={BrandFields}
      validate={problem}
    />
  );
}
