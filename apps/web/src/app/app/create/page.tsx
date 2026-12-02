"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, fmtBytes, fmtDuration, getOrg, newKey } from "@/lib/api";
import { useSession } from "@/lib/session";
import { hasResumable, uploadFile, type Progress } from "@/lib/upload";

interface Asset {
  id: string;
  state: string;
  failure: { code: string; message: string } | null;
  duration_us: number | null;
  width: number | null;
  height: number | null;
  original_filename: string;
  media: { proxy: { url: string } | null; thumbnail: { url: string } | null } | null;
}

const parseTime = (s: string): number | null => {
  const parts = s.trim().split(":").map(Number);
  if (!s.trim() || parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  return Math.round(parts.reduce((t, p) => t * 60 + p, 0) * 1_000_000);
};

export default function CreatePage() {
  const router = useRouter();
  const { me, canEdit } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [assetId, setAssetId] = useState<string | null>(null);
  const [asset, setAsset] = useState<Asset | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const [settings, setSettings] = useState({ language: "en", clip_min_s: 30, clip_max_s: 60, aspect: "9:16", prompt: "", start: "", end: "" });
  const [submitting, setSubmitting] = useState(false);
  const limits = me.limits;

  // Poll asset validation status after upload.
  useEffect(() => {
    if (!assetId) return;
    let stop = false;
    const tick = async () => {
      try {
        const a = await api<Asset>("GET", `/v1/assets/${assetId}`);
        if (stop) return;
        setAsset(a);
        if (a.state === "VALIDATING") setTimeout(tick, 1500);
      } catch (e) {
        if (!stop) setError(e instanceof ApiError ? e.message : "Lost track of the upload.");
      }
    };
    tick();
    return () => {
      stop = true;
    };
  }, [assetId]);

  function pick(f: File | undefined) {
    setError(null);
    if (!f) return;
    if (f.type && !limits.accepted_mime_types.includes(f.type)) return setError(`Unsupported file type (${f.type}). Use MP4, MOV, WebM or MKV.`);
    if (f.size > limits.max_source_bytes) return setError(`File is ${fmtBytes(f.size)}; the limit is ${fmtBytes(limits.max_source_bytes)}.`);
    setFile(f);
  }

  async function start() {
    if (!file) return;
    setError(null);
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      const s = await uploadFile(file, getOrg()!, setProgress, ctl.signal);
      setAssetId(s.asset_id);
    } catch (e) {
      if ((e as Error).name === "AbortError") setProgress(null);
      else setError(`${e instanceof ApiError ? e.message : "Upload failed."} You can resume — your progress is kept.`);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!asset) return;
    const startUs = settings.start ? parseTime(settings.start) : 0;
    const endUs = settings.end ? parseTime(settings.end) : asset.duration_us;
    if (startUs === null || endUs === null) return setError("Use times like 1:30 or 0:01:30.");
    setSubmitting(true);
    setError(null);
    try {
      const p = await api<{ id: string }>(
        "POST",
        "/v1/projects",
        {
          asset_id: asset.id,
          source_start_us: startUs,
          source_end_us: endUs,
          recipe: {
            language: settings.language,
            clip_min_s: settings.clip_min_s,
            clip_max_s: settings.clip_max_s,
            aspect: settings.aspect,
            ...(settings.prompt.trim() ? { prompt: settings.prompt.trim() } : {}),
          },
        },
        { "idempotency-key": newKey() },
      );
      router.push(`/app/projects/${p.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create the project.");
      setSubmitting(false);
    }
  }

  if (!canEdit) return <div className="alert warn">Your role (viewer) can't upload or process videos.</div>;
  const pct = progress ? Math.floor((progress.sentBytes / Math.max(1, progress.totalBytes)) * 100) : 0;
  const uploading = progress && progress.phase !== "done" && !assetId;

  return (
    <div className="stack" style={{ maxWidth: 820 }}>
      <div>
        <h1>New project</h1>
        <p className="sub">Upload a video, choose settings, and generate clip suggestions.</p>
      </div>

      <section className="card stack" aria-labelledby="s1">
        <h2 id="s1">1. Video</h2>
        {!assetId && (
          <>
            <div
              className={`drop${over ? " over" : ""}`}
              role="button"
              tabIndex={0}
              onClick={() => document.getElementById("file")?.click()}
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && document.getElementById("file")?.click()}
              onDragOver={(e) => (e.preventDefault(), setOver(true))}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => (e.preventDefault(), setOver(false), pick(e.dataTransfer.files[0]))}
            >
              {file ? (
                <>
                  <strong>{file.name}</strong>
                  <div className="sub">{fmtBytes(file.size)}</div>
                </>
              ) : (
                <>
                  <strong>Drop a video here or click to choose</strong>
                  <div className="sub">
                    MP4, MOV, WebM or MKV · up to {fmtBytes(limits.max_source_bytes)} and {fmtDuration(limits.max_source_duration_us)}
                  </div>
                </>
              )}
              <input id="file" type="file" accept={limits.accepted_mime_types.join(",")} hidden onChange={(e) => pick(e.target.files?.[0])} />
            </div>
            {file && !uploading && (
              <div className="row">
                <button className="btn primary" onClick={start}>
                  {hasResumable(file, getOrg()!) ? "Resume upload" : "Upload"}
                </button>
                <button className="btn" onClick={() => (setFile(null), setProgress(null))}>
                  Choose another file
                </button>
              </div>
            )}
          </>
        )}
        {uploading && progress && (
          <div className="stack" aria-live="polite">
            <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div style={{ width: `${pct}%` }} />
            </div>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <span className="sub">
                {progress.phase === "preparing" && "Preparing…"}
                {progress.phase === "uploading" && `${fmtBytes(progress.sentBytes)} of ${fmtBytes(progress.totalBytes)} (${pct}%)`}
                {progress.phase === "finalizing" && "Verifying upload…"}
              </span>
              <button className="btn" onClick={() => abort.current?.abort()}>
                Pause
              </button>
            </div>
            {progress.retrying && <div className="alert warn">{progress.retrying}</div>}
          </div>
        )}
        {asset && (
          <div className="stack" aria-live="polite">
            {asset.state === "VALIDATING" && <div className="alert info">Checking the video and preparing a preview… This can take a while for long videos.</div>}
            {asset.state === "FAILED" && <div className="alert bad">{asset.failure?.message ?? "This video could not be processed."}</div>}
            {asset.state === "READY" && (
              <>
                {asset.media?.proxy && <video src={asset.media.proxy.url} controls preload="metadata" poster={asset.media.thumbnail?.url} />}
                <div className="sub">
                  {asset.original_filename} · {fmtDuration(asset.duration_us)} · {asset.width}×{asset.height}
                </div>
              </>
            )}
          </div>
        )}
      </section>

      <form className="card stack" aria-labelledby="s2" onSubmit={submit}>
        <h2 id="s2">2. Settings</h2>
        <div className="grid2">
          <label>
            Spoken language
            <select value={settings.language} onChange={(e) => setSettings({ ...settings, language: e.target.value })}>
              <option value="en">English</option>
              <option value="hi">Hindi / Hinglish (experimental)</option>
              <option value="auto">Detect automatically</option>
            </select>
          </label>
          <label>
            Aspect ratio
            <select value={settings.aspect} onChange={(e) => setSettings({ ...settings, aspect: e.target.value })}>
              <option value="9:16">9:16 vertical</option>
              <option value="1:1">1:1 square</option>
              <option value="16:9">16:9 landscape</option>
            </select>
          </label>
          <label>
            Shortest clip (seconds)
            <input type="number" min={15} max={180} value={settings.clip_min_s} onChange={(e) => setSettings({ ...settings, clip_min_s: Number(e.target.value) })} />
          </label>
          <label>
            Longest clip (seconds)
            <input type="number" min={15} max={180} value={settings.clip_max_s} onChange={(e) => setSettings({ ...settings, clip_max_s: Number(e.target.value) })} />
          </label>
          <label>
            Process from <span className="hint">Optional, e.g. 2:30</span>
            <input value={settings.start} placeholder="Start of video" onChange={(e) => setSettings({ ...settings, start: e.target.value })} />
          </label>
          <label>
            Process until <span className="hint">Optional</span>
            <input value={settings.end} placeholder="End of video" onChange={(e) => setSettings({ ...settings, end: e.target.value })} />
          </label>
        </div>
        <label>
          Topic focus <span className="hint">Optional: what should the clips be about?</span>
          <textarea maxLength={500} value={settings.prompt} onChange={(e) => setSettings({ ...settings, prompt: e.target.value })} />
        </label>
        {error && (
          <div className="alert bad" role="alert">
            {error}
          </div>
        )}
        <div className="row">
          <button className="btn primary" type="submit" disabled={asset?.state !== "READY" || submitting}>
            {submitting ? "Creating…" : "Create project"}
          </button>
          {asset?.state !== "READY" && <span className="sub">Available once the video is uploaded and checked.</span>}
        </div>
      </form>
    </div>
  );
}
