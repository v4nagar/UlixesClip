/**
 *   openapi-cli.ts          write docs/openapi.json from the route table
 *   openapi-cli.ts --check  exit 1 if docs/openapi.json is out of date
 * Needs no database: the route table is built without connecting.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateOpenapi, OPENAPI_FILE } from "./openapi-build.js";

const text = await generateOpenapi();
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(OPENAPI_FILE, "utf8");
  } catch {}
  if (current.replace(/\r\n/g, "\n") !== text) {
    console.error(`${OPENAPI_FILE} is out of date: run pnpm openapi`);
    process.exitCode = 1;
  } else console.log("docs/openapi.json is up to date");
} else {
  writeFileSync(OPENAPI_FILE, text);
  console.log(`wrote ${join("docs", "openapi.json")}`);
}
