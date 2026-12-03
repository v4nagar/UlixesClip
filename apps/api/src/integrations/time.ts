/**
 * Wall-clock time in an IANA zone → UTC instant, with daylight-saving checks (spec §12):
 * a time skipped by a DST jump does not exist; a time repeated by a DST fallback is ambiguous and needs an explicit choice.
 */
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

function offsetMs(tz: string, epochMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(epochMs);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value])) as Record<string, string>;
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export type LocalResult =
  | { ok: true; utc: Date }
  | { ok: false; reason: "format" | "zone" | "nonexistent" }
  | { ok: false; reason: "ambiguous"; candidates: [Date, Date] };

export function localToUtc(local: string, tz: string, fold?: "earlier" | "later"): LocalResult {
  const m = LOCAL.exec(local);
  if (!m) return { ok: false, reason: "format" };
  if (!validTimeZone(tz)) return { ok: false, reason: "zone" };
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const back = new Date(naive);
  if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59) return { ok: false, reason: "format" };
  const offsets = new Set([offsetMs(tz, naive - 36 * 3_600_000), offsetMs(tz, naive), offsetMs(tz, naive + 36 * 3_600_000)]);
  const hits = [...new Set([...offsets].map((o) => naive - o))].filter((c) => offsetMs(tz, c) === naive - c).sort((a, b) => a - b);
  if (hits.length === 0) return { ok: false, reason: "nonexistent" };
  if (hits.length === 1) return { ok: true, utc: new Date(hits[0]!) };
  if (!fold) return { ok: false, reason: "ambiguous", candidates: [new Date(hits[0]!), new Date(hits[hits.length - 1]!)] };
  return { ok: true, utc: new Date(fold === "earlier" ? hits[0]! : hits[hits.length - 1]!) };
}
