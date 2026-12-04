import { badRequest } from "./errors.js";

/** Stable keyset cursor over (created_at DESC, id DESC). */
export interface Cursor {
  t: string; // created_at ISO with microseconds preserved as text
  id: string;
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeCursor(s: string | undefined): Cursor | null {
  if (!s) return null;
  try {
    const c = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    if (typeof c.t === "string" && typeof c.id === "string" && /^[0-9a-f-]{36}$/.test(c.id)) return c;
  } catch {
    /* fallthrough */
  }
  throw badRequest("cursor.invalid", "Invalid pagination cursor.");
}

export function pageLimit(v: unknown, def = 20, max = 100): number {
  const n = v === undefined ? def : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) throw badRequest("limit.invalid", `limit must be 1..${max}`);
  return n;
}
