"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, newKey } from "./api";
import { useSession } from "./session";

/** Recipes and Brand Kits share one model: a named series of immutable versions (API: /v1/recipes, /v1/brand-kits). */
export interface RecipeParams {
  language: "auto" | "en" | "hi";
  clip_min_s: number;
  clip_max_s: number;
  aspect: "9:16" | "1:1" | "16:9";
  max_clips?: number;
  prompt?: string;
}
export interface CaptionStyle {
  font_asset_id: "default-sans";
  font_size_px: number;
  fill: string;
  outline: string;
  safe_margin_x_px: number;
  safe_margin_y_px: number;
}
export interface BrandStyle {
  captions_enabled: boolean;
  caption: CaptionStyle;
}
export interface PresetItem<B> {
  id: string;
  series_id: string;
  name: string;
  version: number;
  created_at: string;
  created_by_email: string | null;
  archived: boolean;
  version_count?: number;
  params?: B;
  style?: B;
}
export interface PresetDetail<B> extends PresetItem<B> {
  latest: PresetItem<B>;
  versions: PresetItem<B>[];
  project_count: number;
}

export const DEFAULT_RECIPE: RecipeParams = { language: "en", clip_min_s: 30, clip_max_s: 60, aspect: "9:16", max_clips: 10 };
export const DEFAULT_BRAND: BrandStyle = {
  captions_enabled: true,
  caption: { font_asset_id: "default-sans", font_size_px: 64, fill: "#FFFFFF", outline: "#000000", safe_margin_x_px: 80, safe_margin_y_px: 240 },
};

export const bodyOf = <B,>(p: PresetItem<B>): B => (p.params ?? p.style)!;

export function describeRecipe(r: RecipeParams): string {
  const lang = { en: "English", hi: "Hindi/Hinglish", auto: "auto language" }[r.language];
  return `${r.aspect} · ${r.clip_min_s}–${r.clip_max_s}s · ${lang} · up to ${r.max_clips ?? 10} clips${r.prompt ? ` · focus: “${r.prompt}”` : ""}`;
}

/** Live (non-archived) presets for pickers. */
export function usePresetList<B>(path: "/v1/recipes" | "/v1/brand-kits") {
  const [items, setItems] = useState<PresetItem<B>[] | null>(null);
  useEffect(() => {
    api<{ items: PresetItem<B>[] }>("GET", path)
      .then((r) => setItems(r.items))
      .catch(() => setItems([]));
  }, [path]);
  return items;
}

interface Props<B> {
  path: "/v1/recipes" | "/v1/brand-kits";
  field: "params" | "style";
  title: string;
  noun: string;
  intro: string;
  initial: B;
  describe: (b: B) => React.ReactNode;
  Editor: (p: { value: B; onChange: (b: B) => void; disabled: boolean }) => React.ReactNode;
  validate?: (b: B) => string | null;
}

/** List / create / version / archive page shared by Recipes and Brand Kits. */
export function PresetLibrary<B>({ path, field, title, noun, intro, initial, describe, Editor, validate }: Props<B>) {
  const { canEdit } = useSession();
  const [archived, setArchived] = useState(false);
  const [items, setItems] = useState<PresetItem<B>[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ base?: PresetItem<B>; name: string; body: B } | null>(null);
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<PresetDetail<B> | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const r = await api<{ items: PresetItem<B>[] }>("GET", `${path}${archived ? "?archived=true" : ""}`);
      setItems(r.items);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : `Failed to load ${noun}s.`);
    }
  }, [path, archived, noun]);
  useEffect(() => {
    setItems(null);
    load();
  }, [load]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const problem = validate?.(editing.body);
    if (problem) return setError(problem);
    setSaving(true);
    setError(null);
    try {
      if (editing.base)
        await api("POST", `${path}/${editing.base.id}/versions`, { name: editing.name, base_version: editing.base.version, [field]: editing.body }, { "idempotency-key": newKey() });
      else await api("POST", path, { name: editing.name, [field]: editing.body }, { "idempotency-key": newKey() });
      setEditing(null);
      setHistory(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  async function toggleArchive(p: PresetItem<B>) {
    setError(null);
    try {
      await api("POST", `${path}/${p.id}/${p.archived ? "restore" : "archive"}`);
      setHistory(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed.");
    }
  }

  async function openHistory(p: PresetItem<B>) {
    try {
      setHistory(await api<PresetDetail<B>>("GET", `${path}/${p.id}`));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load history.");
    }
  }

  return (
    <div className="stack">
      <div className="topline">
        <div>
          <h1>{title}</h1>
          <p className="sub">{intro}</p>
        </div>
        {canEdit && !editing && (
          <button className="btn primary" onClick={() => (setHistory(null), setEditing({ name: "", body: initial }))}>
            New {noun}
          </button>
        )}
      </div>
      {!canEdit && <div className="alert info">Your role (viewer) can use but not change {noun}s.</div>}
      {error && (
        <div className="alert bad" role="alert">
          {error}
        </div>
      )}

      {editing && (
        <form className="card stack" onSubmit={save} aria-label={editing.base ? `New version of ${editing.base.name}` : `New ${noun}`}>
          <h2>{editing.base ? `Edit “${editing.base.name}” (saves version ${editing.base.version + 1})` : `New ${noun}`}</h2>
          {editing.base && <p className="sub">Projects that already used version {editing.base.version} keep it unchanged.</p>}
          <label>
            Name
            <input required maxLength={80} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          </label>
          <Editor value={editing.body} onChange={(b) => setEditing({ ...editing, body: b })} disabled={saving} />
          <div className="row">
            <button className="btn primary" disabled={saving || !editing.name.trim()}>
              {saving ? "Saving…" : editing.base ? "Save new version" : `Create ${noun}`}
            </button>
            <button type="button" className="btn" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="tabs" role="tablist" style={{ maxWidth: 320 }}>
        <button className="btn" role="tab" aria-selected={!archived} onClick={() => setArchived(false)}>
          Active
        </button>
        <button className="btn" role="tab" aria-selected={archived} onClick={() => setArchived(true)}>
          Archived
        </button>
      </div>

      <div className="card" style={{ padding: 0 }}>
        {items === null ? (
          <p className="sub" style={{ padding: 16 }}>
            Loading…
          </p>
        ) : items.length === 0 ? (
          <div className="empty">{archived ? `No archived ${noun}s.` : `No ${noun}s yet.`}</div>
        ) : (
          <ul className="preset-list">
            {items.map((p) => (
              <li key={p.series_id}>
                <div className="preset-main">
                  <strong>{p.name}</strong> <span className="badge">v{p.version}</span>
                  <div className="sub">{describe(bodyOf(p))}</div>
                  <div className="sub" style={{ fontSize: "0.8rem" }}>
                    {p.version_count} version{p.version_count === 1 ? "" : "s"} · updated {new Date(p.created_at).toLocaleString()}
                    {p.created_by_email ? ` by ${p.created_by_email}` : ""}
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn small" onClick={() => openHistory(p)}>
                    History
                  </button>
                  {canEdit && !p.archived && (
                    <button className="btn small" onClick={() => (setHistory(null), setEditing({ base: p, name: p.name, body: bodyOf(p) }))}>
                      Edit
                    </button>
                  )}
                  {canEdit && (
                    <button className="btn small" onClick={() => toggleArchive(p)}>
                      {p.archived ? "Restore" : "Archive"}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {history && (
        <section className="card stack" aria-label={`${history.name} history`}>
          <div className="topline" style={{ marginBottom: 0 }}>
            <h2>History: {history.latest.name}</h2>
            <button className="btn small" onClick={() => setHistory(null)}>
              Close
            </button>
          </div>
          <p className="sub">
            Used by {history.project_count} project{history.project_count === 1 ? "" : "s"}. Each project keeps the exact version it was created with.
          </p>
          <ol className="revisions">
            {history.versions.map((v) => (
              <li key={v.id} className={v.version === history.latest.version ? "current" : undefined}>
                <span className="badge">v{v.version}</span> {v.name} · <span className="sub">{describe(bodyOf(v))}</span>
                <span className="sub" style={{ fontSize: "0.8rem" }}>
                  {new Date(v.created_at).toLocaleString()}
                  {v.created_by_email ? ` · ${v.created_by_email}` : ""}
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

/** Caption appearance sample; scaled from the 1080-wide canvas. */
export function CaptionSample({ style, enabled = true }: { style: CaptionStyle; enabled?: boolean }) {
  const scale = 0.3;
  return (
    <div className="caption-sample" aria-label="Caption preview" style={{ aspectRatio: "9 / 16" }}>
      {enabled ? (
        <span
          style={{
            position: "absolute",
            left: style.safe_margin_x_px * scale,
            right: style.safe_margin_x_px * scale,
            bottom: style.safe_margin_y_px * scale,
            textAlign: "center",
            fontWeight: 800,
            fontSize: Math.max(6, style.font_size_px * scale),
            color: style.fill,
            WebkitTextStroke: `${Math.max(0.5, style.font_size_px * scale * 0.06)}px ${style.outline}`,
            lineHeight: 1.15,
          }}
        >
          This is how captions look
        </span>
      ) : (
        <span className="sub" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "#bbb" }}>
          Captions off
        </span>
      )}
    </div>
  );
}
