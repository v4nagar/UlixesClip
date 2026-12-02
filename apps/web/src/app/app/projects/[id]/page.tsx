"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, fmtDuration } from "@/lib/api";
import { stateBadge, useSession } from "@/lib/session";

interface Job {
  id: string;
  type: string;
  state: string;
  stage: string | null;
  progress_done: number;
  progress_total: number | null;
  attempt: number;
  error: { code: string; message: string } | null;
}
interface Detail {
  project: {
    id: string;
    title: string;
    state: string;
    failure: { message: string } | null;
    source_start_us: number;
    source_end_us: number;
    recipe_snapshot: { language: string; clip_min_s: number; clip_max_s: number; aspect: string; prompt?: string };
    created_at: string;
  };
  asset: {
    state: string;
    duration_us: number;
    width: number;
    height: number;
    original_filename: string;
    media: { proxy: { url: string } | null; thumbnail: { url: string } | null } | null;
  } | null;
  jobs: Job[];
  event_cursor: number;
}

const STAGES: Array<{ key: string; label: string }> = [
  { key: "QUEUED", label: "Queued" },
  { key: "ANALYZING", label: "Transcribing" },
  { key: "CURATING", label: "Finding clips" },
  { key: "PREVIEWING", label: "Rendering previews" },
  { key: "READY", label: "Ready" },
];
const ACTIVE = ["QUEUED", "ANALYZING", "CURATING", "PREVIEWING", "CANCEL_REQUESTED"];

export default function ProjectPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { canEdit } = useSession();
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const cursor = useRef(0);

  const load = useCallback(async () => {
    try {
      const r = await api<Detail>("GET", `/v1/projects/${id}`);
      setD(r);
      cursor.current = r.event_cursor;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setNotFound(true);
      else setError(e instanceof ApiError ? e.message : "Failed to load project.");
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  // Poll the event feed while work is in flight; reload details when something happened.
  useEffect(() => {
    if (!d || !ACTIVE.includes(d.project.state)) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api<{ events: unknown[]; next_cursor: number }>("GET", `/v1/projects/${id}/events?after=${cursor.current}`);
        if (r.events.length) await load();
      } catch {
        /* transient; keep polling */
      }
      if (!stop) setTimeout(tick, 2500);
    };
    const t = setTimeout(tick, 2500);
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [d, id, load]);

  if (notFound)
    return (
      <div className="empty">
        <p>This project doesn't exist or you don't have access to it.</p>
        <Link className="btn" href="/app/projects">
          Back to projects
        </Link>
      </div>
    );
  if (error) return <div className="alert bad">{error}</div>;
  if (!d) return <p className="sub">Loading…</p>;
  const { project: p, asset, jobs } = d;
  const analyze = jobs.find((j) => j.type === "project.analyze");
  const idx = STAGES.findIndex((s) => s.key === p.state);

  async function act(kind: "cancel" | "delete") {
    if (kind === "delete" && !confirm("Delete this project? Its clips and exports will no longer be accessible.")) return;
    try {
      if (kind === "cancel") await api("POST", `/v1/projects/${id}/cancel`);
      else {
        await api("DELETE", `/v1/projects/${id}`);
        return router.replace("/app/projects");
      }
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Action failed.");
    }
  }

  return (
    <div className="stack">
      <div className="topline">
        <div>
          <Link href="/app/projects" className="sub">
            ← Projects
          </Link>
          <h1>{p.title}</h1>
          <span className={stateBadge(p.state)}>{p.state.replace("_", " ")}</span>
        </div>
        {canEdit && (
          <div className="row">
            {ACTIVE.includes(p.state) && p.state !== "CANCEL_REQUESTED" && (
              <button className="btn" onClick={() => act("cancel")}>
                Cancel processing
              </button>
            )}
            <button className="btn danger" onClick={() => act("delete")}>
              Delete
            </button>
          </div>
        )}
      </div>

      <div className="detail-grid">
        <section className="card stack">
          {asset?.media?.proxy ? (
            <video src={asset.media.proxy.url} controls preload="metadata" poster={asset.media.thumbnail?.url} />
          ) : (
            <div className="alert info">Preview not available.</div>
          )}
          {asset && (
            <div className="sub">
              {asset.original_filename} · {fmtDuration(asset.duration_us)} · {asset.width}×{asset.height} · processing {fmtDuration(p.source_start_us) === "–" ? "0:00" : fmtDuration(p.source_start_us)}–
              {fmtDuration(p.source_end_us)}
            </div>
          )}
        </section>

        <section className="card stack" aria-live="polite">
          <h2>Progress</h2>
          <ol className="steps">
            {STAGES.map((s, i) => (
              <li key={s.key}>
                <span className={`dot ${p.state === "FAILED" && i === Math.max(idx, 0) ? "failed" : i < idx || p.state === "READY" ? "done" : i === idx ? "active" : ""}`} />
                {s.label}
              </li>
            ))}
          </ol>
          {p.state === "QUEUED" && analyze?.state === "QUEUED" && (
            <div className="alert warn">
              Waiting for the analysis worker. Transcription and clip generation are not implemented yet (milestone M2), so this project will stay queued.
            </div>
          )}
          {analyze?.state === "RETRY_WAIT" && <div className="alert warn">A temporary problem occurred; retrying automatically (attempt {analyze.attempt}).</div>}
          {p.state === "FAILED" && <div className="alert bad">{p.failure?.message ?? analyze?.error?.message ?? "Processing failed."}</div>}
          {p.state === "CANCELED" && <div className="alert info">Processing was canceled.</div>}
          <dl className="sub" style={{ margin: 0, display: "grid", gridTemplateColumns: "auto 1fr", gap: "4px 12px" }}>
            <dt>Language</dt>
            <dd style={{ margin: 0 }}>{p.recipe_snapshot.language}</dd>
            <dt>Clip length</dt>
            <dd style={{ margin: 0 }}>
              {p.recipe_snapshot.clip_min_s}–{p.recipe_snapshot.clip_max_s}s
            </dd>
            <dt>Aspect</dt>
            <dd style={{ margin: 0 }}>{p.recipe_snapshot.aspect}</dd>
            {p.recipe_snapshot.prompt && (
              <>
                <dt>Focus</dt>
                <dd style={{ margin: 0 }}>{p.recipe_snapshot.prompt}</dd>
              </>
            )}
          </dl>
        </section>
      </div>

      <section className="card">
        <h2>Clips</h2>
        <p className="sub">{p.state === "READY" ? "No clips were found." : "Clip suggestions will appear here when processing finishes."}</p>
      </section>
    </div>
  );
}
