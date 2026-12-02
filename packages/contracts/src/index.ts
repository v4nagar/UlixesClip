import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type { Composition } from "./generated/composition.js";
export type { Transcript, TranscriptWord } from "./generated/transcript.js";
export type { EditOperation } from "./generated/edit-operation.js";
export type { ApiError } from "./generated/api-error.js";

import type { Composition } from "./generated/composition.js";
import type { Transcript } from "./generated/transcript.js";
import type { EditOperation } from "./generated/edit-operation.js";

/** Absolute path of the package root (schemas/ and fixtures/ live here). */
export const contractsRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
export const schemasDir = join(contractsRoot, "schemas");
export const fixturesDir = join(contractsRoot, "fixtures");

const SCHEMA_NAMES = ["composition", "transcript", "edit-operation", "api-error"] as const;
export type SchemaName = (typeof SCHEMA_NAMES)[number];

export function loadSchema(name: SchemaName): Record<string, unknown> {
  return JSON.parse(readFileSync(join(schemasDir, `${name}.schema.json`), "utf8"));
}

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
for (const name of SCHEMA_NAMES) ajv.addSchema(loadSchema(name));

function compiled<T>(name: SchemaName): ValidateFunction<T> {
  const schema = loadSchema(name);
  const fn = ajv.getSchema<T>(schema.$id as string);
  if (!fn) throw new Error(`schema ${name} not registered`);
  return fn;
}

export const validateCompositionSchema = compiled<Composition>("composition");
export const validateTranscriptSchema = compiled<Transcript>("transcript");
export const validateEditOperationSchema = compiled<EditOperation>("edit-operation");

export interface SchemaIssue {
  path: string;
  message: string;
}

export function schemaIssues(errors: ErrorObject[] | null | undefined): SchemaIssue[] {
  return (errors ?? []).map((e) => ({ path: e.instancePath || "/", message: e.message ?? e.keyword }));
}

/** RFC 7386 JSON merge patch (used by shared fixtures; arrays replace wholesale). */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return structuredClone(patch);
  const out: Record<string, unknown> =
    target !== null && typeof target === "object" && !Array.isArray(target) ? structuredClone(target as Record<string, unknown>) : {};
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}
