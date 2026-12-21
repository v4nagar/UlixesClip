"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, fmtBytes, fmtDuration, getOrg, newKey } from "@/lib/api";
import {readPreferences,pickVersion} from "@/lib/preferences";
import { useSession } from "@/lib/session";
import { type BrandStyle, CaptionSample, DEFAULT_RECIPE, describeRecipe, type PresetItem, type RecipeParams, usePresetList } from "@/lib/presets";
import { RecipeFields, recipeProblem } from "@/lib/recipeFields";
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
  const { me, org,canEdit } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [assetId, setAssetId] = useState<string | null>(null);
  const [asset, setAsset] = useState<Asset | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const [range, setRange] = useState({ start: "", end: "" });
  const recipes = usePresetList<RecipeParams>("/v1/recipes");
  const kits = usePresetList<BrandStyle>("/v1/brand-kits");
  const [recipeId, setRecipeId] = useState<string>(""); // "" = custom settings
  const [custom, setCustom] = useState<RecipeParams>(DEFAULT_RECIPE);
  const [kitId, setKitId] = useState<string>("");
  const [loaded,setLoaded]=useState(false);
 const [notice,setNotice]=useState("");
 useEffect(()=>{
 if(!recipes||!kits||loaded)return;
 const prefs=readPreferences(me.user.id+":"+org.id),q=new URLSearchParams(location.search);
 const recipe=q.get("recipe")??prefs.params,brand=q.get("brand")??prefs.style;
 const a=pickVersion(recipes,recipe),b=pickVersion(kits,brand);
 setRecipeId(a);setKitId(b);
 if((recipe&&!a)||(brand&&!b))setNotice("A selected preset is unavailable. Review the settings before creating your project.");
 setLoaded(true)
 },[recipes,kits,loaded,me.user.id,org.id]);
  const [usage, setUsage] = useState<{ available: number; estimate: { units: number } | null } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const limits = me.limits;
  const [plan, setPlan] = useState<{ plan: string; max_source_minutes: number } | null>(null);
  useEffect(() => {
    api<{ entitlements: { plan: string; max_source_minutes: number } }>("GET", "/v1/billing")
      .then((b) => setPlan(b.entitlements))
      .catch(() => setPlan(null));
  }, []);

  // Selected interval → processing-unit estimate from the API's policy (spec §11).
  const interval = (() => {
    if (asset?.state !== "READY" || !asset.duration_us) return null;
    const s0 = range.start ? parseTime(range.start) : 0;
    const e0 = range.end ? parseTime(range.end) : asset.duration_us;
    return s0 === null || e0 === null || e0 <= s0 ? null : { start: s0, end: Math.min(e0, asset.duration_us) };
  })();
  const span = interval ? interval.end - interval.start : null;
  useEffect(() => {
    if (!span) return setUsage(null);
    const t = setTimeout(() => {
      api<{ available: number; estimate: { units: number } | null }>("GET", `/v1/usage?duration_us=${span}`)
        .then(setUsage)
        .catch(() => setUsage(null));
    }, 300);
    return () => clearTimeout(t);
  }, [span]);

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
    if (!asset||!loaded||submitting) return;
    const startUs = range.start ? parseTime(range.start) : 0;
    const endUs = range.end ? parseTime(range.end) : asset.duration_us;
    if (startUs === null || endUs === null) return setError("Use times like 1:30 or 0:01:30.");
    if (!recipeId) {
      const problem = recipeProblem(custom);
      if (problem) return setError(problem);
    }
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
          ...(recipeId ? { recipe_id: recipeId } : { recipe: custom.prompt?.trim() ? { ...custom, prompt: custom.prompt.trim() } : (({ prompt: _p, ...r }) => r)(custom) }),
          ...(kitId ? { brand_kit_id: kitId } : {}),
        },
        { "idempotency-key": newKey() },
      );
      router.push(`/app/projects/${p.id}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === "credits.insufficient")
        setError(`${err.message} Ask a workspace admin for more units, or process a shorter part of the video.`);
      else setError(err instanceof ApiError ? err.message : "Could not create the project.");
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
        {notice&&<p role="status" className="alert info">{notice}</p>}
        <fieldset disabled={!loaded||submitting} className="stack" style={{border:0,padding:0,margin:0,minWidth:0}}>
        <label>
          Recipe <span className="hint">Saved settings, or choose your own</span>
          <select value={recipeId} onChange={(e) => setRecipeId(e.target.value)}>
            <option value="">Custom settings</option>
            {(recipes ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} (v{r.version})
              </option>
            ))}
          </select>
        </label>
        {recipeId ? (
          <div className="row"><p className="sub" style={{ margin: 0 }}>
            {describeRecipe((recipes ?? []).find((r) => r.id === recipeId)?.params ?? DEFAULT_RECIPE)}
          </p><button className="btn small" type="button" onClick={()=>{setCustom(recipes?.find(r=>r.id===recipeId)?.params??DEFAULT_RECIPE);setRecipeId("")}}>Customize for this project</button></div>
        ) : (
          <RecipeFields value={custom} onChange={setCustom} disabled={submitting} />
        )}
        <div className="grid2">
          <label>
            Process from <span className="hint">Optional, e.g. 2:30</span>
            <input value={range.start} placeholder="Start of video" onChange={(e) => setRange({ ...range, start: e.target.value })} />
          </label>
          <label>
            Process until <span className="hint">Optional</span>
            <input value={range.end} placeholder="End of video" onChange={(e) => setRange({ ...range, end: e.target.value })} />
          </label>
        </div>
        <BrandPicker aspect={recipes?.find(r=>r.id===recipeId)?.params?.aspect??custom.aspect} kits={kits} value={kitId} onChange={setKitId} />
        </fieldset>
        {plan && span && span > plan.max_source_minutes * 60_000_000 && (
          <div className="alert bad" aria-live="polite">
            The {plan.plan} plan processes up to {plan.max_source_minutes} minutes per project. Choose a shorter range with &ldquo;Process from/until&rdquo;
            {plan.plan === "free" ? ", or an owner can upgrade in Settings → Billing" : ""}.
          </div>
        )}
        {usage?.estimate && (
          <div className={`alert ${usage.estimate.units > usage.available ? "bad" : "info"}`} aria-live="polite">
            Processing {fmtDuration(span)} uses <strong>{usage.estimate.units}</strong> unit{usage.estimate.units === 1 ? "" : "s"} of {usage.available} available.
            {usage.estimate.units > usage.available && " That's more than this workspace has left."} Units are returned if processing fails or is canceled.
          </div>
        )}
        {error && (
          <div className="alert bad" role="alert">
            {error}
          </div>
        )}
        <div className="row">
          <button className="btn primary" type="submit" disabled={!loaded||asset?.state !== "READY" || submitting}>
            {submitting ? "Creating…" : "Create project"}
          </button>
          {asset?.state !== "READY" && <span className="sub">Available once the video is uploaded and checked.</span>}
        </div>
      </form>
    </div>
  );
}

function BrandPicker({ kits, value, onChange,aspect }: { aspect:RecipeParams["aspect"];kits: PresetItem<BrandStyle>[] | null; value: string; onChange: (id: string) => void }) {
  const kit = kits?.find((k) => k.id === value);
  return (
    <div className="row" style={{ alignItems: "start" }}>
      <label style={{ flex: "1 1 240px" }}>
        Brand kit <span className="hint">Caption style for the clips</span>
        <select value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">Default captions</option>
          {(kits ?? []).map((k) => (
            <option key={k.id} value={k.id}>
              {k.name} (v{k.version})
            </option>
          ))}
        </select>
      </label>
      {kit?.style && <CaptionSample aspect={aspect} style={kit.style.caption} enabled={kit.style.captions_enabled} />}
    </div>
  );
}
