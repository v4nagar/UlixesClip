/* AUTO-GENERATED from schemas/composition.schema.json by scripts/gen-types.mjs. Do not edit. */

/**
 * This interface was referenced by `Composition`'s JSON-Schema
 * via the `definition` "id".
 */
export type Id = string;
/**
 * This interface was referenced by `Composition`'s JSON-Schema
 * via the `definition` "time_us".
 */
export type TimeUs = number;
/**
 * This interface was referenced by `Composition`'s JSON-Schema
 * via the `definition` "color".
 */
export type Color = string;

/**
 * Canonical persisted clip composition. Version 1: single view. Version 2: two-panel layout. One source asset, speed 1, hard cuts, no overlays. Times are integer microseconds on the source clock. Version/layout consistency, crop bounds and duration sum are enforced by validateComposition in packages/timeline and backend/media.
 */
export interface Composition {
  schema_version: 1 | 2;
  layout?: Layout;
  revision: number;
  source_asset_id: Id;
  transcript_version_id: Id | null;
  canvas: {
    width: number;
    height: number;
    fps_num: number;
    fps_den: number;
  };
  /**
   * @minItems 1
   * @maxItems 500
   */
  spans: {
    id: Id;
    source_start_us: TimeUs;
    source_end_us: TimeUs;
  }[];
  captions: {
    enabled: boolean;
    /**
     * word_id -> corrected display text. Changes caption text only, never audio or timing.
     */
    overrides: {
      [k: string]: string;
    };
    style: CaptionStyle;
  };
  /**
   * @maxItems 500
   */
  crop_tracks: {
    span_id: Id;
    mode: "manual" | "auto";
    /**
     * @minItems 1
     * @maxItems 2000
     */
    keyframes: {
      source_time_us: TimeUs;
      x: number;
      y: number;
      width: number;
      height: number;
    }[];
  }[];
  /**
   * Not supported in schema_version 1.
   *
   * @maxItems 0
   */
  overlays: unknown[];
  audio: {
    gain_db: number;
  };
  expected_output_duration_us: number;
}
/**
 * This interface was referenced by `Composition`'s JSON-Schema
 * via the `definition` "layout".
 */
export interface Layout {
  mode: "stacked" | "side_by_side";
  /**
   * Ordered top/bottom or left/right source rectangles, held for the whole clip. Each is fitted without distortion into its panel.
   *
   * @minItems 2
   * @maxItems 2
   */
  panels: {
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
}
/**
 * This interface was referenced by `Composition`'s JSON-Schema
 * via the `definition` "caption_style".
 */
export interface CaptionStyle {
  font_asset_id: Id;
  font_size_px: number;
  fill: Color;
  outline: Color;
  safe_margin_x_px: number;
  safe_margin_y_px: number;
}
