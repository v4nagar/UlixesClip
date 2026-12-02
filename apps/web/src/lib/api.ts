"use client";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const ORG_KEY = "ulixes.org";

export function getOrg(): string | null {
  try {
    return localStorage.getItem(ORG_KEY);
  } catch {
    return null;
  }
}
export function setOrg(id: string): void {
  try {
    localStorage.setItem(ORG_KEY, id);
  } catch {
    /* private mode: org choice is per page load */
  }
}

export async function api<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const org = getOrg();
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: "same-origin",
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-ulixes-csrf": "1" } : {}),
        ...(org ? { "x-ulixes-org": org } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, "network", "Can't reach the server. Check your connection.", true);
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, data?.code ?? "http_error", data?.message ?? `Request failed (${res.status})`, data?.retryable ?? res.status >= 500, data?.details);
  }
  return data as T;
}

export const newKey = () => crypto.randomUUID();

export interface Me {
  user: { id: string; email: string; display_name: string };
  workspaces: Array<{ id: string; name: string; role: "owner" | "admin" | "editor" | "viewer" }>;
  limits: { max_source_bytes: number; max_source_duration_us: number; accepted_mime_types: string[]; upload_part_bytes: number };
}

export function fmtBytes(n: number): string {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

export function fmtDuration(us: number | null | undefined): string {
  if (!us) return "–";
  const s = Math.round(us / 1_000_000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}
