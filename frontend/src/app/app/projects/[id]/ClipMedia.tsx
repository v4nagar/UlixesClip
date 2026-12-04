"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, newKey } from "@/lib/api";

interface Link {
  url: string;
}
export interface ClipPreview {
  url: string;
  revision: number;
  width: number;
  height: number;
  duration_us: number;
  stale?: boolean;
}
interface Export {
  id: string;
  revision: number;
  state: string;
  preset: { captions: "burn" | "none"; width: number; height: number };
  failure: { message: string } | null;
  duration_us: number | null;
  reused_from: string | null;
  created_at: string;
  downloads: { mp4: Link; srt: Link | null; vtt: Link | null } | null;
  download_restricted?: boolean;
}

const ACTIVE = ["QUEUED", "RENDERING", "VALIDATING"];
const STATE_LABEL: Record<string, string> = {
  QUEUED: "Queued",
  RENDERING: "Rendering",
  VALIDATING: "Checking output",
  READY: "Ready",
  FAILED: "Failed",
  CANCELED: "Canceled",
};
const badge = (s: string) => `badge ${s === "READY" ? "ok" : s === "FAILED" ? "bad" : ACTIVE.includes(s) ? "run" : ""}`;

/** Rendered preview (or why there is none) for one clip. */
export function PreviewPlayer({ preview, state, error }: { preview: ClipPreview | null; state: string; error: string | null }) {
  if (preview)
    return (
      <div className="stack" style={{ gap: 4 }}>
        <video
          className={`clip-preview ${preview.stale ? "stale" : ""}`}
          src={preview.url}
          controls
          preload="metadata"
          playsInline
          style={{ aspectRatio: `${preview.width} / ${preview.height}` }}
          aria-label={`Rendered preview of revision ${preview.revision}`}
        />
        {preview.stale && (
          <span className="sub" style={{ fontSize: "0.8rem" }}>
            Revision {preview.revision} · {error ? "latest failed to render" : "rendering latest…"}
          </span>
        )}
      </div>
    );
  if (error) return <div className="alert bad clip-preview-empty">Preview failed: {error}</div>;
  if (state === "PENDING" || state === "RENDERING" || state === "QUEUED")
    return <div className="clip-preview-empty sub">Rendering preview…</div>;
  return <div className="clip-preview-empty sub">No preview yet.</div>;
}

/** Export controls and history for one clip. Polls while an export is in flight. */
export function ClipExports({ clipId, canEdit, revision }: { clipId: string; canEdit: boolean; revision?: number }) {
  const [items, setItems] = useState<Export[] | null>(null);
  const [burn, setBurn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: Export[] }>("GET", `/v1/clips/${clipId}/exports`);
      setItems(r.items);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn't load exports.");
    }
  }, [clipId]);

  useEffect(() => {
    load();
  }, [load]);

  const active = items?.some((e) => ACTIVE.includes(e.state)) ?? false;
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(load, 2000);
    return () => clearTimeout(t);
  }, [active, items, load]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      await api("POST", `/v1/clips/${clipId}/exports`, { captions: burn ? "burn" : "none", ...(revision ? { revision } : {}) }, { "idempotency-key": newKey() });
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Export failed to start.");
    } finally {
      setBusy(false);
    }
  }
  async function cancel(id: string) {
    try {
      await api("POST", `/v1/exports/${id}/cancel`);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "export.not_active")) setError(e instanceof ApiError ? e.message : "Cancel failed.");
    }
    await load();
  }

  return (
    <div className="stack exports" style={{ gap: 8 }}>
      {canEdit && (
        <div className="row" style={{ gap: 8 }}>
          <button className="btn primary" onClick={create} disabled={busy}>
            {busy ? "Starting…" : revision ? `Export revision ${revision}` : "Export MP4"}
          </button>
          <label className="sub row" style={{ gap: 6 }}>
            <input type="checkbox" checked={burn} onChange={(e) => setBurn(e.target.checked)} />
            Burn in captions
          </label>
        </div>
      )}
      {error && <div className="alert bad">{error}</div>}
      {items && items.length > 0 && (
        <ul className="export-list">
          {items.map((e) => (
            <li key={e.id} className="row" style={{ gap: 8 }}>
              <span className={badge(e.state)}>{STATE_LABEL[e.state] ?? e.state}</span>
              <span className="sub">
                rev {e.revision} · {e.preset.width}×{e.preset.height} · {e.preset.captions === "burn" ? "captions burned in" : "no burned captions"}
                {e.reused_from ? " · reused identical render" : ""}
              </span>
              {e.downloads && (
                <span className="row" style={{ gap: 8 }}>
                  <a className="btn" href={e.downloads.mp4.url} download>
                    ⬇ MP4
                  </a>
                  {e.downloads.srt && (
                    <a href={e.downloads.srt.url} download>
                      SRT
                    </a>
                  )}
                  {e.downloads.vtt && (
                    <a href={e.downloads.vtt.url} download>
                      VTT
                    </a>
                  )}
                </span>
              )}
              {e.download_restricted && <span className="sub">Download restricted by workspace policy</span>}
              {canEdit && ACTIVE.includes(e.state) && (
                <button className="btn" onClick={() => cancel(e.id)}>
                  Cancel
                </button>
              )}
              {e.state === "FAILED" && e.failure && <span className="sub" style={{ color: "var(--bad)" }}>{e.failure.message}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
