import type { Sql } from "postgres";
import type { Config } from "../config.js";
import type { ObjectStorage } from "../storage.js";
import { accessToken, markNeedsReauth, NeedsReauth } from "./accounts.js";
import { defer, finish, heartbeat, type Job, retryOrFail } from "./queue.js";
import { open, seal } from "./seal.js";
import { ProviderError } from "./stripe.js";
import type { GoogleClient } from "./youtube.js";

/**
 * Executes one publish.upload job for a publish task (spec §12, PUB-01).
 *
 * No blind retries: the resumable session URI is stored before any byte is sent, every attempt first asks YouTube for
 * that session's status, and `final_chunk_sent` is set before the last chunk leaves. If a reply is lost after the last
 * chunk, the status check returns the video (completed) or the stored range (resume). Only when YouTube can no longer
 * answer (session expired) after the last chunk went out is the task marked UNKNOWN_EXTERNAL_RESULT for a person.
 */
/** Chunk size: a multiple of 256 KiB, as the resumable protocol requires (tests lower it to exercise multi-chunk resume). */
export const uploadTuning = { chunkBytes: 8 * 1024 * 1024 };
const MAX_POLLS = 120; // ~1 h at 30 s
const POLL_SECONDS = 30;

interface Task {
  organization_id: string;
  id: string;
  state: string;
  account_id: string;
  export_id: string | null;
  asset_id: string | null;
  metadata: { title: string; description: string; privacy: string };
  upload_session: string | null;
  upload_bytes: number | null;
  upload_acked: number;
  final_chunk_sent: boolean;
  external_id: string | null;
  poll_count: number;
}

const TRANSIENT = new Set(["youtube.rateLimitExceeded", "youtube.userRateLimitExceeded", "youtube.backendError", "youtube.internalError"]);
const ACTIVE = new Set(["SCHEDULED", "UPLOADING", "PLATFORM_PROCESSING", "RETRY_WAIT"]);
const sessionAad = (t: Task) => `publish_session:${t.organization_id}:${t.id}`;

export class UnknownResult extends Error {}

/** One log line per publish step: task, job attempt and what happened (never tokens or session URIs). */
export function plog(t: { id: string } | string, job: { id: string; attempt: number } | null, event: string, extra: Record<string, unknown> = {}) {
  const line = { at: new Date().toISOString(), task: typeof t === "string" ? t : t.id, job: job?.id, attempt: job?.attempt, event, ...extra };
  (event.endsWith("failed") || event === "error" ? console.error : console.log)(`[publish] ${JSON.stringify(line)}`);
}

export async function runPublishJob(sql: Sql, cfg: Config, storage: ObjectStorage, google: GoogleClient, job: Job): Promise<string> {
  const [t] = await sql<Task[]>`
    SELECT organization_id, id, state, account_id, asset_id, export_id, metadata, upload_session, upload_bytes::int AS upload_bytes,
           upload_acked::int AS upload_acked, final_chunk_sent, external_id, poll_count
    FROM publish_tasks WHERE organization_id = ${job.organization_id} AND id = ${job.resource_id}`;
  if (!t || !ACTIVE.has(t.state)) {
    plog(job.resource_id, job, "skipped", { state: t?.state ?? "missing" });
    await finish(sql, job, "SUCCEEDED", { skipped: t?.state ?? "missing" });
    return "skipped";
  }
  const set = (fields: Record<string, unknown>) =>
    sql`UPDATE publish_tasks SET ${sql(fields as never)}, updated_at = now() WHERE organization_id = ${t.organization_id} AND id = ${t.id}`;

  plog(t, job, "start", { state: t.state, resumed_upload: !!t.upload_session, acked: t.upload_acked, external_id: t.external_id });
  try {
    if (!t.external_id) {
      const [e] = await sql<{ object_key: string | null; deleted_at: Date | null; state: string }[]>`
        SELECT object_key, deleted_at, state FROM exports WHERE organization_id = ${t.organization_id} AND id = ${t.export_id}
        UNION ALL SELECT object_key, deleted_at, state FROM assets WHERE organization_id = ${t.organization_id} AND id = ${t.asset_id}`;
      if (!e || e.deleted_at || e.state !== "READY" || !e.object_key) {
        if (!t.final_chunk_sent) {
          await set({ state: "CANCELED", last_error: sql.json({ code: "publish.export_gone", message: "The video was deleted before it was uploaded." }) });
          await finish(sql, job, "SUCCEEDED", { state: "CANCELED" });
          return "CANCELED";
        }
      }
      const token = await accessToken(sql, cfg, google, t.organization_id, t.account_id);
      const videoId = await upload(sql, cfg, storage, google, job, t, token, e?.object_key ?? null, set);
      plog(t, job, "uploaded", { video_id: videoId });
      await set({ state: "PLATFORM_PROCESSING", external_id: videoId, external_url: `https://www.youtube.com/watch?v=${videoId}`, upload_session: null, last_error: null });
      t.external_id = videoId;
    }
    // Processing on YouTube: poll videos.list until processed/failed/rejected.
    const token = await accessToken(sql, cfg, google, t.organization_id, t.account_id);
    await heartbeat(sql, job, "platform_processing");
    const v = await google.videoStatus(token, t.external_id!);
    plog(t, job, "processing_status", { video_id: t.external_id, upload_status: v?.uploadStatus ?? "not_found", poll: t.poll_count + 1 });
    if (v && v.uploadStatus === "processed") {
      await set({ state: "PUBLISHED", published_at: new Date(), last_error: null });
      await finish(sql, job, "SUCCEEDED", { state: "PUBLISHED", video_id: t.external_id });
      return "PUBLISHED";
    }
    if (v && ["failed", "rejected", "deleted"].includes(v.uploadStatus)) {
      await set({ state: "FAILED", last_error: sql.json({ code: `youtube.${v.uploadStatus}`, message: `YouTube reports the video as ${v.uploadStatus}${v.failure ? ` (${v.failure})` : ""}.` }) });
      await finish(sql, job, "SUCCEEDED", { state: "FAILED" });
      return "FAILED";
    }
    if (t.poll_count + 1 >= MAX_POLLS) {
      await set({ state: "PLATFORM_PROCESSING", poll_count: t.poll_count + 1, last_error: sql.json({ code: "publish.still_processing", message: "YouTube is still processing; use Check again later." }) });
      await finish(sql, job, "SUCCEEDED", { state: "PLATFORM_PROCESSING" });
      return "PLATFORM_PROCESSING";
    }
    await set({ state: "PLATFORM_PROCESSING", poll_count: t.poll_count + 1 });
    await defer(sql, job, POLL_SECONDS, "platform_processing");
    return "PLATFORM_PROCESSING";
  } catch (err) {
    plog(t, job, "error", {
      kind: err?.constructor?.name,
      code: err instanceof ProviderError ? err.code : undefined,
      status: err instanceof ProviderError ? err.status : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
    if (err instanceof NeedsReauth) {
      await set({ state: "NEEDS_REAUTH", last_error: sql.json({ code: "publish.needs_reauth", message: "Reconnect the YouTube account, then retry." }) });
      await finish(sql, job, "SUCCEEDED", { state: "NEEDS_REAUTH" });
      return "NEEDS_REAUTH";
    }
    if (err instanceof UnknownResult) {
      await set({ state: "UNKNOWN_EXTERNAL_RESULT", last_error: sql.json({ code: "publish.unknown_result", message: err.message }) });
      await finish(sql, job, "SUCCEEDED", { state: "UNKNOWN_EXTERNAL_RESULT" });
      return "UNKNOWN_EXTERNAL_RESULT";
    }
    const pe = err instanceof ProviderError ? err : null;
    // Only transient trouble retries (unknown errors, network/5xx, rate limits). A refusal such as quotaExceeded or
    // accessNotConfigured fails at once with Google's reason, instead of spending attempts while the post looks stuck.
    const retryable = !pe || pe.uncertain || pe.status === 503 || TRANSIENT.has(pe.code);
    const error = { code: pe?.code ?? "publish.error", message: pe?.message ?? "Publishing failed unexpectedly." };
    if (retryable) {
      const s = await retryOrFail(sql, job, error);
      if (s === "RETRY_WAIT") {
        plog(t, job, "retry_scheduled", { code: error.code, attempts_left: job.max_attempts - job.attempt });
        await set({ state: "RETRY_WAIT", last_error: sql.json(error) });
        return "RETRY_WAIT";
      }
      return finalFailure(sql, t.organization_id, t.id, error);
    }
    plog(t, job, "failed", { code: error.code, retryable: false });
    await set({ state: "FAILED", last_error: sql.json(error) });
    await finish(sql, job, "SUCCEEDED", { state: "FAILED" });
    return "FAILED";
  }
}

/**
 * The job ran out of attempts (in process, or because its worker died on the last one). If the last chunk may have
 * reached YouTube, the outcome is unknown; otherwise nothing was published and the task FAILED.
 */
export async function finalFailure(sql: Sql, orgId: string, taskId: string, error: { code: string; message: string }): Promise<string> {
  const [t] = await sql<{ final_chunk_sent: boolean; external_id: string | null; state: string }[]>`
    SELECT final_chunk_sent, external_id, state FROM publish_tasks WHERE organization_id = ${orgId} AND id = ${taskId}`;
  if (!t || !ACTIVE.has(t.state)) return t?.state ?? "missing";
  const state = t.external_id ? "PLATFORM_PROCESSING" : t.final_chunk_sent ? "UNKNOWN_EXTERNAL_RESULT" : "FAILED";
  await sql`UPDATE publish_tasks SET state = ${state}, last_error = ${sql.json(error)}, updated_at = now() WHERE organization_id = ${orgId} AND id = ${taskId}`;
  return state;
}

async function upload(
  sql: Sql,
  cfg: Config,
  storage: ObjectStorage,
  google: GoogleClient,
  job: Job,
  t: Task,
  firstToken: string,
  objectKey: string | null,
  set: (f: Record<string, unknown>) => Promise<unknown>,
): Promise<string> {
  let token = firstToken;
  const withAuth = async <T>(fn: (tok: string) => Promise<T>): Promise<T> => {
    try {
      return await fn(token);
    } catch (e) {
      if (e instanceof ProviderError && e.code === "youtube.unauthorized") {
        token = await accessToken(sql, cfg, google, t.organization_id, t.account_id, true); // one forced refresh
        try {
          return await fn(token);
        } catch (e2) {
          if (e2 instanceof ProviderError && e2.code === "youtube.unauthorized") {
            await markNeedsReauth(sql, t.organization_id, t.account_id);
            throw new NeedsReauth(e2.message);
          }
          throw e2;
        }
      }
      throw e;
    }
  };

  let session = t.upload_session && cfg.tokenKey ? open(cfg.tokenKey, t.upload_session, sessionAad(t)) : null;
  let size = t.upload_bytes ?? 0;
  let offset = 0;

  if (session) {
    // Resume or recover: never re-send blindly.
    const s = await withAuth((tok) => google.uploadStatus(tok, session!, size));
    plog(t, job, "resume_check", { result: "done" in s ? "done" : "expired" in s ? "expired" : `stored ${(s as { stored: number }).stored}/${size}` });
    if ("done" in s && s.done) return s.videoId;
    if ("expired" in s) {
      if (t.final_chunk_sent)
        throw new UnknownResult("The last part of the upload was sent but YouTube no longer reports the result. Check the channel, then mark this as published (with the video id) or not published.");
      session = null; // nothing complete was ever sent: a fresh session cannot duplicate a video
      await set({ upload_session: null, upload_acked: 0 });
    } else {
      offset = s.stored;
    }
  }
  if (!objectKey) throw new UnknownResult("The video was deleted while its upload was in progress; check the channel.");
  const fh = await storage.openReader(objectKey);
  try {
    if (!session) {
      size = fh.size;
      session = await withAuth((tok) => google.startUpload(tok, size, t.metadata));
      // Store the capability before sending bytes, so every later attempt can ask YouTube what happened.
      await set({ state: "UPLOADING", upload_session: seal(cfg.tokenKey!, session, sessionAad(t)), upload_bytes: size, upload_acked: 0, final_chunk_sent: false });
      offset = 0;
      plog(t, job, "session_started", { bytes: size });
    } else {
      await set({ state: "UPLOADING" });
    }
    for (;;) {
      if (!(await heartbeat(sql, job, "uploading", offset, size))) throw new ProviderError("youtube", 503, "publish.lost_lock", "The job lost its lock; another attempt continues.", true);
      const len = Math.min(uploadTuning.chunkBytes, size - offset);
      const buf = await fh.read(offset, len);
      if (buf.length !== len) throw new ProviderError("storage", 503, "storage.short_read", "The export could not be read completely; retrying.", true);
      const last = offset + len >= size;
      if (last) await set({ final_chunk_sent: true });
      let r: Awaited<ReturnType<GoogleClient["uploadChunk"]>>;
      try {
        r = await withAuth((tok) => google.uploadChunk(tok, session!, buf, offset, size));
      } catch (e) {
        if (!(e instanceof ProviderError && e.uncertain)) throw e;
        // The reply was lost: ask the provider what it stored (supported status method), then continue from there.
        r = await withAuth((tok) => google.uploadStatus(tok, session!, size));
      }
      if ("done" in r && r.done) return r.videoId;
      if ("expired" in r) {
        if (last) throw new UnknownResult("YouTube closed the upload session right after the last part; check the channel, then resolve this task.");
        await set({ upload_session: null, upload_acked: 0, final_chunk_sent: false });
        throw new ProviderError("youtube", 503, "youtube.session_expired", "The upload session expired; it will restart.", true);
      }
      offset = r.stored;
      await set({ upload_acked: offset });
      plog(t, job, "chunk_acked", { acked: offset, bytes: size });
    }
  } finally {
    await fh.close();
  }
}
