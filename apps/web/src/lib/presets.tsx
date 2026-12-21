"use client";

import { readPreferences, savePreferences } from "./preferences";
import { useCallback, useEffect, useRef, useState } from "react";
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

export const DEFAULT_RECIPE: RecipeParams = {
  language: "en",
  clip_min_s: 30,
  clip_max_s: 60,
  aspect: "9:16",
  max_clips: 10,
};
export const DEFAULT_BRAND: BrandStyle = {
  captions_enabled: true,
  caption: {
    font_asset_id: "default-sans",
    font_size_px: 64,
    fill: "#FFFFFF",
    outline: "#000000",
    safe_margin_x_px: 80,
    safe_margin_y_px: 240,
  },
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
  starters?: { name: string; description: string; body: B }[];
  describe: (b: B) => React.ReactNode;
  Editor: (p: { value: B; onChange: (b: B) => void; disabled: boolean }) => React.ReactNode;
  validate?: (b: B) => string | null;
}

/** List / create / version / archive page shared by Recipes and Brand Kits. */
export function PresetLibrary<B>({
  path,
  field,
  title,
  noun,
  intro,
  initial,
  starters,
  describe,
  Editor,
  validate,
}: Props<B>) {
  const { canEdit, me, org } = useSession();
  const scope = me.user.id + ":" + org.id;
  const starKey = "library:" + scope + ":" + field;
  const [preferred, setPreferred] = useState(() => readPreferences(scope)[field]);
  const [stars, setStars] = useState<string[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(starKey) ?? "[]");
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  });
  const [onlyStars, setOnlyStars] = useState(false);
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState("recent");
  const editorRef = useRef<HTMLFormElement>(null);
  const historyRef = useRef<HTMLElement>(null);
  const request = useRef(0);
  function favorite(id: string) {
    const next = stars.includes(id) ? stars.filter((v) => v !== id) : [...stars, id];
    try {
      localStorage.setItem(starKey, JSON.stringify(next));
      setStars(next);
    } catch {
      setError("Cannot save favorites in this browser.");
    }
  }
  function prefer(id: string) {
    try {
      setPreferred(savePreferences(scope, { [field]: preferred === id ? "" : id })[field]);
    } catch {
      setError("Cannot save preferences in this browser.");
    }
  }
  const [archived, setArchived] = useState(false);
  const [items, setItems] = useState<PresetItem<B>[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ base?: PresetItem<B>; name: string; body: B } | null>(null);
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<PresetDetail<B> | null>(null);

  const matches = items
    ?.filter(
      (p) =>
        (!onlyStars || stars.includes(p.series_id)) &&
        [p.name, p.created_by_email, p.params ? describe(p.params) : JSON.stringify(bodyOf(p))]
          .join(" ")
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
    )
    .sort((a, b) =>
      order === "name"
        ? a.name.localeCompare(b.name)
        : order === "versions"
          ? b.version - a.version
          : Date.parse(b.created_at) - Date.parse(a.created_at),
    );
  useEffect(() => {
    if (editing) editorRef.current?.scrollIntoView({ block: "nearest" });
  }, [!!editing]);
  useEffect(() => {
    if (history) historyRef.current?.scrollIntoView({ block: "nearest" });
  }, [history]);
  const load = useCallback(async () => {
    const seq = ++request.current;
    setError(null);
    try {
      const r = await api<{ items: PresetItem<B>[] }>("GET", `${path}${archived ? "?archived=true" : ""}`);
      if (seq === request.current) setItems(r.items);
    } catch (e) {
      if (seq === request.current) setError(e instanceof ApiError ? e.message : `Failed to load ${noun}s.`);
    }
  }, [path, archived, noun]);
  useEffect(() => {
    setHistory(null);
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
        await api(
          "POST",
          `${path}/${editing.base.id}/versions`,
          { name: editing.name, base_version: editing.base.version, [field]: editing.body },
          { "idempotency-key": newKey() },
        );
      else await api("POST", path, { name: editing.name, [field]: editing.body }, { "idempotency-key": newKey() });
      setEditing(null);
      setHistory(null);
      setQuery("");
      setOnlyStars(false);
      setOrder("recent");
      if (archived) setArchived(false);
      else await load();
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
    const seq = request.current;
    try {
      const detail = await api<PresetDetail<B>>("GET", `${path}/${p.id}`);
      if (seq === request.current) setHistory(detail);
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
      {canEdit && !editing && (
        <small className="sub">Favorites and defaults are personal to this browser and workspace.</small>
      )}
      {!canEdit && <div className="alert info">Your role (viewer) can use but not change {noun}s.</div>}
      {error && (
        <div className="alert bad" role="alert">
          {error}
        </div>
      )}

      {canEdit && !editing && !archived && starters && (
        <section aria-label="Starter templates">
          <h2>Start from a template</h2>
          <div className="grid2">
            {starters.map((s) => (
              <button
                className="card preset-starter"
                key={s.name}
                onClick={() => {
                  setError(null);
                  setHistory(null);
                  setEditing({ name: s.name, body: s.body });
                }}
              >
                <strong>
                  {s.name} <span aria-hidden="true">↗</span>
                </strong>
                <span className="sub">{s.description}</span>
                {field === "style" && describe(s.body)}
              </button>
            ))}
          </div>
        </section>
      )}
      {editing && (
        <form
          ref={editorRef}
          className="card stack"
          onSubmit={save}
          aria-label={editing.base ? `New version of ${editing.base.name}` : `New ${noun}`}
        >
          <h2>
            {editing.base ? `Edit “${editing.base.name}” (saves version ${editing.base.version + 1})` : `New ${noun}`}
          </h2>
          {editing.base && (
            <p className="sub">Projects that already used version {editing.base.version} keep it unchanged.</p>
          )}
          <label>
            Name
            <input
              required
              maxLength={80}
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            />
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

      <div className="row">
        <div className="tabs" role="tablist" style={{ marginBottom: 0 }}>
          <button className="btn" role="tab" aria-selected={!archived} onClick={() => setArchived(false)}>
            Active
          </button>
          <button className="btn" role="tab" aria-selected={archived} onClick={() => setArchived(true)}>
            Archived
          </button>
        </div>
        <input
          type="search"
          aria-label={"Search " + title}
          placeholder="Search name, creator or settings"
          value={query}
          style={{ flex: "1 1 210px" }}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="Sort presets"
          style={{ width: "auto" }}
          value={order}
          onChange={(e) => setOrder(e.target.value)}
        >
          <option value="recent">Latest first</option>
          <option value="name">Name A–Z</option>
          <option value="versions">Most versions</option>
        </select>
        <button className="btn" aria-pressed={onlyStars} onClick={() => setOnlyStars(!onlyStars)}>
          {onlyStars ? "★" : "☆"} Favorites
        </button>
      </div>
      <div className="card" style={{ padding: 0 }}>
        {items === null ? (
          <p className="sub" style={{ padding: 16 }}>
            Loading…
          </p>
        ) : items.length === 0 ? (
          <div className="empty">{archived ? `No archived ${noun}s.` : `No ${noun}s yet.`}</div>
        ) : !matches?.length ? (
          <div className="empty">
            No matching {noun}s.{" "}
            <button
              className="btn small"
              onClick={() => {
                setOnlyStars(false);
                setQuery("");
              }}
            >
              Clear filters
            </button>
          </div>
        ) : (
          <ul className="preset-list">
            {matches.map((p) => (
              <li key={p.series_id}>
                <div className="preset-main">
                  <button
                    className="preset-star"
                    aria-label={"Favorite " + p.name}
                    aria-pressed={stars.includes(p.series_id)}
                    onClick={() => favorite(p.series_id)}
                  >
                    {stars.includes(p.series_id) ? "★" : "☆"}
                  </button>{" "}
                  <strong>{p.name}</strong>{" "}
                  {!archived && preferred === p.series_id && <span className="badge ok">My default</span>}{" "}
                  <span className="badge">v{p.version}</span>
                  <div className="sub">{describe(bodyOf(p))}</div>
                  <div className="sub" style={{ fontSize: "0.8rem" }}>
                    {p.version_count} version{p.version_count === 1 ? "" : "s"} · updated{" "}
                    {new Date(p.created_at).toLocaleString()}
                    {p.created_by_email ? ` by ${p.created_by_email}` : ""}
                  </div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {canEdit && !archived && (
                    <>
                      <a
                        className="btn small"
                        href={
                          "/app/create?" +
                          (field === "params" ? "recipe" : "brand") +
                          "=" +
                          encodeURIComponent(p.series_id)
                        }
                      >
                        Use in project
                      </a>
                      <button className="btn small" onClick={() => prefer(p.series_id)}>
                        {preferred === p.series_id ? "Clear default" : "Set default"}
                      </button>
                    </>
                  )}
                  {canEdit && !editing && (
                    <button
                      className="btn small"
                      onClick={() => {
                        setHistory(null);
                        setEditing({ name: p.name.slice(0, 75) + " copy", body: bodyOf(p) });
                      }}
                    >
                      Duplicate
                    </button>
                  )}
                  <button className="btn small" onClick={() => openHistory(p)}>
                    History
                  </button>
                  {canEdit && !editing && !p.archived && (
                    <button
                      className="btn small"
                      onClick={() => (setHistory(null), setEditing({ base: p, name: p.name, body: bodyOf(p) }))}
                    >
                      Edit
                    </button>
                  )}
                  {canEdit && !editing && (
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
        <section ref={historyRef} className="card stack" aria-label={`${history.name} history`}>
          <div className="topline" style={{ marginBottom: 0 }}>
            <h2>History: {history.latest.name}</h2>
            <button className="btn small" onClick={() => setHistory(null)}>
              Close
            </button>
          </div>
          <p className="sub">
            Used by {history.project_count} project{history.project_count === 1 ? "" : "s"}. Each project keeps the
            exact version it was created with.
          </p>
          <ol className="revisions">
            {history.versions.map((v) => (
              <li key={v.id} className={v.version === history.latest.version ? "current" : undefined}>
                <span className="badge">v{v.version}</span> {v.name} ·{" "}
                <span className="sub">{describe(bodyOf(v))}</span>
                <span className="sub" style={{ fontSize: "0.8rem" }}>
                  {new Date(v.created_at).toLocaleString()}
                  {v.created_by_email ? ` · ${v.created_by_email}` : ""}
                </span>
                {canEdit && !editing && !history.latest.archived && v.id !== history.latest.id && (
                  <button
                    className="btn small"
                    onClick={() => {
                      setEditing({ base: history.latest, name: history.latest.name, body: bodyOf(v) });
                      setHistory(null);
                    }}
                  >
                    Reuse v{v.version} as new version
                  </button>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

/** Caption appearance sample; scaled from the 1080-wide canvas. */
export function CaptionSample({
  style,
  enabled = true,
  aspect = "9:16",
  sample = "This is how captions look",
  guides = false,
  light = false,
}: {
  style: CaptionStyle;
  enabled?: boolean;
  aspect?: RecipeParams["aspect"];
  sample?: string;
  guides?: boolean;
  light?: boolean;
}) {
  const w = aspect === "16:9" ? 1920 : 1080,
    h = aspect === "9:16" ? 1920 : 1080;
  const side = (style.safe_margin_x_px / w) * 100 + "%",
    bottom = (style.safe_margin_y_px / h) * 100 + "%";
  return (
    <div
      className="caption-sample"
      aria-label="Caption preview"
      style={{
        aspectRatio: w + "/" + h,
        containerType: "inline-size",
        background: light ? "linear-gradient(140deg,#fff6e5,#a9bac8)" : undefined,
      }}
    >
      {guides && (
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: "0 " + side + " " + bottom,
            border: "2px dashed " + (light ? "#765733" : "#eed9ab"),
            borderTop: 0,
          }}
        />
      )}
      {enabled ? (
        <span
          style={{
            position: "absolute",
            left: side,
            right: side,
            bottom,
            overflowWrap: "anywhere",
            paintOrder: "stroke fill",
            textAlign: "center",
            fontWeight: 800,
            fontSize: (100 * style.font_size_px) / w + "cqw",
            color: style.fill,
            WebkitTextStroke: (14 * style.font_size_px) / w + "cqw " + style.outline,
            lineHeight: 1.15,
          }}
        >
          {sample}
        </span>
      ) : (
        <span
          className="sub"
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            color: light ? "#222" : "#bbb",
          }}
        >
          Captions off
        </span>
      )}
    </div>
  );
}
