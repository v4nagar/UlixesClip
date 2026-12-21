"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, fmtDuration } from "@/lib/api";
import { stateBadge, useSession } from "@/lib/session";

interface Dl {
  url: string;
  expires_at: string;
}
interface Item {
  id: string;
  clip_id: string;
  revision: number;
  preset: { width: number; height: number; captions: string };
  state: string;
  failure: { message: string } | null;
  duration_us: number | null;
  created_at: string;
  clip_title: string;
  project_id: string;
  project_title: string;
  download_restricted: boolean;
  downloads: { mp4: Dl; srt: Dl | null; vtt: Dl | null } | null;
}

export default function ExportsPage() {
  const { canEdit } = useSession();
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (after: string | null) => {
    setLoading(true);
    setError(null);
    try {
      const r = await api<{ items: Item[]; next_cursor: string | null }>("GET", `/v1/exports?limit=25${after ? `&cursor=${encodeURIComponent(after)}` : ""}`);
      setItems((prev) => (after ? [...prev, ...r.items] : r.items));
      setCursor(r.next_cursor);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to load exports.");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load(null);
  }, [load]);

  const restricted = items.some((i) => i.download_restricted);
  return (
    <div className="stack">
      <div>
        <h1>Exports</h1>
        <p className="sub">Open a finished video in Studio to edit a copy. Your original export stays here.</p>
      </div>
      {canEdit && <div className="row"><Link className="btn" href="/app/studio">Edit a local video in Studio</Link></div>}
      {restricted && <div className="alert info">This workspace doesn't allow viewers to download exports. Ask an admin if you need a file.</div>}
      {error && <div className="alert bad">{error}</div>}
      <div className="card" style={{ padding: 0, overflowX: "auto" }}>
        {!loading && items.length === 0 ? (
          <div className="empty">
            <p>No exports yet. Open a clip and choose Export.</p>
            <Link className="btn" href="/app/projects">
              Go to projects
            </Link>
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Clip</th>
                <th className="hide-sm">Project</th>
                <th>Status</th>
                <th className="hide-sm">Length</th>
                <th className="hide-sm">Created</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((e) => (
                <tr key={e.id}>
                  <td style={{ overflowWrap: "anywhere" }}>
                    <Link href={`/app/clips/${e.clip_id}`}>{e.clip_title}</Link>
                    <div className="sub" style={{ fontSize: "0.8rem" }}>
                      revision {e.revision} · {e.preset.width}×{e.preset.height}
                    </div>
                  </td>
                  <td className="hide-sm" style={{ overflowWrap: "anywhere" }}>
                    <Link href={`/app/projects/${e.project_id}`}>{e.project_title}</Link>
                  </td>
                  <td>
                    <span className={stateBadge(e.state)}>{e.state.replace("_", " ")}</span>
                    {e.state === "FAILED" && e.failure && <div className="sub" style={{ fontSize: "0.8rem" }}>{e.failure.message}</div>}
                  </td>
                  <td className="hide-sm">{fmtDuration(e.duration_us)}</td>
                  <td className="hide-sm sub">{new Date(e.created_at).toLocaleString()}</td>
                  <td>
                    {e.downloads ? (
                      <div className="row" style={{ gap: 6 }}>
                        <a className="btn small" href={e.downloads.mp4.url}>
                          MP4
                        </a>
                        {e.downloads.srt && (
                          <a className="btn small" href={e.downloads.srt.url}>
                            SRT
                          </a>
                        )}
                        {e.downloads.vtt && (
                          <a className="btn small" href={e.downloads.vtt.url}>
                            VTT
                          </a>
                        )}
                        {canEdit && e.state === "READY" && (
                          <>
                            <Link className="btn small primary" href={`/app/studio?export=${e.id}`}>Edit in Studio</Link>
                            <Link className="btn small" href={`/app/publishing?export=${e.id}`}>Publish to YouTube</Link>
                          </>
                        )}
                      </div>
                    ) : e.download_restricted ? (
                      <span className="sub">Download restricted</span>
                    ) : (
                      <span className="sub">–</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {loading && (
          <p className="sub" style={{ padding: 16 }}>
            Loading…
          </p>
        )}
      </div>
      {cursor && !loading && (
        <button className="btn" onClick={() => load(cursor)}>
          Load more
        </button>
      )}
    </div>
  );
}
