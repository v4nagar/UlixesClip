// Generates src/generated/*.ts from the canonical JSON Schemas so TypeScript types
// cannot drift from the schemas the Python worker validates against.
import { compileFromFile } from "json-schema-to-typescript";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemasDir = join(root, "schemas");
const outDir = join(root, "src", "generated");
mkdirSync(outDir, { recursive: true });

const files = ["composition", "transcript", "edit-operation", "api-error"];
for (const name of files) {
  const ts = await compileFromFile(join(schemasDir, `${name}.schema.json`), {
    cwd: schemasDir,
    bannerComment: `/* AUTO-GENERATED from schemas/${name}.schema.json by scripts/gen-types.mjs. Do not edit. */`,
    additionalProperties: false,
    unreachableDefinitions: true,
    // minItems is enforced by runtime validation; tuple types make pure edit code awkward.
    ignoreMinAndMaxItems: true,
    style: { singleQuote: false },
  });
  writeFileSync(join(outDir, `${name}.ts`), ts);
  console.log(`generated src/generated/${name}.ts`);
}
