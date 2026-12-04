/**
 * Source <-> output clock mapping for retained half-open spans [a, b).
 * Times are integer microseconds. Mirrors backend/media/ulixes_media/timeline.py;
 * both are tested against packages/contracts/fixtures/timing-vectors.json.
 */
export interface SpanInterval {
  source_start_us: number;
  source_end_us: number;
}

export class TimelineError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "TimelineError";
  }
}

function assertTime(v: number, what: string): void {
  if (!Number.isSafeInteger(v)) throw new TimelineError("time.not_integer", `${what} must be a safe integer microsecond value`);
}

export function assertValidSpans(spans: readonly SpanInterval[]): void {
  for (const s of spans) {
    assertTime(s.source_start_us, "source_start_us");
    assertTime(s.source_end_us, "source_end_us");
    if (s.source_start_us < 0 || s.source_end_us <= s.source_start_us) {
      throw new TimelineError("span.invalid_interval", "span must be a non-empty half-open interval with start >= 0");
    }
  }
}

export function durationUs(spans: readonly SpanInterval[]): number {
  assertValidSpans(spans);
  let total = 0;
  for (const s of spans) total += s.source_end_us - s.source_start_us;
  if (!Number.isSafeInteger(total)) throw new TimelineError("time.overflow", "total duration exceeds safe integer range");
  return total;
}

/** All output positions where source time t appears (0, 1 or many when spans repeat). */
export function sourceToOutputs(t: number, spans: readonly SpanInterval[]): number[] {
  assertTime(t, "t");
  assertValidSpans(spans);
  const out: number[] = [];
  let offset = 0;
  for (const s of spans) {
    if (s.source_start_us <= t && t < s.source_end_us) out.push(offset + t - s.source_start_us);
    offset += s.source_end_us - s.source_start_us;
  }
  return out;
}

/** Source time shown at output time t, or null outside [0, duration). */
export function outputToSource(t: number, spans: readonly SpanInterval[]): number | null {
  assertTime(t, "t");
  assertValidSpans(spans);
  if (t < 0) return null;
  let offset = 0;
  for (const s of spans) {
    const len = s.source_end_us - s.source_start_us;
    if (t < offset + len) return s.source_start_us + (t - offset);
    offset += len;
  }
  return null;
}

/** Intersect a source interval with retained spans and return output-clock pieces in output order. */
export function remapInterval(start: number, end: number, spans: readonly SpanInterval[]): Array<[number, number]> {
  assertTime(start, "start");
  assertTime(end, "end");
  if (end <= start) throw new TimelineError("interval.empty", "interval end must be after start");
  assertValidSpans(spans);
  const pieces: Array<[number, number]> = [];
  let offset = 0;
  for (const s of spans) {
    const lo = Math.max(start, s.source_start_us);
    const hi = Math.min(end, s.source_end_us);
    if (lo < hi) pieces.push([offset + lo - s.source_start_us, offset + hi - s.source_start_us]);
    offset += s.source_end_us - s.source_start_us;
  }
  return pieces;
}

const US = 1_000_000n;

/** Index of the frame containing output time t at rational fps. Exact (BigInt) arithmetic. */
export function frameIndex(tUs: number, fpsNum: number, fpsDen: number): number {
  assertTime(tUs, "t");
  if (tUs < 0) throw new TimelineError("time.negative", "time must be >= 0");
  return Number((BigInt(tUs) * BigInt(fpsNum)) / (BigInt(fpsDen) * US));
}

/** First microsecond that belongs to frame i: ceil(i * den * 1e6 / num). */
export function frameStartUs(i: number, fpsNum: number, fpsDen: number): number {
  if (!Number.isSafeInteger(i) || i < 0) throw new TimelineError("frame.invalid", "frame index must be a non-negative integer");
  const n = BigInt(i) * BigInt(fpsDen) * US;
  const d = BigInt(fpsNum);
  return Number((n + d - 1n) / d);
}
