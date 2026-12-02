/* AUTO-GENERATED from schemas/transcript.schema.json by scripts/gen-types.mjs. Do not edit. */

/**
 * Immutable ASR output on the source clock. Confidence/speaker are null when the provider does not supply them; never fabricated.
 */
export interface Transcript {
  schema_version: 1;
  language: string;
  provider: string;
  model: string;
  /**
   * @maxItems 200000
   */
  words: TranscriptWord[];
}
/**
 * This interface was referenced by `Transcript`'s JSON-Schema
 * via the `definition` "word".
 */
export interface TranscriptWord {
  id: string;
  source_start_us: number;
  source_end_us: number;
  text_original: string;
  text_corrected: string | null;
  language: string | null;
  speaker_id: string | null;
  confidence: number | null;
}
