/* AUTO-GENERATED from schemas/edit-operation.schema.json by scripts/gen-types.mjs. Do not edit. */

/**
 * Typed clip edit request. Applied with compare-and-swap on base_revision.
 */
export type EditOperation = {
  operation_id: string;
  base_revision: number;
  type:
    | "caption.replace_text"
    | "caption.set_style"
    | "caption.set_enabled"
    | "timeline.trim"
    | "timeline.remove_span"
    | "timeline.reorder"
    | "crop.set_keyframe"
    | "audio.set_gain"
    | "revision.restore"
    | "revision.undo"
    | "revision.redo";
  payload: {};
} & (
  | {
      type?: "caption.replace_text";
      payload?: {
        word_id: Id;
        /**
         * null clears the override
         */
        text: string | null;
      };
    }
  | {
      type?: "caption.set_style";
      payload?: {
        style: CaptionStyle;
      };
    }
  | {
      type?: "caption.set_enabled";
      payload?: {
        enabled: boolean;
      };
    }
  | {
      type?: "timeline.trim";
      payload?: {
        span_id: Id;
        source_start_us: TimeUs;
        source_end_us: TimeUs;
      };
    }
  | {
      type?: "timeline.remove_span";
      /**
       * Removes the half-open source interval from every retained span, splitting spans as needed.
       */
      payload?: {
        source_start_us: TimeUs;
        source_end_us: TimeUs;
      };
    }
  | {
      type?: "timeline.reorder";
      payload?: {
        /**
         * @minItems 1
         * @maxItems 500
         */
        span_ids: Id[];
      };
    }
  | {
      type?: "crop.set_keyframe";
      payload?: {
        span_id: Id;
        keyframe: Items;
      };
    }
  | {
      type?: "audio.set_gain";
      payload?: {
        gain_db: number;
      };
    }
  | {
      type?: "revision.undo" | "revision.redo";
      /**
       * Target is derived by the server from revision history.
       */
      payload?: {};
    }
  | {
      type?: "revision.restore";
      payload?: {
        revision: number;
      };
    }
);
/**
 * This interface was referenced by `undefined`'s JSON-Schema
 * via the `definition` "id".
 */
export type Id = string;
/**
 * This interface was referenced by `undefined`'s JSON-Schema
 * via the `definition` "time_us".
 */
export type TimeUs = number;

export interface CaptionStyle {
  font_asset_id: string;
  font_size_px: number;
  fill: string;
  outline: string;
  safe_margin_x_px: number;
  safe_margin_y_px: number;
}
export interface Items {
  source_time_us: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
