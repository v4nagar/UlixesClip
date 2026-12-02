/**
 * Resumable multipart upload engine. Resume state (upload id per file fingerprint) is kept in
 * localStorage; no credentials are stored — part URLs are re-requested on resume.
 */
import { api, ApiError, newKey } from "./api";

export interface UploadSession {
  id: string;
  asset_id: string;
  status: string;
  expected_size: number;
  part_size: number;
  part_count: number;
  completed_parts: number[];
  expires_at: string;
  job_id: string | null;
}

export interface Progress {
  sentBytes: number;
  totalBytes: number;
  phase: "preparing" | "uploading" | "finalizing" | "done";
  retrying?: string;
}

const RESUME_KEY = "ulixes.uploads";
export const fingerprint = (f: File, org: string) => `${org}:${f.name}:${f.size}:${f.lastModified}`;

function readResume(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(RESUME_KEY) ?? "{}");
  } catch {
    return {};
  }
}
function writeResume(fp: string, id: string | null) {
  try {
    const all = readResume();
    if (id) all[fp] = id;
    else delete all[fp];
    localStorage.setItem(RESUME_KEY, JSON.stringify(all));
  } catch {
    /* resume unavailable in private mode */
  }
}

export function hasResumable(f: File, org: string): boolean {
  return Boolean(readResume()[fingerprint(f, org)]);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), rej(new DOMException("aborted", "AbortError"))), { once: true });
  });

function putPart(url: string, blob: Blob, signal: AbortSignal, onBytes: (n: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    let last = 0;
    xhr.upload.onprogress = (e) => {
      onBytes(e.loaded - last);
      last = e.loaded;
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      onBytes(-last);
      let body: { code?: string; message?: string; retryable?: boolean } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON */
      }
      reject(new ApiError(xhr.status, body.code ?? "upload.part_failed", body.message ?? "Part upload failed", xhr.status >= 500 || xhr.status === 403));
    };
    xhr.onerror = () => {
      onBytes(-last);
      reject(new ApiError(0, "network", "Connection lost while uploading", true));
    };
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.onabort = () => reject(new DOMException("aborted", "AbortError"));
    xhr.send(blob);
  });
}

export async function uploadFile(file: File, org: string, onProgress: (p: Progress) => void, signal: AbortSignal): Promise<UploadSession> {
  const fp = fingerprint(file, org);
  const total = file.size;
  onProgress({ sentBytes: 0, totalBytes: total, phase: "preparing" });

  let session: UploadSession | null = null;
  const existing = readResume()[fp];
  if (existing) {
    try {
      session = await api<UploadSession>("GET", `/v1/uploads/${existing}`);
      if (session.status !== "OPEN" || new Date(session.expires_at).getTime() < Date.now() + 60_000 || session.expected_size !== total) session = null;
    } catch {
      session = null;
    }
  }
  if (!session) {
    session = await api<UploadSession>(
      "POST",
      "/v1/uploads",
      { filename: file.name, mime_type: file.type || "video/mp4", size_bytes: total },
      { "idempotency-key": newKey() },
    );
    writeResume(fp, session.id);
  }
  const s = session;
  const done = new Set(s.completed_parts);
  const sizeOf = (n: number) => (n < s.part_count ? s.part_size : s.expected_size - s.part_size * (s.part_count - 1));
  let sent = [...done].reduce((t, n) => t + sizeOf(n), 0);
  const report = (retrying?: string) => onProgress({ sentBytes: sent, totalBytes: total, phase: "uploading", retrying });
  report();

  const queue = Array.from({ length: s.part_count }, (_, i) => i + 1).filter((n) => !done.has(n));
  const worker = async () => {
    while (queue.length) {
      const n = queue.shift()!;
      for (let attempt = 1; ; attempt++) {
        try {
          const { parts } = await api<{ parts: Array<{ n: number; url: string }> }>("POST", `/v1/uploads/${s.id}/parts`, { part_numbers: [n] });
          const start = (n - 1) * s.part_size;
          await putPart(parts[0]!.url, file.slice(start, start + sizeOf(n)), signal, (b) => {
            sent += b;
            report();
          });
          break;
        } catch (e) {
          if ((e as Error).name === "AbortError") throw e;
          const retryable = e instanceof ApiError ? e.retryable : true;
          if (!retryable || attempt >= 6) throw e;
          report(`Connection problem — retrying part ${n} (attempt ${attempt + 1})`);
          await sleep(Math.min(30_000, 1000 * 2 ** attempt), signal);
        }
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  onProgress({ sentBytes: total, totalBytes: total, phase: "finalizing" });
  for (let attempt = 1; ; attempt++) {
    try {
      const final = await api<UploadSession>("POST", `/v1/uploads/${s.id}/complete`);
      writeResume(fp, null);
      onProgress({ sentBytes: total, totalBytes: total, phase: "done" });
      return final;
    } catch (e) {
      if (!(e instanceof ApiError) || !e.retryable || attempt >= 10) throw e;
      await sleep(2000, signal);
    }
  }
}
