/* AUTO-GENERATED from schemas/api-error.schema.json by scripts/gen-types.mjs. Do not edit. */

export interface ApiError {
  code: string;
  message: string;
  retryable: boolean;
  request_id: string;
  details: {};
}
