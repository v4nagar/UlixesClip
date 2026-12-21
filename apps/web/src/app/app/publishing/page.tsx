"use client";

import {Calendar} from "./Calendar";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, newKey } from "@/lib/api";
import { useSession } from "@/lib/session";

interface Account {
  id: string;
  display_name: string;
  external_account_id: string;
  status: "connected" | "needs_reauth" | "disconnected";
  created_at: string;
}
interface Publishing {
  configured: boolean;
  missing: string[];
  worker?: { overdue_posts: number; oldest_due_at: string | null };
  can_publish: boolean;
  scopes: string[];
  accounts: Account[];
}
interface Task {
  id: string;
  asset_id: string | null;
  export_id: string | null;
  clip_id: string | null;
  clip_title: string;
  revision: number | null;
  account_id: string;
  account_name: string;
  account_status: string;
  metadata: { title: string; description: string; privacy: string };
  state: string;
  scheduled_at: string | null;
  timezone: string | null;
  scheduled_local: string | null;
  upload_bytes: number | null;
  upload_acked: number;
  external_id: string | null;
  external_url: string | null;
  last_error: { code: string; message: string } | null;
  published_at: string | null;
  created_at: string;
}
interface ReadyExport {
  id: string;
  clip_title: string;
  project_title: string;
  revision: number;
  state: string;
  preset: { width: number; height: number };
}

const CONNECT_MSG: Record<string, { ok: boolean; text: string }> = {
  ok: { ok: true, text: "YouTube channel connected." },
  denied: { ok: false, text: "You declined access at Google; nothing was connected." },
  invalid: { ok: false, text: "That connection link expired or was already used. Start again." },
  failed: { ok: false, text: "Google could not complete the connection. Try again." },
  forbidden: { ok: false, text: "You need editor rights in this workspace to connect accounts." },
  missing_scopes: { ok: false, text: "Google did not grant upload permission. Connect again and allow every requested permission." },
  no_channel: { ok: false, text: "That Google account has no YouTube channel. Create one, then connect again." },
  signed_out: { ok: false, text: "Your UlixesClip session ended during the connection. Sign in and connect again." },
};

const STATE_HELP: Record<string, string> = {
  DRAFT: "Waiting for approval",
  APPROVED: "Approved; choose when to publish",
  SCHEDULED: "Will upload at the scheduled time",
  UPLOADING: "Uploading to YouTube",
  PLATFORM_PROCESSING: "Uploaded; YouTube is processing",
  PUBLISHED: "On YouTube",
  NEEDS_REAUTH: "Reconnect the channel, then retry",
  RETRY_WAIT: "Temporary problem; retrying automatically",
  FAILED: "Did not publish",
  CANCELED: "Canceled",
  UNKNOWN_EXTERNAL_RESULT: "Outcome unknown: check the channel",
};

function badge(state: string) {
  if (state === "PUBLISHED") return "badge ok";
  if (["FAILED", "NEEDS_REAUTH", "UNKNOWN_EXTERNAL_RESULT"].includes(state)) return "badge bad";
  if (["DRAFT", "APPROVED", "CANCELED"].includes(state)) return "badge";
  return "badge run";
}

const errText = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

export default function PublishingPage() {
  const { org,me } = useSession();
  const canEdit = org.role !== "viewer";
  const [p, setP] = useState<Publishing | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [studioId, setStudioId] = useState("");
  const pendingKey = "youtube-source:" + org.id;
  const [preselect, setPreselect] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [pub, t] = await Promise.all([api<Publishing>("GET", "/v1/publishing"), api<{ items: Task[] }>("GET", "/v1/publish-tasks?limit=50")]);
      setP(pub);
      setTasks(t.items);
    } catch (e) {
      setError(errText(e, "Failed to load publishing."));
    }
  }, []);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const c = q.get("connect");
    if (c) setNotice(CONNECT_MSG[c] ?? { ok: false, text: "The connection did not complete." });
    if (c) {
      const pending = sessionStorage.getItem(pendingKey);
      sessionStorage.removeItem(pendingKey);
      q.delete("connect");
      if (pending) new URLSearchParams(pending).forEach((value, key) => q.set(key, value));
      window.history.replaceState(null, "", window.location.pathname + (q.size ? "?" + q : ""));
    }
    setStudioId(q.get("studio") || "");
    setPreselect(q.get("export"));
    load();
  }, [load, pendingKey]);

  // Keep in-flight tasks fresh.
  const active = tasks.some((t) => ["SCHEDULED", "UPLOADING", "PLATFORM_PROCESSING", "RETRY_WAIT"].includes(t.state));
  useEffect(() => {
    if (!active) return;
    const h = setInterval(load, 5000);
    return () => clearInterval(h);
  }, [active, load]);

  async function run(fn: () => Promise<unknown>, ok?: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice({ ok: true, text: ok });
      await load();
    } catch (e) {
      setError(errText(e, "That didn't work."));
    } finally {
      setBusy(false);
      window.scrollTo({ top: 0, behavior: "smooth" }); // the outcome banner is at the top
    }
  }

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ url: string }>("POST", "/v1/social/youtube/connect");
      sessionStorage.setItem(pendingKey, window.location.search);
      window.location.assign(r.url); // Google's consent screen; it returns to /api/v1/social/youtube/callback
    } catch (e) {
      setError(errText(e, "Could not start the connection."));
      setBusy(false);
    }
  }

  if (!p) return error ? <div className="alert bad">{error}</div> : <p className="sub">Loading…</p>;
  const connected = p.accounts.filter((a) => a.status === "connected");

  return (
    <div className="stack" style={{ maxWidth: 1000 }}>
      <div>
        <h1>Publishing</h1>
        <p className="sub">Send finished exports and Studio edits to YouTube. Every post is approved by someone with publishing rights before it can be scheduled.</p>
      </div>

      {!p.configured && (
        <div className="alert warn">
          <strong>YouTube publishing is not set up in this deployment.</strong> An operator needs to add {p.missing.join(", ")} to the server environment (see README,
          &ldquo;Publishing to YouTube&rdquo;). Until then nothing can be connected or posted.
        </div>
      )}
      {p.configured && (p.worker?.overdue_posts ?? 0) > 0 && (
        <div className="alert warn" role="status">
          <strong>
            {p.worker!.overdue_posts === 1 ? "1 post is" : `${p.worker!.overdue_posts} posts are`} past due and waiting for the publishing worker.
          </strong>{" "}
          Due since {new Date(p.worker!.oldest_due_at!).toLocaleString()}. The worker that uploads to YouTube is not running; an operator needs to start it
          (<code>pnpm dev:integrations</code>, or <code>pnpm start:integrations</code> in production). Posts go out automatically once it runs.
        </div>
      )}
      {notice && (
        <div className={`alert ${notice.ok ? "info" : "bad"}`} role="status">
          {notice.text}
        </div>
      )}
      {error && (
        <div className="alert bad" role="alert">
          {error}
        </div>
      )}

      <Calendar key={org.id+me.user.id} scope={org.id+":"+me.user.id} tasks={tasks}/>
      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2>YouTube channels</h2>
          {p.configured && canEdit && (
            <button className="btn primary" disabled={busy} onClick={connect}>
              Connect a YouTube channel
            </button>
          )}
        </div>
        {p.accounts.length === 0 ? (
          <p className="sub" style={{ margin: 0 }}>
            No channels connected. Connecting opens Google&rsquo;s consent screen; UlixesClip asks only to upload videos and read the channel name.
          </p>
        ) : (
          <table className="table">
            <tbody>
              {p.accounts.map((a) => (
                <tr key={a.id}>
                  <td style={{ overflowWrap: "anywhere" }}>
                    {a.display_name}
                    <div className="sub" style={{ fontSize: "0.8rem" }}>
                      {a.external_account_id}
                    </div>
                  </td>
                  <td>
                    <span className={a.status === "connected" ? "badge ok" : a.status === "needs_reauth" ? "badge bad" : "badge"}>
                      {a.status === "needs_reauth" ? "needs reconnecting" : a.status}
                    </span>
                  </td>
                  <td style={{ textAlign: "right" }}>
                    {canEdit && p.configured && a.status !== "connected" && (
                      <button className="btn small" disabled={busy} onClick={connect}>
                        Reconnect
                      </button>
                    )}
                    {canEdit && a.status !== "disconnected" && (
                      <button
                        className="btn small danger"
                        disabled={busy}
                        onClick={() =>
                          confirm(`Disconnect ${a.display_name}? Access is revoked at Google, and scheduled posts to it will wait for a reconnect.`) &&
                          run(() => api("POST", `/v1/social/accounts/${a.id}/disconnect`), "Disconnected and access revoked.")
                        }
                      >
                        Disconnect
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {canEdit && connected.length > 0 && <NewTask key={studioId || preselect} studioId={studioId} accounts={connected} preselect={preselect} onCreated={() => {
        window.history.replaceState(null, "", window.location.pathname);
        setStudioId("");
        setPreselect(null);
        void run(async () => {}, "Draft created. It needs approval before it can be scheduled.");
      }} />}

      <section className="card stack" style={{ padding: 0 }}>
        <h2 style={{ padding: "16px 16px 0" }}>Posts</h2>
        {!p.can_publish && canEdit && (
          <p className="sub" style={{ padding: "0 16px", margin: 0 }}>
            You can prepare drafts. Approving, scheduling and canceling need an owner or admin, or an editor with publishing permission.
          </p>
        )}
        {tasks.length === 0 ? (
          <div className="empty">
            <p>No posts yet.</p>
            <Link className="btn" href="/app/exports">
              Choose an export
            </Link>
          </div>
        ) : (
          <div className="stack" style={{ padding: 16, gap: 12 }}>
            {tasks.map((t) => (
              <TaskRow key={t.id} t={t} canEdit={canEdit} canPublish={p.can_publish} busy={busy} run={run} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function NewTask({ studioId, accounts, preselect, onCreated }: { studioId: string; accounts: Account[]; preselect: string | null; onCreated: () => void }) {
  const [video, setVideo] = useState<{ original_filename: string; media?: { proxy?: { url: string } }; retention_until?: string } | null>(null);
  const [exports, setExports] = useState<ReadyExport[] | null>(null);
  const [exportId, setExportId] = useState("");
  const [accountId, setAccountId] = useState(accounts[0]!.id);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [privacy, setPrivacy] = useState("private");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(newKey);

  useEffect(() => {
    if (studioId) {
      let active = true;
      let timer: ReturnType<typeof setTimeout>;
      async function check() {
        try {
          if (!/^[a-f0-9-]{36}$/i.test(studioId)) throw Error();
          const v = await api<NonNullable<typeof video> & { state: string; failure?: { message: string } }>("GET", "/v1/assets/" + studioId);
          if (!active) return;
          if (v.state === "READY") {
            setVideo(v);
            setTitle((prev) => prev || v.original_filename.replace(/\.mp4$/i, "").slice(0, 100));
          } else if (v.state === "VALIDATING") {
            timer = setTimeout(check, 2500);
          } else setErr(v.failure?.message || "Video validation failed.");
        } catch {
          if (active) setErr("Could not load this Studio video. Refresh to retry.");
        }
      }
      void check();
      return () => { active = false; clearTimeout(timer); };
    }
    api<{ items: ReadyExport[] }>("GET", "/v1/exports?limit=50")
      .then((r) => {
        const ready = r.items.filter((e) => e.state === "READY");
        setExports(ready);
        const pick = ready.find((e) => e.id === preselect) ?? null;
        if (pick) {
          setExportId(pick.id);
          setTitle(pick.clip_title.slice(0, 100));
        }
      })
      .catch(() => setExports([]));
  }, [preselect, studioId]);

  const bad = /[<>]/.test(title) || /[<>]/.test(description);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api("POST", "/v1/publish-tasks", { ...(studioId ? { asset_id: studioId } : { export_id: exportId }), account_id: accountId, title: title.trim(), description: description.trim(), privacy }, { "idempotency-key": key });
      setKey(newKey());
      setTitle("");
      setDescription("");
      setExportId("");
      onCreated();
    } catch (e2) {
      setErr(errText(e2, "Could not create the draft."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack" onSubmit={submit}>
      <h2>New post</h2>
      {exports && exports.length === 0 ? (
        <p className="sub" style={{ margin: 0 }}>
          No finished exports yet. Export a clip first; only finished exports can be posted.
        </p>
      ) : (
        <>
          <div className="grid2">
            {studioId ? (
              <div className="stack">
                <strong>{video?.original_filename ?? (err ? "Studio video unavailable" : "Checking your Studio video…")}</strong>
                {video?.media?.proxy && <video style={{ maxHeight: 300, width: "100%" }} controls src={video.media.proxy.url} />}
                {video?.retention_until && <small>Publish before {new Date(video.retention_until).toLocaleString()} when this copy expires.</small>}
              </div>
            ) : <label>
              Export
              <select
                required
                value={exportId}
                onChange={(e) => {
                  setExportId(e.target.value);
                  const x = exports?.find((y) => y.id === e.target.value);
                  if (x && !title) setTitle(x.clip_title.slice(0, 100));
                }}
              >
                <option value="">Choose a finished export…</option>
                {(exports ?? []).map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.clip_title} · rev {x.revision} · {x.preset.width}×{x.preset.height} ({x.project_title})
                  </option>
                ))}
              </select>
            </label>}
            <label>
              Channel
              <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.display_name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Title <span className="sub">({title.length}/100)</span>
            <input required maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label>
            Description <span className="sub">({description.length}/5000)</span>
            <textarea maxLength={5000} rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <label style={{ maxWidth: 240 }}>
            Visibility on YouTube
            <select value={privacy} onChange={(e) => setPrivacy(e.target.value)}>
              <option value="private">Private</option>
              <option value="unlisted">Unlisted</option>
              <option value="public">Public</option>
            </select>
          </label>
          {bad && <div className="alert warn">YouTube does not allow &lt; or &gt; in titles or descriptions.</div>}
          {err && <div className="alert bad">{err}</div>}
          <div className="row">
            <button className="btn primary" disabled={busy || (studioId ? !video : !exportId) || !title.trim() || bad}>
              {busy ? "Saving…" : "Save as draft"}
            </button>
          </div>
        </>
      )}
    </form>
  );
}

function zones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return [];
  }
}

function TaskRow({ t, canEdit, canPublish, busy, run }: { t: Task; canEdit: boolean; canPublish: boolean; busy: boolean; run: (fn: () => Promise<unknown>, ok?: string) => Promise<void> }) {
  const [mode, setMode] = useState<"none" | "schedule" | "resolve">("none");
  const pct = t.upload_bytes ? Math.round((t.upload_acked / t.upload_bytes) * 100) : null;
  const post = (path: string, body?: unknown, ok?: string) => run(() => api("POST", `/v1/publish-tasks/${t.id}/${path}`, body), ok);

  return (
    <div className="card stack" style={{ gap: 8 }}>
      <div className="row" style={{ justifyContent: "space-between", alignItems: "start" }}>
        <div style={{ minWidth: 0 }}>
          <strong style={{ overflowWrap: "anywhere" }}>{t.metadata.title}</strong>
          <div className="sub" style={{ fontSize: "0.85rem" }}>
            {t.asset_id ? "Studio · " + t.clip_title : <><Link href={`/app/clips/${t.clip_id}`}>{t.clip_title}</Link> · revision {t.revision}</>} · {t.account_name} · {t.metadata.privacy}
          </div>
        </div>
        <div style={{ textAlign: "right" }}>
          <span className={badge(t.state)}>{t.state.replaceAll("_", " ").toLowerCase()}</span>
          <div className="sub" style={{ fontSize: "0.8rem" }}>
            {STATE_HELP[t.state] ?? ""}
          </div>
        </div>
      </div>

      {t.scheduled_at && ["SCHEDULED", "RETRY_WAIT", "UPLOADING"].includes(t.state) && (
        <div className="sub" style={{ fontSize: "0.85rem" }}>
          {t.scheduled_local ? `Scheduled for ${t.scheduled_local.replace("T", " ")} ${t.timezone}` : "Publishing now"} · {new Date(t.scheduled_at).toLocaleString()} your time
        </div>
      )}
      {t.state === "UPLOADING" && pct !== null && (
        <div className="bar" aria-label={`Upload ${pct}%`}>
          <div style={{ width: `${pct}%` }} />
        </div>
      )}
      {t.external_url && (
        <div className="sub" style={{ fontSize: "0.85rem" }}>
          YouTube video:{" "}
          <a href={t.external_url} target="_blank" rel="noreferrer">
            {t.external_id}
          </a>
          {t.published_at && ` · published ${new Date(t.published_at).toLocaleString()}`}
        </div>
      )}
      {t.last_error && t.state !== "PUBLISHED" && <div className={`alert ${t.state === "RETRY_WAIT" ? "info" : "bad"}`}>{t.last_error.message}</div>}

      {canEdit && (
        <div className="row" style={{ gap: 6 }}>
          {t.state === "DRAFT" && canPublish && (
            <button className="btn small primary" disabled={busy} onClick={() => post("approve", undefined, "Approved.")}>
              Approve
            </button>
          )}
          {t.state === "APPROVED" && canPublish && (
            <button className="btn small primary" disabled={busy} onClick={() => setMode(mode === "schedule" ? "none" : "schedule")}>
              Schedule…
            </button>
          )}
          {["NEEDS_REAUTH", "FAILED", "RETRY_WAIT"].includes(t.state) && canPublish && (
            <button className="btn small" disabled={busy || t.account_status !== "connected"} title={t.account_status !== "connected" ? "Reconnect the channel first" : undefined} onClick={() => post("retry", undefined, "Queued again.")}>
              Retry now
            </button>
          )}
          {t.state === "PLATFORM_PROCESSING" && canPublish && (
            <button className="btn small" disabled={busy} onClick={() => post("retry", undefined, "Checking with YouTube.")}>
              Check again
            </button>
          )}
          {t.state === "UNKNOWN_EXTERNAL_RESULT" && canPublish && (
            <button className="btn small primary" disabled={busy} onClick={() => setMode(mode === "resolve" ? "none" : "resolve")}>
              Resolve…
            </button>
          )}
          {(t.state === "DRAFT" || (canPublish && ["APPROVED", "SCHEDULED", "NEEDS_REAUTH", "RETRY_WAIT", "FAILED"].includes(t.state))) && (
            <button className="btn small danger" disabled={busy} onClick={() => confirm("Cancel this post?") && post("cancel", undefined, "Canceled.")}>
              Cancel
            </button>
          )}
        </div>
      )}
      {mode === "schedule" && <ScheduleForm taskId={t.id} busy={busy} onDone={(ok) => run(async () => setMode("none"), ok)} />}
      {mode === "resolve" && <ResolveForm busy={busy} post={(body, ok) => post("resolve", body, ok).then(() => setMode("none"))} />}
    </div>
  );
}

function ScheduleForm({ taskId, busy, onDone }: { taskId: string; busy: boolean; onDone: (ok: string) => Promise<void> }) {
  const tzList = useMemo(zones, []);
  const [local, setLocal] = useState("");
  const [tz, setTz] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [problem, setProblem] = useState<{ text: string; candidates?: string[] } | null>(null);
  const [sending, setSending] = useState(false);

  // Called directly (not through the page's `run`) so daylight-saving answers can be handled in this form.
  async function send(body: Record<string, unknown>, ok: string) {
    setSending(true);
    setProblem(null);
    try {
      await api("POST", `/v1/publish-tasks/${taskId}/schedule`, body);
      await onDone(ok);
    } catch (e) {
      if (e instanceof ApiError && e.code === "schedule.ambiguous_time") setProblem({ text: e.message, candidates: e.details.candidates as string[] });
      else setProblem({ text: errText(e, "Could not schedule.") });
    } finally {
      setSending(false);
    }
  }
  const schedule = (fold?: "earlier" | "later") => send({ local, timezone: tz, ...(fold ? { fold } : {}) }, `Scheduled for ${local.replace("T", " ")} ${tz}.`);

  return (
    <div className="stack" style={{ gap: 8, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
      <div className="row" style={{ alignItems: "end" }}>
        <button className="btn small primary" disabled={busy || sending} onClick={() => send({ when: "now" }, "Publishing now.")}>
          Publish now
        </button>
        <span className="sub">or at</span>
        <label>
          Local date and time
          <input type="datetime-local" value={local} onChange={(e) => (setLocal(e.target.value), setProblem(null))} />
        </label>
        <label>
          Time zone
          <input list="tz-list" value={tz} onChange={(e) => (setTz(e.target.value), setProblem(null))} style={{ minWidth: 200 }} />
          <datalist id="tz-list">
            {tzList.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
        </label>
        <button className="btn small" disabled={busy || sending || !local || !tz} onClick={() => schedule()}>
          Schedule
        </button>
      </div>
      {problem && (
        <div className="alert warn">
          {problem.text}
          {problem.candidates && (
            <div className="row" style={{ marginTop: 8, gap: 6 }}>
              {(["earlier", "later"] as const).map((f, i) => (
                <button key={f} className="btn small" disabled={busy || sending} onClick={() => schedule(f)}>
                  The {f} one ({new Date(problem.candidates![i]!).toISOString().slice(11, 16)} UTC)
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ResolveForm({ busy, post }: { busy: boolean; post: (body: unknown, ok: string) => Promise<void> }) {
  const [vid, setVid] = useState("");
  const id = vid.trim().replace(/^.*(?:v=|youtu\.be\/|shorts\/)([\w-]{6,})\S*$/, "$1");
  return (
    <div className="stack" style={{ gap: 8, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
      <p className="sub" style={{ margin: 0 }}>
        The whole file reached YouTube, but YouTube no longer reports what happened. Open the channel in YouTube Studio and look for this video before deciding;
        UlixesClip will not upload it again on its own.
      </p>
      <div className="row" style={{ alignItems: "end" }}>
        <label style={{ flex: "1 1 260px" }}>
          Video link or id, if you found it
          <input value={vid} onChange={(e) => setVid(e.target.value)} placeholder="https://www.youtube.com/watch?v=…" />
        </label>
        <button className="btn small primary" disabled={busy || !/^[\w-]{6,20}$/.test(id)} onClick={() => post({ outcome: "published", video_id: id }, "Recorded; checking it with YouTube.")}>
          It&rsquo;s there
        </button>
        <button
          className="btn small"
          disabled={busy}
          onClick={() => confirm("Confirm the video is NOT on the channel. The post goes back to Approved so it can be scheduled again.") && post({ outcome: "not_published" }, "Back to approved.")}
        >
          It&rsquo;s not there
        </button>
      </div>
    </div>
  );
}
