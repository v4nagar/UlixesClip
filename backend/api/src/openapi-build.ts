import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@ulixes/db";
import { buildApp } from "./app.js";
import { loadConfig, repoRoot } from "./config.js";
import { openapi, type RouteInfo } from "./openapi.js";

export const OPENAPI_FILE = join(repoRoot, "docs", "openapi.json");

/** The document as text. postgres.js connects lazily, so no database is touched. */
export async function generateOpenapi(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "ulixes-openapi-"));
  const sql = connect("postgres://openapi@127.0.0.1:1/none", { max: 1 });
  try {
    const app = await buildApp(loadConfig({ DATABASE_URL: "postgres://openapi@127.0.0.1:1/none", STORAGE_LOCAL_DIR: dir }), sql, { logger: false });
    await app.ready();
    const routes = (app as unknown as { routeInventory: RouteInfo[] }).routeInventory;
    const { version } = JSON.parse(readFileSync(join(repoRoot, "backend", "api", "package.json"), "utf8")) as { version: string };
    await app.close();
    return JSON.stringify(openapi(routes, version), null, 2) + "\n";
  } finally {
    await sql.end({ timeout: 0 });
    rmSync(dir, { recursive: true, force: true });
  }
}
