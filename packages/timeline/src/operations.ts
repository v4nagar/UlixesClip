import type { Composition, EditOperation } from "@ulixes/contracts";
import { validateEditOperationSchema, schemaIssues } from "@ulixes/contracts";
import { TimelineError } from "./mapping.js";
import { semanticIssues, type ValidationContext } from "./validate.js";

type Span = Composition["spans"][number];
type CropTrack = Composition["crop_tracks"][number];
type Keyframe = CropTrack["keyframes"][number];

export interface ApplyContext extends ValidationContext {
  /** When provided, caption.replace_text must target a known transcript word. */
  knownWordIds?: ReadonlySet<string>;
}

/**
 * Pure, deterministic application of a typed edit to a composition. Returns a new
 * composition with revision = base + 1. Never mutates its input. revision.restore
 * needs revision history and is handled by the API (see restoreRevision).
 */
export function applyOperation(current: Composition, op: EditOperation, ctx: ApplyContext): Composition {
  if (!validateEditOperationSchema(op)) {
    throw new TimelineError("operation.invalid", "operation payload failed validation", {
      issues: schemaIssues(validateEditOperationSchema.errors),
    });
  }
  if (op.base_revision !== current.revision) {
    throw new TimelineError("revision.conflict", "base_revision is not the current revision", {
      current_revision: current.revision,
    });
  }
  const next: Composition = structuredClone(current);
  const p = op.payload as Record<string, any>;

  switch (op.type) {
    case "layout.set":
      if (p.layout === null) {
        delete next.layout;
        next.schema_version = 1;
      } else {
        next.layout = structuredClone(p.layout);
        next.schema_version = 2;
      }
      break;
    case "caption.replace_text": {
      if (ctx.knownWordIds && !ctx.knownWordIds.has(p.word_id)) {
        throw new TimelineError("caption.unknown_word", `unknown word id ${p.word_id}`);
      }
      if (p.text === null) delete next.captions.overrides[p.word_id];
      else next.captions.overrides[p.word_id] = p.text;
      break;
    }
    case "caption.set_style":
      next.captions.style = p.style;
      break;
    case "caption.set_enabled":
      next.captions.enabled = p.enabled;
      break;
    case "audio.set_gain":
      next.audio.gain_db = p.gain_db;
      break;
    case "timeline.trim":
      trim(next, p.span_id, p.source_start_us, p.source_end_us, ctx);
      break;
    case "timeline.remove_span":
      removeInterval(next, p.source_start_us, p.source_end_us);
      break;
    case "timeline.reorder":
      reorder(next, p.span_ids);
      break;
    case "timeline.set_spans": {
      const spans = structuredClone(p.spans) as Span[];
      // Retained IDs keep framing, restricted to the new interval. New moments use fit.
      next.crop_tracks = spans.flatMap((s) => {
        const track = current.crop_tracks.find((t) => t.span_id === s.id);
        return track ? [{ ...structuredClone(track), keyframes: sliceKeyframes(track.keyframes, s.source_start_us, s.source_end_us) }] : [];
      });
      next.spans = spans;
      break;
    }
    case "crop.set_keyframe":
      setKeyframe(next, p.span_id, p.keyframe);
      break;
    case "revision.restore":
    case "revision.undo":
    case "revision.redo":
      throw new TimelineError("operation.unsupported_here", `${op.type} must be resolved by the API with revision history`);
    default:
      throw new TimelineError("operation.unknown", `unknown operation ${(op as { type: string }).type}`);
  }

  next.revision = current.revision + 1;
  next.expected_output_duration_us = next.spans.reduce((t, s) => t + s.source_end_us - s.source_start_us, 0);
  const issues = semanticIssues(next, ctx);
  if (issues.length) throw new TimelineError("operation.produces_invalid", "operation would produce an invalid composition", { issues });
  return next;
}

/** Restore a historical composition as the next revision (never mutates history). */
export function restoreRevision(current: Composition, historical: Composition): Composition {
  return { ...structuredClone(historical), revision: current.revision + 1 };
}

function findSpan(c: Composition, id: string): Span {
  const s = c.spans.find((x) => x.id === id);
  if (!s) throw new TimelineError("span.not_found", `unknown span ${id}`);
  return s;
}

/** Keyframes of a track restricted to [a, b); holds the crop that was active at a. */
function sliceKeyframes(kfs: readonly Keyframe[], a: number, b: number): Keyframe[] {
  const inside = kfs.filter((k) => k.source_time_us >= a && k.source_time_us < b);
  const before = kfs.filter((k) => k.source_time_us < a).at(-1);
  if (before && (inside.length === 0 || inside[0]!.source_time_us > a)) inside.unshift({ ...before, source_time_us: a });
  if (inside.length === 0 && kfs.length > 0) inside.push({ ...kfs[0]!, source_time_us: a });
  return inside;
}

function trim(c: Composition, spanId: string, start: number, end: number, ctx: ValidationContext): void {
  if (end <= start) throw new TimelineError("span.invalid_interval", "trimmed span must have positive duration");
  if (end > ctx.assetDurationUs) throw new TimelineError("span.out_of_bounds", "trim extends past the end of the source asset");
  const span = findSpan(c, spanId);
  span.source_start_us = start;
  span.source_end_us = end;
  const track = c.crop_tracks.find((t) => t.span_id === spanId);
  if (track) track.keyframes = sliceKeyframes(track.keyframes, start, end);
}

function uniqueId(base: string, taken: Set<string>): string {
  for (let k = 2; ; k++) {
    const id = `${base.slice(0, 56)}-s${k}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

function removeInterval(c: Composition, start: number, end: number): void {
  if (end <= start) throw new TimelineError("interval.empty", "removed interval must have positive duration");
  const taken = new Set(c.spans.map((s) => s.id));
  const spans: Span[] = [];
  const tracks: CropTrack[] = [];
  for (const s of c.spans) {
    const track = c.crop_tracks.find((t) => t.span_id === s.id);
    const pieces: Array<[number, number]> = [];
    if (end <= s.source_start_us || start >= s.source_end_us) pieces.push([s.source_start_us, s.source_end_us]);
    else {
      if (start > s.source_start_us) pieces.push([s.source_start_us, start]);
      if (end < s.source_end_us) pieces.push([end, s.source_end_us]);
    }
    pieces.forEach(([a, b], i) => {
      const id = i === 0 ? s.id : uniqueId(s.id, taken);
      spans.push({ id, source_start_us: a, source_end_us: b });
      if (track) tracks.push({ span_id: id, mode: track.mode, keyframes: sliceKeyframes(track.keyframes, a, b) });
    });
  }
  if (spans.length === 0) throw new TimelineError("timeline.empty", "edit would remove all content from the clip");
  c.spans = spans;
  c.crop_tracks = tracks;
}

function reorder(c: Composition, ids: string[]): void {
  const current = c.spans.map((s) => s.id);
  const sameSet = ids.length === current.length && new Set(ids).size === ids.length && ids.every((id) => current.includes(id));
  if (!sameSet) throw new TimelineError("reorder.not_permutation", "span_ids must be a permutation of the current span ids");
  c.spans = ids.map((id) => findSpan(c, id));
}

function setKeyframe(c: Composition, spanId: string, kf: Keyframe): void {
  const span = findSpan(c, spanId);
  if (kf.source_time_us < span.source_start_us || kf.source_time_us >= span.source_end_us) {
    throw new TimelineError("crop.keyframe_outside_span", "keyframe time must lie within its span");
  }
  let track = c.crop_tracks.find((t) => t.span_id === spanId);
  if (!track) {
    track = { span_id: spanId, mode: "manual", keyframes: [] };
    c.crop_tracks.push(track);
  }
  track.mode = "manual";
  track.keyframes = [...track.keyframes.filter((k) => k.source_time_us !== kf.source_time_us), kf].sort(
    (a, b) => a.source_time_us - b.source_time_us,
  );
}
