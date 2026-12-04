"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, fmtDuration } from "@/lib/api";
import { stateBadge, useSession } from "@/lib/session";
import { ClipExports, type ClipPreview, PreviewPlayer } from "./ClipMedia";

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
    stage_detail: { stage?: string; previews_failed?: number; clip_count?: number; method?: string; language?: string; words?: number; message?: string; note?: string } | null;
    source_start_us: number;
    source_end_us: number;
    recipe_snapshot: { language: string; clip_min_s: number; clip_max_s: number; aspect: string; prompt?: string; recipe?: { name: string; version: number } };
    brand_kit_snapshot: { name: string; version: number } | null;
    charge: { units: number; state: "reserved" | "settled" | "released" } | null;
    created_at: string;
  };
  asset: {
    id: string;
    retention_until: string | null;
    state: string;
    duration_us: number;
    width: number;
    height: number;
    original_filename: string;
    media: { proxy: { url: string } | null; thumbnail: { url: string } | null } | null;
  } | null;
  source_deleted: { at: string; reason: string } | null;
  jobs: Job[];
  event_cursor: number;
}

interface Clip {
  id: string;
  title: string;
  rank: number;
  score: number | null;
  score_method: string;
  explanation: string;
  source_start_us: number;
  source_end_us: number;
  preview_state: string;
  current_revision: number;
  preview: ClipPreview | null;
  preview_error: string | null;
}
interface Word {
  id: string;
  source_start_us: number;
  source_end_us: number;
  text_original: string;
  text_corrected: string | null;
}

const fmtClock = (us: number) => {
  const s = us / 1e6;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};
const methodLabel = (m: string) => (m.startsWith("baseline") ? "Baseline rules" : m.startsWith("model") ? "Model-assisted" : m);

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
  const video = useRef<HTMLVideoElement>(null);
  const stopAt = useRef<number | null>(null);
  const [clips, setClips] = useState<Clip[] | null>(null);
  const [words, setWords] = useState<Word[] | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<Detail>("GET", `/v1/projects/${id}`);
      setD(r);
      cursor.current = r.event_cursor;
      if (r.project.state === "READY" || r.project.state === "PREVIEWING") {
        const [c, t] = await Promise.all([
          api<{ items: Clip[] }>("GET", `/v1/projects/${id}/clips`),
          api<{ words: Word[] }>("GET", `/v1/projects/${id}/transcript`).catch(() => null),
        ]);
        setClips(c.items);
        setWords(t?.words ?? null);
      }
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

  function playClip(c: Clip) {
    const v = video.current;
    if (!v) return;
    stopAt.current = c.source_end_us / 1e6;
    v.currentTime = c.source_start_us / 1e6;
    setPlaying(c.id);
    void v.play();
    v.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  function onTime() {
    const v = video.current;
    if (v && stopAt.current !== null && v.currentTime >= stopAt.current) {
      v.pause();
      stopAt.current = null;
      setPlaying(null);
    }
  }
  const clipText = (c: Clip) =>
    words
      ?.filter((w) => w.source_start_us >= c.source_start_us && w.source_end_us <= c.source_end_us)
      .map((w) => w.text_corrected ?? w.text_original)
      .join(" ");
  const detail = p.stage_detail ?? {};
  const pct = analyze && analyze.progress_total ? Math.min(100, Math.round((100 * analyze.progress_done) / analyze.progress_total)) : null;

  async function deleteSource() {
    if (!asset) return;
    if (
      !confirm(
        "Delete the source video now? Clips, the transcript and finished exports stay, but clips can no longer be edited, previewed again or exported. This cannot be undone.",
      )
    )
      return;
    try {
      await api("DELETE", `/v1/assets/${asset.id}`);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not delete the source video.");
    }
  }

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
            <video
              ref={video}
              src={asset.media.proxy.url}
              controls
              preload="metadata"
              poster={asset.media.thumbnail?.url}
              onTimeUpdate={onTime}
              onPause={() => setPlaying(null)}
            />
          ) : (
            <div className="alert info">Preview not available.</div>
          )}
          {d.source_deleted && (
            <div className="alert warn" role="status">
              {d.source_deleted.reason === "retention"
                ? "The source video reached the end of its retention period and was deleted."
                : "The source video was deleted."}{" "}
              Clips and finished exports remain; editing and new exports are no longer possible.
            </div>
          )}
          {asset && (
            <div className="sub">
              {asset.original_filename} · {fmtDuration(asset.duration_us)} · {asset.width}×{asset.height} · processing {fmtDuration(p.source_start_us) === "–" ? "0:00" : fmtDuration(p.source_start_us)}–
              {fmtDuration(p.source_end_us)}
            </div>
          )}
          {asset && (
            <div className="row sub" style={{ flexWrap: "wrap", gap: 8 }}>
              {asset.retention_until && (
                <span title="The source video is deleted automatically after this date; clips and finished exports stay.">
                  Source kept until {new Date(asset.retention_until).toLocaleDateString()}
                </span>
              )}
              {canEdit && !ACTIVE.includes(p.state) && (
                <button className="btn danger" onClick={deleteSource}>
                  Delete source video
                </button>
              )}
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
          {p.state === "QUEUED" && analyze?.state === "QUEUED" && <div className="alert info">Waiting for a free analysis worker…</div>}
          {(p.state === "ANALYZING" || p.state === "CURATING") && (
            <div className="stack" style={{ gap: 4 }}>
              <div className="sub">
                {analyze?.stage === "extracting_audio" ? "Extracting audio" : p.state === "ANALYZING" ? "Transcribing speech" : "Finding clips in the transcript"}
                {pct !== null && p.state === "ANALYZING" ? ` · ${pct}%` : "…"}
              </div>
              {pct !== null && p.state === "ANALYZING" && (
                <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                  <div style={{ width: `${pct}%` }} />
                </div>
              )}
            </div>
          )}
          {p.state === "PREVIEWING" && <div className="sub">Rendering vertical previews with captions…</div>}
          {p.state === "READY" && !!detail.previews_failed && (
            <div className="alert warn">
              {detail.previews_failed} preview{detail.previews_failed === 1 ? "" : "s"} could not be rendered; the clip{detail.previews_failed === 1 ? " is" : "s are"} still listed below.
            </div>
          )}
          {p.state === "READY" && detail.words !== undefined && (
            <div className="sub">
              Transcribed {detail.words} words{detail.language ? ` (${detail.language})` : ""} · {detail.clip_count ?? 0} suggestion{detail.clip_count === 1 ? "" : "s"}
            </div>
          )}
          {detail.note && <div className="alert info">{detail.note}</div>}
          {analyze?.state === "RETRY_WAIT" && <div className="alert warn">A temporary problem occurred; retrying automatically (attempt {analyze.attempt}).</div>}
          {p.state === "FAILED" && <div className="alert bad">{p.failure?.message ?? analyze?.error?.message ?? "Processing failed."}</div>}
          {p.state === "CANCELED" && <div className="alert info">Processing was canceled.</div>}
          <dl className="sub" style={{ margin: 0, display: "grid", gridTemplateColumns: "auto 1fr", gap: "4px 12px" }}>
            {p.recipe_snapshot.recipe && (
              <>
                <dt>Recipe</dt>
                <dd style={{ margin: 0 }}>
                  {p.recipe_snapshot.recipe.name} (v{p.recipe_snapshot.recipe.version})
                </dd>
              </>
            )}
            <dt>Brand kit</dt>
            <dd style={{ margin: 0 }}>{p.brand_kit_snapshot ? `${p.brand_kit_snapshot.name} (v${p.brand_kit_snapshot.version})` : "Default captions"}</dd>
            {p.charge && (
              <>
                <dt>Units</dt>
                <dd style={{ margin: 0 }}>
                  {p.charge.units} · {{ reserved: "reserved while processing", settled: "charged", released: "returned (not charged)" }[p.charge.state]}
                </dd>
              </>
            )}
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

      <section className="card stack">
        <div className="topline">
          <h2>Clips</h2>
          {clips && clips.length > 0 && <span className="sub">Each preview is a half-resolution render of the clip's current revision; exports render at full size.</span>}
        </div>
        {p.state !== "READY" && p.state !== "PREVIEWING" && <p className="sub">Clip suggestions will appear here when processing finishes.</p>}
        {p.state === "READY" && clips?.length === 0 && <div className="alert info">{detail.message ?? "No clips were found."}</div>}
        {clips && clips.length > 0 && (
          <ol className="clips">
            {clips.map((c) => (
              <li key={c.id} className={`clip with-preview ${playing === c.id ? "playing" : ""}`}>
                <PreviewPlayer preview={c.preview} state={c.preview_state} error={c.preview_error} />
                <div className="clip-body">
                <div className="clip-head">
                  <span className="clip-rank">#{c.rank + 1}</span>
                  <strong className="clip-title">{c.title}</strong>
                  {c.score !== null && (
                    <span className="clip-score" title="Ranking score for this suggestion (0–100)">
                      {c.score.toFixed(0)}
                    </span>
                  )}
                </div>
                <div className="row sub" style={{ flexWrap: "wrap", gap: 8 }}>
                  <span className="badge">{methodLabel(c.score_method)}</span>
                  <span>
                    {fmtClock(c.source_start_us)}–{fmtClock(c.source_end_us)} · {((c.source_end_us - c.source_start_us) / 1e6).toFixed(1)} s
                  </span>
                  <button className="btn" onClick={() => playClip(c)} disabled={!asset?.media?.proxy}>
                    {playing === c.id ? "Playing…" : "▶ Play range"}
                  </button>
                  {p.state === "READY" && (
                    <Link className="btn" href={`/app/clips/${c.id}`}>
                      ✎ {canEdit && !d.source_deleted ? "Edit" : "Open"}
                    </Link>
                  )}
                  {c.current_revision > 1 && <span className="badge">r{c.current_revision}</span>}
                </div>
                <p className="sub" style={{ margin: 0 }}>{c.explanation}</p>
                {clipText(c) && <blockquote className="clip-text">{clipText(c)}</blockquote>}
                {p.state === "READY" && <ClipExports clipId={c.id} canEdit={canEdit && !d.source_deleted} />}
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
