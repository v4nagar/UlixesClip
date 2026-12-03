import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sql } from "postgres";

export const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "infra", "migrations");

export interface Migration {
  version: string;
  name: string;
  sql: string;
  checksum: string;
}

/** CREATE DATABASE options for a UTF-8 database regardless of the cluster's template encoding (PostgreSQL 17+). */
export const UTF8_DB = "ENCODING 'UTF8' TEMPLATE template0 LOCALE 'C' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'";

const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export function loadMigrations(dir = migrationsDir): Migration[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => {
      const m = FILE_RE.exec(f);
      if (!m) throw new Error(`migration file name must match NNNN_name.sql: ${f}`);
      const sql = readFileSync(join(dir, f), "utf8").replace(/\r\n/g, "\n");
      return { version: m[1]!, name: m[2]!, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    });
}

/**
 * Applies pending migrations, each in its own transaction, under an advisory lock so
 * concurrent starters cannot race. Refuses to run if an applied migration file changed.
 */
export async function migrate(sql: Sql, migrations = loadMigrations(), log = console.log): Promise<string[]> {
  const applied: string[] = [];
  const [enc] = await sql<{ enc: string }[]>`SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = current_database()`;
  if (enc?.enc !== "UTF8")
    throw new Error(
      `database encoding is ${enc?.enc}; UlixesClip needs UTF8 (Hindi transcripts, captions, names). ` +
        "Create the database with ENCODING 'UTF8' TEMPLATE template0, or convert it: docs/RUNBOOK.md \"Database encoding\".",
    );
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('ulixes.migrations'))`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, name text NOT NULL, checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now())`;
    const done = new Map((await tx<{ version: string; checksum: string }[]>`SELECT version, checksum FROM schema_migrations`).map((r) => [r.version, r.checksum]));
    for (const m of migrations) {
      const prev = done.get(m.version);
      if (prev !== undefined) {
        if (prev !== m.checksum) throw new Error(`migration ${m.version}_${m.name} was modified after being applied`);
        continue;
      }
      log(`applying ${m.version}_${m.name}`);
      await tx.unsafe(m.sql);
      await tx`INSERT INTO schema_migrations (version, name, checksum) VALUES (${m.version}, ${m.name}, ${m.checksum})`;
      applied.push(m.version);
    }
  });
  return applied;
}
