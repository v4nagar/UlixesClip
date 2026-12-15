"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { type BrandStyle, usePresetList } from "@/lib/presets";
import { useSession } from "@/lib/session";
import { ClipExports } from "../../projects/[id]/ClipMedia";
import { useEditQueue } from "./useEditQueue";

interface Span {
  id: string;
  source_start_us: number;
  source_end_us: number;
}
interface Keyframe {
  source_time_us: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Style {
  font_asset_id: string;
  font_size_px: number;
  fill: string;
  outline: string;
  safe_margin_x_px: number;
  safe_margin_y_px: number;
}
interface Composition {
  revision: number;
  canvas: { width: number; height: number; fps_num: number; fps_den: number };
  spans: Span[];
  captions: { enabled: boolean; overrides: Record<string, string>; style: Style };
  crop_tracks: Array<{ span_id: string; mode: string; keyframes: Keyframe[] }>;
  audio: { gain_db: number };
  expected_output_duration_us: number;
}
interface Revision {
  revision: number;
  operation_type: string | null;
  operation: { type: string; payload: Record<string, unknown> } | null;
  restored_from: number | null;
  created_at: string;
  created_by_email: string | null;
}
interface Clip {
  id: string;
  project_id: string;
  title: string;
  current_revision: number;
  preview_state: string;
  preview_error: string | null;
  preview: { url: string; revision: number; width: number; height: number; stale: boolean } | null;
  composition: Composition;
  history: { undo_to: number | null; redo_to: number | null };
  source: { width: number; height: number; duration_us: number; proxy: { url: string } | null } | null;
  source_deleted: { at: string; reason: string } | null;
  revisions: Revision[];
}
interface Word {
  id: string;
  source_start_us: number;
  source_end_us: number;
  text_original: string;
  text_corrected: string | null;
}

const sec = (us: number) => (us / 1e6).toFixed(2);
const clock = (us: number) => {
  const s = Math.max(0, us) / 1e6;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};
const OP_LABEL: Record<string, string> = {
  initial: "Suggested clip",
  "caption.replace_text": "Caption correction",
  "caption.set_style": "Caption style",
  "caption.set_enabled": "Captions on/off",
  "timeline.trim": "Trim",
  "timeline.remove_span": "Cut",
  "timeline.reorder": "Reorder",
  "crop.set_keyframe": "Framing",
  "audio.set_gain": "Volume",
  "revision.restore": "Restore",
  "revision.undo": "Undo",
  "revision.redo": "Redo",
};
const opLabel = (r: Revision) => {
  const base = OP_LABEL[r.operation_type ?? "initial"] ?? r.operation_type ?? "Edit";
  return r.restored_from ? `${base} (back to revision ${r.restored_from})` : base;
};

/** Crop width/height (normalized) for the canvas aspect: the largest window of that aspect that fits the source. */
function cropSize(src: { width: number; height: number }, canvas: { width: number; height: number }) {
  const r = canvas.width / canvas.height;
  const w = Math.min(src.width, src.height * r);
  return { width: w / src.width, height: w / r / src.height };
}

export default function ClipEditor() {
  const { id } = useParams<{ id: string }>();
  const { canEdit } = useSession();
  const [clip, setClip] = useState<Clip | null>(null);
  const [words, setWords] = useState<Word[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [selSpan, setSelSpan] = useState<string | null>(null);
  const [sel, setSel] = useState<{ span: string; from: number; to: number } | null>(null);
  const [guide, setGuide] = useState(true);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [loop, setLoop] = useState(false);
  const preview = useRef<HTMLVideoElement>(null);

  const edits = useEditQueue<Clip>(id, (c) => {
    setClip(c);
    setNotice(null);
  });

  const load = useCallback(
    async (opts: { quiet?: boolean } = {}) => {
      try {
        const c = await api<Clip>("GET", `/v1/clips/${id}`);
        setClip((prev) => {
          if (opts.quiet && prev && c.current_revision > prev.current_revision)
            setNotice(`Updated to revision ${c.current_revision}, saved from another window or by a teammate.`);
          return c;
        });
        edits.setAcknowledged(c.current_revision);
        return c;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) setNotFound(true);
        else if (!opts.quiet) setError(e instanceof ApiError ? e.message : "Failed to load clip.");
        return null;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );

  useEffect(() => {
    void (async () => {
      const c = await load();
      if (!c) return;
      const t = await api<{ words: Word[] }>("GET", `/v1/projects/${c.project_id}/transcript`).catch(() => null);
      setWords(t?.words ?? []);
    })();
  }, [load]);

  // While the preview of the current revision is rendering, poll (only when nothing local is waiting to be saved).
  const rendering = clip && (clip.preview_state === "PENDING" || clip.preview_state === "RENDERING");
  const busy = useRef(edits.busy);
  busy.current = edits.busy;
  useEffect(() => {
    if (!rendering) return;
    const t = setInterval(() => {
      if (!busy.current()) void load({ quiet: true });
    }, 2500);
    return () => clearInterval(t);
  }, [rendering, load]);

  const comp = clip?.composition;
  const spanWords = useMemo(() => {
    if (!comp) return [];
    let offset = 0;
    return comp.spans.map((s) => {
      const ws = words.filter((w) => w.source_end_us > s.source_start_us && w.source_start_us < s.source_end_us);
      const row = { span: s, offset, words: ws };
      offset += s.source_end_us - s.source_start_us;
      return row;
    });
  }, [comp, words]);

  const push = edits.push;
  const pending = edits.queue.length > 0;
  const editable = canEdit && !clip?.source_deleted && edits.state.kind !== "conflict";

  // Keyboard undo/redo outside text fields.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, select, [contenteditable]")) return;
      if (!(e.ctrlKey || e.metaKey) || !clip || !editable || pending) return;
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey && clip.history.undo_to) {
        e.preventDefault();
        push("revision.undo", {}, "Undo");
      } else if ((k === "y" || (k === "z" && e.shiftKey)) && clip.history.redo_to) {
        e.preventDefault();
        push("revision.redo", {}, "Redo");
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [clip, editable, pending, push]);

  if (notFound)
    return (
      <div className="empty">
        <p>This clip doesn't exist or you don't have access to it.</p>
        <Link className="btn" href="/app/projects">
          Back to projects
        </Link>
      </div>
    );
  if (error) return <div className="alert bad">{error}</div>;
  if (!clip || !comp) return <p className="sub">Loading…</p>;

  const st = edits.state;
  const selectedSpan = comp.spans.find((s) => s.id === selSpan) ?? null;
  const selRow = sel ? spanWords.find((r) => r.span.id === sel.span) : null;
  const selWords = selRow && sel ? selRow.words.slice(Math.min(sel.from, sel.to), Math.max(sel.from, sel.to) + 1) : [];
  const previewIsCurrent = clip.preview && !clip.preview.stale && !pending;

  function clickWord(spanId: string, i: number, e: React.MouseEvent) {
    if (e.shiftKey && sel && sel.span === spanId) setSel({ ...sel, to: i });
    else setSel({ span: spanId, from: i, to: i });
    setSelSpan(spanId);
    const row = spanWords.find((r) => r.span.id === spanId)!;
    const w = row.words[i]!;
    const out = row.offset + Math.max(w.source_start_us, row.span.source_start_us) - row.span.source_start_us;
    if (previewIsCurrent && preview.current) preview.current.currentTime = out / 1e6;
  }

  return (
    <div className="stack editor">
      <div className="topline">
        <div>
          <Link href={`/app/projects/${clip.project_id}`} className="sub">
            ← Project
          </Link>
          <h1>{clip.title}</h1>
          <SaveIndicator state={st} revision={clip.current_revision} pending={edits.queue.length} />
        </div>
        {canEdit && !clip.source_deleted && (
          <div className="row">
            {!pending && clip.preview && !clip.preview.stale && (
              <Link className="btn" href={`/app/studio?clip=${clip.id}`}>Add preview to Studio</Link>
            )}
            <button className="btn" disabled={!editable || pending || !clip.history.undo_to} onClick={() => push("revision.undo", {}, "Undo")} title="Undo (Ctrl+Z)">
              ↶ Undo
            </button>
            <button className="btn" disabled={!editable || pending || !clip.history.redo_to} onClick={() => push("revision.redo", {}, "Redo")} title="Redo (Ctrl+Shift+Z)">
              ↷ Redo
            </button>
          </div>
        )}
      </div>

      {clip.source_deleted && (
        <div className="alert warn" role="status">
          {clip.source_deleted.reason === "retention"
            ? "The source video reached the end of its retention period and was deleted, "
            : "The source video was deleted, "}
          so this clip is read-only: it can no longer be edited or exported. Finished exports below stay downloadable.
        </div>
      )}

      {st.kind === "conflict" && (
        <div className="alert warn stack" style={{ gap: 8 }} role="alert">
          <div>
            This clip was changed elsewhere (now revision {st.current_revision}
            {st.by ? ` by ${st.by}` : ""}). Your {edits.queue.length} unsaved edit{edits.queue.length === 1 ? " is" : "s are"} kept here and nothing was overwritten:{" "}
            {edits.queue.map((o) => o.label).join(", ")}.
          </div>
          <div className="row">
            <button
              className="btn primary"
              onClick={async () => {
                const c = await load();
                if (c) edits.reapply(c.current_revision);
              }}
            >
              Reapply my edits on the latest version
            </button>
            <button
              className="btn"
              onClick={async () => {
                const c = await load();
                if (c) edits.discard(c.current_revision);
              }}
            >
              Discard my edits and load the latest
            </button>
          </div>
        </div>
      )}
      {st.kind === "failed" && (
        <div className="alert bad row" role="alert">
          <span>
            “{st.label}” was not saved: {st.message}
          </span>
          <button className="btn" onClick={edits.dismissError}>
            Dismiss
          </button>
        </div>
      )}
      {notice && <div className="alert info">{notice}</div>}

      <div className="editor-grid">
        <section className="card stack editor-preview">
          <div className="preview-heading"><h2>Clip preview</h2><span className="badge">{comp.canvas.width} × {comp.canvas.height}</span></div>
          <div className="preview-frame" style={{ aspectRatio: `${comp.canvas.width} / ${comp.canvas.height}` }}>
            {clip.preview ? (
              <video ref={preview} key={clip.preview.url} src={clip.preview.url} controls playsInline loop={loop} onLoadedMetadata={(e) => { e.currentTarget.playbackRate = playbackRate; }} preload="metadata" className={clip.preview.stale || pending ? "stale" : ""} />
            ) : (
              <div className="clip-preview-empty sub">{clip.preview_error ? `Preview failed: ${clip.preview_error}` : "Rendering preview…"}</div>
            )}
            {guide && previewIsCurrent && (
              <div
                className="safe-guide"
                aria-hidden
                style={{
                  left: `${(100 * comp.captions.style.safe_margin_x_px) / comp.canvas.width}%`,
                  right: `${(100 * comp.captions.style.safe_margin_x_px) / comp.canvas.width}%`,
                  top: `${(100 * comp.captions.style.safe_margin_y_px) / comp.canvas.height}%`,
                  bottom: `${(100 * comp.captions.style.safe_margin_y_px) / comp.canvas.height}%`,
                }}
              />
            )}
          </div>
          <div className="sub" aria-live="polite">
            {clip.preview ? `Showing revision ${clip.preview.revision}` : "No preview yet"}
            {pending
              ? " · unsaved edits are not in this preview"
              : clip.preview?.stale || rendering
                ? ` · rendering revision ${clip.current_revision}…`
                : clip.preview_state === "FAILED"
                  ? ` · revision ${clip.current_revision} failed to render: ${clip.preview_error}`
                  : " · up to date"}
          </div>
          <label className="sub row" style={{ gap: 6 }}>
            <input type="checkbox" checked={guide} onChange={(e) => setGuide(e.target.checked)} /> Safe-area guide
          </label>
          {guide && !previewIsCurrent && <p className="sub preview-note">The guide appears when the saved revision's preview is ready.</p>}
          <div className="preview-tools">
            <label>Preview speed
              <select value={playbackRate} disabled={!clip.preview} onChange={(e) => {
                const rate = Number(e.target.value);
                setPlaybackRate(rate);
                if (preview.current) preview.current.playbackRate = rate;
              }}>
                {[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
              </select>
            </label>
            <label className="row"><input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} /> Loop preview</label>
          </div>
          <p className="sub preview-note">Playback settings affect only this preview.</p>
          <nav className="editor-shortcuts" aria-label="Clip editing tools">
            <a className="btn" href="#clip-timeline" onClick={() => setSelSpan(selectedSpan?.id ?? comp.spans[0]?.id ?? null)}>Trim & frame</a>
            <a className="btn" href="#clip-style">Captions & audio</a>
            <a className="btn" href="#clip-transcript">Edit words</a>
          </nav>
          <ExportBox clipId={clip.id} canEdit={canEdit && !clip.source_deleted} revision={clip.current_revision} pending={pending} />
        </section>

        <section className="card stack">
          <h2 id="clip-transcript">Transcript</h2>
          <p className="sub" style={{ margin: 0 }}>
            Click a word to select it{previewIsCurrent ? " and jump the preview there" : ""}; shift-click to select a range within a segment. Correcting a caption
            changes only the on-screen text; removing words cuts them from the video and audio.
          </p>
          <div className="transcript">
            {spanWords.map((row, si) => (
              <div key={row.span.id} className={`tr-span ${selSpan === row.span.id ? "selected" : ""}`}>
                <div className="tr-span-head sub">
                  Segment {si + 1} · {clock(row.offset)}–{clock(row.offset + row.span.source_end_us - row.span.source_start_us)}
                </div>
                <p>
                  {row.words.length === 0 && <span className="sub">(no speech)</span>}
                  {row.words.map((w, i) => {
                    const over = comp.captions.overrides[w.id];
                    const inSel = sel && sel.span === row.span.id && i >= Math.min(sel.from, sel.to) && i <= Math.max(sel.from, sel.to);
                    return (
                      <button key={w.id} className={`word ${inSel ? "sel" : ""} ${over !== undefined ? "corrected" : ""}`} onClick={(e) => clickWord(row.span.id, i, e)} title={over !== undefined ? `Spoken: ${w.text_original}` : undefined}>
                        {over ?? w.text_corrected ?? w.text_original}
                      </button>
                    );
                  })}
                </p>
              </div>
            ))}
          </div>
          {selWords.length > 0 && selRow && (
            <WordInspector
              key={`${selWords[0]!.id}-${selWords.length}-${clip.current_revision}`}
              words={selWords}
              span={selRow.span}
              overrides={comp.captions.overrides}
              disabled={!editable}
              onReplace={(w, text) => push("caption.replace_text", { word_id: w.id, text }, `Caption “${w.text_original}” → “${text ?? w.text_original}”`)}
              onRemove={(a, b) => {
                push("timeline.remove_span", { source_start_us: a, source_end_us: b }, `Cut ${sec(b - a)} s`);
                setSel(null);
              }}
            />
          )}
        </section>
      </div>

      <section className="card stack">
        <div className="topline">
          <h2 id="clip-timeline">Timeline</h2>
          <span className="sub">
            {comp.spans.length} segment{comp.spans.length === 1 ? "" : "s"} · {sec(comp.expected_output_duration_us)} s
          </span>
        </div>
        <div className="timeline" role="list">
          {comp.spans.map((s, i) => (
            <button
              key={s.id}
              role="listitem"
              className={`tl-span ${selSpan === s.id ? "selected" : ""}`}
              style={{ flexGrow: s.source_end_us - s.source_start_us }}
              onClick={() => setSelSpan(s.id)}
              aria-pressed={selSpan === s.id}
            >
              <strong>{i + 1}</strong> <span className="sub">{sec(s.source_end_us - s.source_start_us)} s</span>
            </button>
          ))}
        </div>
        {selectedSpan && clip.source && (
          <SpanInspector
            key={`${selectedSpan.id}-${clip.current_revision}`}
            span={selectedSpan}
            index={comp.spans.indexOf(selectedSpan)}
            spans={comp.spans}
            comp={comp}
            source={clip.source}
            disabled={!editable}
            push={push}
          />
        )}
        {!selectedSpan && <p className="sub">Select a segment to trim, move or reframe it.</p>}
      </section>

      <div className="editor-grid">
        <StylePanel key={`style-${clip.current_revision}`} comp={comp} disabled={!editable} push={push} />
        <section className="card stack">
          <h2>History</h2>
          <ol className="revisions">
            {clip.revisions.map((r) => (
              <li key={r.revision} className={r.revision === clip.current_revision ? "current" : ""}>
                <span className="badge">r{r.revision}</span> {opLabel(r)}
                <span className="sub">
                  {" "}
                  · {new Date(r.created_at).toLocaleTimeString()}
                  {r.created_by_email ? ` · ${r.created_by_email}` : ""}
                </span>
                {r.revision !== clip.current_revision && editable && (
                  <button
                    className="btn small"
                    disabled={pending}
                    onClick={async () => {
                      try {
                        const c = await api<Clip>("POST", `/v1/clips/${clip.id}/restore`, { operation_id: `op-${crypto.randomUUID()}`, base_revision: clip.current_revision, revision: r.revision });
                        setClip(c);
                        edits.setAcknowledged(c.current_revision);
                      } catch (e) {
                        if (e instanceof ApiError && e.code === "revision.conflict") {
                          setNotice("The clip changed before the restore was applied; reloaded the latest version. Nothing was restored.");
                          await load();
                        } else setNotice(e instanceof ApiError ? e.message : "Restore failed.");
                      }
                    }}
                  >
                    Restore
                  </button>
                )}
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}

function SaveIndicator({ state, revision, pending }: { state: ReturnType<typeof useEditQueue>["state"]; revision: number; pending: number }) {
  const text =
    state.kind === "saving"
      ? `Saving ${pending} edit${pending === 1 ? "" : "s"}…`
      : state.kind === "offline"
        ? `Offline — ${pending} edit${pending === 1 ? "" : "s"} not saved yet, retrying`
        : state.kind === "conflict"
          ? "Not saved — conflict"
          : state.kind === "failed"
            ? "Last edit not saved"
            : `All changes saved · revision ${revision}`;
  const cls = state.kind === "saved" ? "ok" : state.kind === "saving" ? "run" : "bad";
  return (
    <span className={`badge ${cls}`} role="status" aria-live="polite">
      {text}
    </span>
  );
}

function WordInspector(props: {
  words: Word[];
  span: Span;
  overrides: Record<string, string>;
  disabled: boolean;
  onReplace: (w: Word, text: string | null) => void;
  onRemove: (a: number, b: number) => void;
}) {
  const { words, span } = props;
  const one = words.length === 1 ? words[0]! : null;
  const [text, setText] = useState(one ? (props.overrides[one.id] ?? one.text_corrected ?? one.text_original) : "");
  const a = Math.max(words[0]!.source_start_us, span.source_start_us);
  const b = Math.min(words.at(-1)!.source_end_us, span.source_end_us);
  return (
    <div className="inspector stack" style={{ gap: 8 }}>
      {one && (
        <form
          className="row"
          style={{ gap: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            props.onReplace(one, text.trim() ? text.trim() : null);
          }}
        >
          <label className="stack" style={{ gap: 2, flex: 1, minWidth: 160 }}>
            <span className="sub">Caption text (spoken: “{one.text_original}”)</span>
            <input value={text} maxLength={200} onChange={(e) => setText(e.target.value)} disabled={props.disabled} />
          </label>
          <button className="btn primary" disabled={props.disabled}>
            Correct caption
          </button>
          {props.overrides[one.id] !== undefined && (
            <button type="button" className="btn" disabled={props.disabled} onClick={() => props.onReplace(one, null)}>
              Reset
            </button>
          )}
        </form>
      )}
      <div className="row" style={{ gap: 8 }}>
        <span className="sub">
          {words.length} word{words.length === 1 ? "" : "s"} selected · {sec(b - a)} s
        </span>
        <button className="btn danger" disabled={props.disabled || b <= a} onClick={() => props.onRemove(a, b)}>
          ✂ Remove from video
        </button>
      </div>
    </div>
  );
}

function SpanInspector(props: {
  span: Span;
  index: number;
  spans: Span[];
  comp: Composition;
  source: { width: number; height: number; duration_us: number; proxy: { url: string } | null };
  disabled: boolean;
  push: (type: string, payload: Record<string, unknown>, label: string) => void;
}) {
  const { span, index, spans, comp, source, push, disabled } = props;
  const [start, setStart] = useState(sec(span.source_start_us));
  const [end, setEnd] = useState(sec(span.source_end_us));
  const move = (d: -1 | 1) => {
    const ids = spans.map((s) => s.id);
    const j = index + d;
    [ids[index], ids[j]] = [ids[j]!, ids[index]!];
    push("timeline.reorder", { span_ids: ids }, `Move segment ${index + 1} ${d < 0 ? "earlier" : "later"}`);
  };
  const toUs = (v: string) => Math.round(Number(v) * 1e6);
  const validTrim = Number.isFinite(Number(start)) && Number.isFinite(Number(end)) && toUs(end) > toUs(start) && toUs(start) >= 0 && toUs(end) <= source.duration_us;
  return (
    <div className="inspector stack" style={{ gap: 10 }}>
      <div className="row" style={{ gap: 8 }}>
        <strong>Segment {index + 1}</strong>
        <button className="btn" disabled={disabled || index === 0} onClick={() => move(-1)}>
          ← Earlier
        </button>
        <button className="btn" disabled={disabled || index === spans.length - 1} onClick={() => move(1)}>
          Later →
        </button>
      </div>
      <form
        className="row"
        style={{ gap: 8, alignItems: "end" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (validTrim) push("timeline.trim", { span_id: span.id, source_start_us: toUs(start), source_end_us: toUs(end) }, `Trim segment ${index + 1}`);
        }}
      >
        <label className="stack" style={{ gap: 2 }}>
          <span className="sub">Starts at (source, s)</span>
          <input type="number" step="0.01" min={0} value={start} onChange={(e) => setStart(e.target.value)} disabled={disabled} style={{ width: 120 }} />
        </label>
        <label className="stack" style={{ gap: 2 }}>
          <span className="sub">Ends at (source, s)</span>
          <input type="number" step="0.01" min={0} value={end} onChange={(e) => setEnd(e.target.value)} disabled={disabled} style={{ width: 120 }} />
        </label>
        <button className="btn primary" disabled={disabled || !validTrim}>
          Apply trim
        </button>
      </form>
      <CropEditor span={span} comp={comp} source={source} disabled={disabled} push={push} index={index} />
    </div>
  );
}

/** Drag the crop window over a frame of the source at the segment start. Sets one keyframe at the segment start (holds for the segment). */
function CropEditor(props: {
  span: Span;
  index: number;
  comp: Composition;
  source: { width: number; height: number; proxy: { url: string } | null };
  disabled: boolean;
  push: (type: string, payload: Record<string, unknown>, label: string) => void;
}) {
  const { span, comp, source } = props;
  const baseSize = cropSize(source, comp.canvas);
  const track = comp.crop_tracks.find((t) => t.span_id === span.id);
  const kf = track?.keyframes.filter((k) => k.source_time_us <= span.source_start_us).at(-1) ?? track?.keyframes[0];
  const [zoom, setZoom] = useState(kf ? baseSize.width / kf.width : 1);
  const size = { width: baseSize.width / zoom, height: baseSize.height / zoom };
  const [x, setX] = useState(kf ? kf.x : (1 - size.width) / 2);
  const [y, setY] = useState(kf ? kf.y : (1 - size.height) / 2);
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null);
  const clamp = (v: number, max: number) => Math.min(Math.max(0, v), Math.max(0, max));
  const commit = (nx: number, ny: number) =>
    props.push(
      "crop.set_keyframe",
      { span_id: span.id, keyframe: { source_time_us: span.source_start_us, x: nx, y: ny, width: size.width, height: size.height } },
      `Reframe segment ${props.index + 1}`,
    );
  if (!source.proxy) return <p className="sub">Framing needs the source preview.</p>;
  return (
    <div className="stack" style={{ gap: 6 }}>
      <span className="sub">
        Framing: {track ? (track.mode === "manual" ? "manual" : "automatic") : "fit (letterbox) — drag the box to crop instead"}. Drag the box, then save.
      </span>
      <label>Crop zoom · {zoom.toFixed(2)}×
        <input type="range" min={1} max={Math.max(3, zoom)} step={0.05} value={zoom} disabled={props.disabled} onChange={(e) => {
          const next = Number(e.target.value);
          const width = baseSize.width / next;
          const height = baseSize.height / next;
          setX(clamp(x + (size.width - width) / 2, 1 - width));
          setY(clamp(y + (size.height - height) / 2, 1 - height));
          setZoom(next);
        }} />
      </label>
      <div className="crop-stage" ref={box} style={{ aspectRatio: `${source.width} / ${source.height}` }}>
        <video src={`${source.proxy.url}#t=${span.source_start_us / 1e6}`} muted playsInline preload="metadata" aria-label="Source frame at segment start" />
        <div
          className={`crop-box ${props.disabled ? "" : "draggable"}`}
          role="slider"
          tabIndex={0}
          aria-label="Crop position"
          aria-disabled={props.disabled}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round((100 * x) / Math.max(1e-6, 1 - size.width))}
          style={{ left: `${x * 100}%`, top: `${y * 100}%`, width: `${size.width * 100}%`, height: `${size.height * 100}%` }}
          onPointerDown={(e) => {
            if (props.disabled) return;
            (e.target as HTMLElement).setPointerCapture(e.pointerId);
            drag.current = { px: e.clientX, py: e.clientY, x, y };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            const r = box.current?.getBoundingClientRect();
            if (props.disabled || !d || !r) return;
            setX(clamp(d.x + (e.clientX - d.px) / r.width, 1 - size.width));
            setY(clamp(d.y + (e.clientY - d.py) / r.height, 1 - size.height));
          }}
          onPointerUp={() => (drag.current = null)}
          onPointerCancel={() => (drag.current = null)}
          onKeyDown={(e) => {
            if (props.disabled) return;
            const step = e.shiftKey ? 0.05 : 0.01;
            if (e.key === "ArrowLeft") setX((v) => clamp(v - step, 1 - size.width));
            else if (e.key === "ArrowRight") setX((v) => clamp(v + step, 1 - size.width));
            else if (e.key === "ArrowUp") setY((v) => clamp(v - step, 1 - size.height));
            else if (e.key === "ArrowDown") setY((v) => clamp(v + step, 1 - size.height));
            else return;
            e.preventDefault();
          }}
        />
      </div>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn primary" disabled={props.disabled} onClick={() => commit(x, y)}>
          Save framing
        </button>
        <button
          className="btn"
          disabled={props.disabled}
          onClick={() => {
            setX((1 - size.width) / 2);
            setY((1 - size.height) / 2);
          }}
        >
          Center
        </button>
      </div>
    </div>
  );
}

function StylePanel(props: { comp: Composition; disabled: boolean; push: (type: string, payload: Record<string, unknown>, label: string) => void }) {
  const { comp, disabled, push } = props;
  const [style, setStyle] = useState(comp.captions.style);
  const [gain, setGain] = useState(comp.audio.gain_db);
  const changed = JSON.stringify(style) !== JSON.stringify(comp.captions.style);
  // Keep a positive caption region, including the renderer's 7% outline.
  const outline = Math.round(style.font_size_px * 0.7) / 10;
  const maxSideMargin = Math.min(1000, Math.floor((comp.canvas.width - 2 * outline - 1) / 2));
  const maxBottomMargin = Math.min(1000, Math.floor((comp.canvas.height - 1) / 2));
  const validStyle = Number.isInteger(style.font_size_px) && style.font_size_px >= 12 && style.font_size_px <= 300
    && Number.isInteger(style.safe_margin_x_px) && style.safe_margin_x_px >= 0 && style.safe_margin_x_px <= maxSideMargin
    && Number.isInteger(style.safe_margin_y_px) && style.safe_margin_y_px >= 0 && style.safe_margin_y_px <= maxBottomMargin;
  const kits = usePresetList<BrandStyle>("/v1/brand-kits");
  const [kitId, setKitId] = useState("");
  function applyKit() {
    const kit = kits?.find((k) => k.id === kitId)?.style;
    if (!kit) return;
    const name = kits!.find((k) => k.id === kitId)!.name;
    if (JSON.stringify(kit.caption) !== JSON.stringify(comp.captions.style)) push("caption.set_style", { style: kit.caption }, `Brand kit: ${name}`);
    if (kit.captions_enabled !== comp.captions.enabled) push("caption.set_enabled", { enabled: kit.captions_enabled }, kit.captions_enabled ? "Captions on" : "Captions off");
    setStyle(kit.caption);
    setKitId("");
  }
  return (
    <section className="card stack">
      <h2 id="clip-style">Captions and audio</h2>
      <div className="row" aria-label="Caption presets">
        {[{ name: "Clean", fill: "#FFFFFF", size: 56 }, { name: "Bold", fill: "#FFFFFF", size: 80 }, { name: "Highlight", fill: "#FACC15", size: 72 }].map((preset) => (
          <button key={preset.name} className="btn" disabled={disabled} onClick={() => setStyle({ ...style, fill: preset.fill, outline: "#000000", font_size_px: preset.size })}>{preset.name}</button>
        ))}
      </div>
      <div className="editor-caption-sample" style={{ color: style.fill, fontSize: style.font_size_px / 2, WebkitTextStroke: `1px ${style.outline}` }}>Your captions, your style</div>
      <p className="sub preview-note">Style sample at half size. Apply style to update the rendered clip.</p>
      {kits && kits.length > 0 && (
        <div className="row" style={{ gap: 8 }}>
          <select aria-label="Brand kit" value={kitId} disabled={disabled} onChange={(e) => setKitId(e.target.value)} style={{ flex: 1 }}>
            <option value="">Apply a brand kit…</option>
            {kits.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} (v{k.version})
              </option>
            ))}
          </select>
          <button type="button" className="btn" disabled={disabled || !kitId} onClick={applyKit}>
            Apply
          </button>
        </div>
      )}
      <label className="row" style={{ gap: 8 }}>
        <input
          type="checkbox"
          checked={comp.captions.enabled}
          disabled={disabled}
          onChange={(e) => push("caption.set_enabled", { enabled: e.target.checked }, e.target.checked ? "Captions on" : "Captions off")}
        />
        Show captions
      </label>
      <form
        className="style-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (!disabled && validStyle) push("caption.set_style", { style }, "Caption style");
        }}
      >
        <label>
          <span className="sub">Size (px)</span>
          <input type="number" min={12} max={300} value={style.font_size_px} disabled={disabled} onChange={(e) => setStyle({ ...style, font_size_px: Math.round(Number(e.target.value)) })} />
        </label>
        <label>
          <span className="sub">Text colour</span>
          <input type="color" value={style.fill} disabled={disabled} onChange={(e) => setStyle({ ...style, fill: e.target.value.toUpperCase() })} />
        </label>
        <label>
          <span className="sub">Outline colour</span>
          <input type="color" value={style.outline} disabled={disabled} onChange={(e) => setStyle({ ...style, outline: e.target.value.toUpperCase() })} />
        </label>
        <label>
          <span className="sub">Side margin (px)</span>
          <input type="number" min={0} max={maxSideMargin} value={style.safe_margin_x_px} disabled={disabled} onChange={(e) => setStyle({ ...style, safe_margin_x_px: Math.round(Number(e.target.value)) })} />
        </label>
        <label>
          <span className="sub">Bottom margin (px)</span>
          <input type="number" min={0} max={maxBottomMargin} value={style.safe_margin_y_px} disabled={disabled} onChange={(e) => setStyle({ ...style, safe_margin_y_px: Math.round(Number(e.target.value)) })} />
        </label>
        <button className="btn primary" disabled={disabled || !changed || !validStyle}>
          Apply style
        </button>
      </form>
      {!validStyle && <p className="sub" role="alert">Use a size from 12–300 px, a side margin from 0–{maxSideMargin} px and a bottom margin from 0–{maxBottomMargin} px.</p>}
      <form
        className="row"
        style={{ gap: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          push("audio.set_gain", { gain_db: gain }, `Volume ${gain > 0 ? "+" : ""}${gain} dB`);
        }}
      >
        <label className="row" style={{ gap: 8, flex: 1 }}>
          <span className="sub">Volume</span>
          <input type="range" min={-30} max={12} step={1} value={gain} disabled={disabled} onChange={(e) => setGain(Number(e.target.value))} style={{ flex: 1 }} />
          <span style={{ fontVariantNumeric: "tabular-nums", width: 56 }}>
            {gain > 0 ? "+" : ""}
            {gain} dB
          </span>
        </label>
        <button className="btn" disabled={disabled || gain === comp.audio.gain_db}>
          Apply
        </button>
      </form>
    </section>
  );
}

function ExportBox({ clipId, canEdit, revision, pending }: { clipId: string; canEdit: boolean; revision: number; pending: boolean }) {
  return (
    <div className="stack" style={{ gap: 6 }}>
      <h2>Export</h2>
      {pending ? (
        <p className="sub">Exports start once your edits are saved.</p>
      ) : (
        <p className="sub" style={{ margin: 0 }}>
          Exports render revision {revision} at full size. Later edits do not change an export.
        </p>
      )}
      <ClipExports clipId={clipId} canEdit={canEdit && !pending} revision={revision} />
    </div>
  );
}
