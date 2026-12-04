import type { Composition } from "@ulixes/contracts";
import { validateCompositionSchema, schemaIssues } from "@ulixes/contracts";

/**
 * Cross-field composition rules JSON Schema cannot express. Mirrors
 * backend/media/ulixes_media/timeline.py::validate_composition; both are tested
 * against packages/contracts/fixtures/compositions/cases.json.
 */
export interface CompositionIssue {
  code: string;
  message: string;
  path: string;
}

export interface ValidationContext {
  /** Probed duration of the source asset; spans must lie within [0, assetDurationUs]. */
  assetDurationUs: number;
}

const EPS = 1e-9;

export function semanticIssues(c: Composition, ctx: ValidationContext): CompositionIssue[] {
  const issues: CompositionIssue[] = [];
  const add = (code: string, path: string, message: string) => issues.push({ code, path, message });

  if ((c.schema_version === 2) !== !!c.layout) add("layout.version", "/schema_version", "version 2 requires a layout; version 1 cannot contain one");
  c.layout?.panels.forEach((p, i) => {
    if (p.x + p.width > 1 + EPS || p.y + p.height > 1 + EPS)
      add("layout.out_of_bounds", `/layout/panels/${i}`, "panel rectangle exceeds the source frame");
  });

  const spanById = new Map<string, Composition["spans"][number]>();
  let total = 0;
  c.spans.forEach((s, i) => {
    const p = `/spans/${i}`;
    if (s.source_end_us <= s.source_start_us) add("span.invalid_interval", p, "span end must be after start");
    else total += s.source_end_us - s.source_start_us;
    if (s.source_end_us > ctx.assetDurationUs) add("span.out_of_bounds", p, "span extends past the end of the source asset");
    if (spanById.has(s.id)) add("span.duplicate_id", `${p}/id`, `duplicate span id ${s.id}`);
    else spanById.set(s.id, s);
  });

  const seenTracks = new Set<string>();
  c.crop_tracks.forEach((track, i) => {
    const p = `/crop_tracks/${i}`;
    const span = spanById.get(track.span_id);
    if (!span) {
      add("crop.unknown_span", `${p}/span_id`, `crop track references unknown span ${track.span_id}`);
      return;
    }
    if (seenTracks.has(track.span_id)) add("crop.duplicate_track", `${p}/span_id`, "only one crop track per span");
    seenTracks.add(track.span_id);
    let prev = -1;
    track.keyframes.forEach((k, j) => {
      const kp = `${p}/keyframes/${j}`;
      if (k.source_time_us < span.source_start_us || k.source_time_us >= span.source_end_us)
        add("crop.keyframe_outside_span", kp, "keyframe time must lie within its span");
      if (k.source_time_us <= prev) add("crop.keyframes_unordered", kp, "keyframes must be strictly increasing in time");
      prev = k.source_time_us;
      if (k.x + k.width > 1 + EPS || k.y + k.height > 1 + EPS) add("crop.out_of_bounds", kp, "crop rectangle exceeds the source frame");
    });
  });

  if (!issues.some((x) => x.code === "span.invalid_interval") && total !== c.expected_output_duration_us) {
    add("duration.mismatch", "/expected_output_duration_us", `expected ${total}, got ${c.expected_output_duration_us}`);
  }
  return issues;
}

/** Full validation: JSON Schema, then semantic rules. */
export function validateComposition(
  doc: unknown,
  ctx: ValidationContext,
): { ok: true; composition: Composition } | { ok: false; issues: CompositionIssue[] } {
  if (!validateCompositionSchema(doc)) {
    return { ok: false, issues: schemaIssues(validateCompositionSchema.errors).map((e) => ({ code: "schema", ...e })) };
  }
  const issues = semanticIssues(doc, ctx);
  return issues.length ? { ok: false, issues } : { ok: true, composition: doc };
}
