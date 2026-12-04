"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, fmtDuration } from "@/lib/api";
import { stateBadge, useSession } from "@/lib/session";

interface Item {
  id: string;
  title: string;
  state: string;
  created_at: string;
  duration_us: number | null;
  source_start_us: number;
  source_end_us: number;
  thumbnail_url: string | null;
}

export default function ProjectsPage() {
  const { canEdit } = useSession();
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (append: string | null, query: string) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ limit: "20" });
      if (append) params.set("cursor", append);
      if (query.trim()) params.set("q", query.trim());
      const r = await api<{ items: Item[]; next_cursor: string | null }>("GET", `/v1/projects?${params}`);
      setItems((prev) => (append ? [...prev, ...r.items] : r.items));
      setCursor(r.next_cursor);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to load projects.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => load(null, q), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, load]);

  async function remove(p: Item) {
    if (!confirm(`Delete "${p.title}"? Its clips and exports will no longer be accessible.`)) return;
    try {
      await api("DELETE", `/v1/projects/${p.id}`);
      setItems((xs) => xs.filter((x) => x.id !== p.id));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Delete failed.");
    }
  }

  return (
    <div className="stack">
      <div className="topline">
        <div>
          <h1>Projects</h1>
          <p className="sub">Each project turns one video into clip suggestions.</p>
        </div>
        {canEdit && (
          <Link className="btn primary" href="/app/create">
            New project
          </Link>
        )}
      </div>
      <input type="search" placeholder="Search projects" aria-label="Search projects" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 360 }} />
      {error && <div className="alert bad">{error}</div>}
      <div className="card" style={{ padding: 0, overflowX: "auto" }}>
        {!loading && items.length === 0 ? (
          <div className="empty">
            <p>{q ? "No projects match your search." : "No projects yet."}</p>
            {canEdit && !q && (
              <Link className="btn primary" href="/app/create">
                Upload your first video
              </Link>
            )}
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th className="hide-sm">Preview</th>
                <th>Title</th>
                <th>Status</th>
                <th className="hide-sm">Length</th>
                <th className="hide-sm">Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.id}>
                  <td className="hide-sm">{p.thumbnail_url ? <img className="thumb" src={p.thumbnail_url} alt="" /> : <div className="thumb" />}</td>
                  <td>
                    <Link href={`/app/projects/${p.id}`}>{p.title}</Link>
                  </td>
                  <td>
                    <span className={stateBadge(p.state)}>{p.state.replace("_", " ")}</span>
                  </td>
                  <td className="hide-sm">{fmtDuration(p.source_end_us - p.source_start_us)}</td>
                  <td className="hide-sm sub">{new Date(p.created_at).toLocaleString()}</td>
                  <td style={{ textAlign: "right" }}>
                    {canEdit && (
                      <button className="btn danger" onClick={() => remove(p)} aria-label={`Delete ${p.title}`}>
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {loading && <p className="sub" style={{ padding: 16 }}>Loading…</p>}
      </div>
      {cursor && !loading && (
        <button className="btn" onClick={() => load(cursor, q)}>
          Load more
        </button>
      )}
    </div>
  );
}
