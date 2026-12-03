/**
 * Logical backup / restore / verify (spec §16 M8: "validate backups/restores").
 *
 * Backup = one consistent snapshot of every application table (REPEATABLE READ, read only) written as JSON lines
 * (one `row_to_json` per row, ordered by the row's text form, read through a cursor),
 * plus a copy of the object store, plus a manifest with row counts and sha256 of everything. The schema is NOT dumped:
 * it is recreated by the same migrations (the manifest records which ones), so a backup can only be restored by code that
 * knows all of its migrations. This works against any PostgreSQL (no pg_dump needed; the embedded dev server ships none).
 *
 * Restore = migrate an EMPTY database to the backup's version, load every table in batches through
 * json_populate_recordset with triggers and FK checks off (session_replication_role = replica, one transaction), reset
 * sequences, then copy objects into an EMPTY storage dir. (COPY streaming was tried first; the client's COPY stream
 * stalled on some tables, so the format is JSON lines, which round-trips every column type the schema uses.)
 *
 * Verify = restore into a scratch database and storage dir, compare every table's rows (ordered content hash) and every
 * object's checksum with the manifest, and check that every object key the database references is present.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Sql } from "postgres";
import { loadMigrations, migrate, UTF8_DB, type Migration } from "./migrate.js";

export const BACKUP_FORMAT = 1;

export interface TableEntry {
  name: string;
  columns: string[];
  rows: number;
  /** sha256 over the sorted per-row sha256s: content identity independent of row order, encoding and collation. */
  content_sha256: string;
  file: string;
  file_sha256: string;
}
export interface Manifest {
  format: number;
  created_at: string;
  migrations: Array<{ version: string; name: string; checksum: string }>;
  tables: TableEntry[];
  objects: Array<{ path: string; size: number; sha256: string }>;
  objects_skipped: boolean;
}

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

async function appTables(sql: Sql): Promise<Array<{ name: string; columns: string[] }>> {
  const rows = await sql<{ table_name: string; columns: string[] }[]>`
    SELECT c.table_name, array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.is_generated = 'NEVER' AND c.table_name <> 'schema_migrations'
    GROUP BY c.table_name ORDER BY c.table_name`;
  return rows.map((r) => ({ name: r.table_name, columns: r.columns }));
}

const rowsQuery = (name: string, columns: string[]) =>
  `SELECT row_to_json(x)::text AS j FROM (SELECT ${columns.map(ident).join(", ")} FROM ${ident(name)}) x ORDER BY x::text COLLATE "C"`;

/**
 * Streams a table's rows as JSON lines through a cursor. Returns the row count, the file hash, and a content hash over
 * the sorted per-row hashes (independent of row order, so it survives a change of encoding or collation).
 */
async function dumpRows(
  sql: Sql,
  name: string,
  columns: string[],
  write: ((line: string) => Promise<void>) | null,
): Promise<{ sha: string; rows: number; fileSha: string }> {
  const file = createHash("sha256");
  const rowHashes: string[] = [];
  for await (const batch of sql.unsafe<{ j: string }[]>(rowsQuery(name, columns)).cursor(500)) {
    for (const r of batch) {
      const line = r.j + "\n";
      file.update(line);
      rowHashes.push(createHash("sha256").update(r.j).digest("hex"));
      if (write) await write(line);
    }
  }
  rowHashes.sort();
  const content = createHash("sha256");
  for (const h of rowHashes) content.update(h);
  return { sha: content.digest("hex"), rows: rowHashes.length, fileSha: file.digest("hex") };
}

async function contentHash(sql: Sql, name: string, columns: string[]) {
  return dumpRows(sql, name, columns, null);
}

function fileWriter(path: string) {
  const ws = createWriteStream(path);
  return {
    write: (line: string) => (ws.write(line) ? Promise.resolve() : new Promise<void>((r) => ws.once("drain", () => r()))),
    close: () => new Promise<void>((res, rej) => ws.end((e?: Error | null) => (e ? rej(e) : res()))),
  };
}

async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const c of createReadStream(path)) h.update(c as Buffer);
  return h.digest("hex");
}

async function walk(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}
const posix = (p: string) => p.split(sep).join("/");

export async function backup(sql: Sql, outDir: string, opts: { objectsDir?: string | null; log?: (m: string) => void } = {}): Promise<Manifest> {
  const log = opts.log ?? (() => {});
  if (existsSync(outDir) && (await readdir(outDir)).length) throw new Error(`backup directory is not empty: ${outDir}`);
  await mkdir(join(outDir, "db"), { recursive: true });
  const manifest: Manifest = { format: BACKUP_FORMAT, created_at: new Date().toISOString(), migrations: [], tables: [], objects: [], objects_skipped: !opts.objectsDir };

  // One snapshot for every table: rows are mutually consistent (FKs hold) even while the app keeps writing.
  await sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (tx) => {
    manifest.migrations = await tx<{ version: string; name: string; checksum: string }[]>`SELECT version, name, checksum FROM schema_migrations ORDER BY version`;
    if (!manifest.migrations.length) throw new Error("database has no applied migrations; nothing to back up");
    for (const t of await appTables(tx as unknown as Sql)) {
      const file = `db/${t.name}.jsonl`;
      const w = fileWriter(join(outDir, file));
      const { sha, rows, fileSha } = await dumpRows(tx as unknown as Sql, t.name, t.columns, w.write);
      await w.close();
      manifest.tables.push({ name: t.name, columns: t.columns, rows, content_sha256: sha, file, file_sha256: fileSha });
      log(`table ${t.name}: ${rows} rows`);
    }
  });

  // Objects are copied after the snapshot: files created later are orphans to the restored database (the sweeper removes
  // them); a file deleted in between shows up in verify() as a missing reference.
  if (opts.objectsDir) {
    for (const src of await walk(opts.objectsDir)) {
      const rel = posix(relative(opts.objectsDir, src));
      if (rel.split("/").some((p) => p.startsWith(".work-") || p === ".tmp")) continue; // scratch of running jobs
      const dst = join(outDir, "objects", ...rel.split("/"));
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(src, dst);
      manifest.objects.push({ path: rel, size: (await stat(dst)).size, sha256: await sha256File(dst) });
    }
    log(`objects: ${manifest.objects.length} files`);
  }
  await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

export async function readManifest(dir: string): Promise<Manifest> {
  const m = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as Manifest;
  if (m.format !== BACKUP_FORMAT) throw new Error(`unsupported backup format ${m.format}`);
  return m;
}

/** The migrations to replay: exactly the backup's, and they must be byte-identical to this code's. */
function migrationsFor(m: Manifest, available: Migration[]): Migration[] {
  const byVersion = new Map(available.map((x) => [x.version, x]));
  return m.migrations.map((bm) => {
    const mine = byVersion.get(bm.version);
    if (!mine) throw new Error(`backup needs migration ${bm.version}_${bm.name}, which this code does not have (restore with a newer build)`);
    if (mine.checksum !== bm.checksum) throw new Error(`migration ${bm.version}_${bm.name} differs from the one the backup was taken with`);
    return mine;
  });
}

export async function restore(
  sql: Sql,
  dir: string,
  opts: { objectsDir?: string | null; migrations?: Migration[]; log?: (m: string) => void } = {},
): Promise<Manifest> {
  const log = opts.log ?? (() => {});
  const m = await readManifest(dir);
  // Check every file before touching the target.
  for (const t of m.tables) if ((await sha256File(join(dir, t.file))) !== t.file_sha256) throw new Error(`backup file ${t.file} is corrupt (checksum mismatch)`);

  const [{ n }] = (await sql`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`) as unknown as [{ n: number }];
  if (n > 0) throw new Error("restore target database is not empty; restore into a new, empty database");
  if (opts.objectsDir && existsSync(opts.objectsDir) && (await readdir(opts.objectsDir)).length) throw new Error(`restore target storage is not empty: ${opts.objectsDir}`);

  await migrate(sql, migrationsFor(m, opts.migrations ?? loadMigrations()), log);
  await sql.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`; // no triggers / FK checks while loading a consistent snapshot
    const tables = m.tables.map((t) => ident(t.name)).join(", ");
    if (tables) await tx.unsafe(`TRUNCATE ${tables}`); // rows a migration may have inserted
    for (const t of m.tables) {
      const cols = t.columns.map(ident).join(", ");
      const insert = `INSERT INTO ${ident(t.name)} (${cols}) SELECT ${cols} FROM json_populate_recordset(NULL::${ident(t.name)}, $1::text::json)`;
      let batch: string[] = [];
      const flush = async () => {
        if (batch.length) await tx.unsafe(insert, [`[${batch.join(",")}]`]);
        batch = [];
      };
      for await (const line of createInterface({ input: createReadStream(join(dir, t.file)), crlfDelay: Infinity })) {
        if (!line) continue;
        batch.push(line);
        if (batch.length >= 500) await flush();
      }
      await flush();
      log(`table ${t.name}: ${t.rows} rows`);
    }
    // Sequences behind serial columns continue after the restored rows.
    const seqs = await tx<{ tbl: string; col: string }[]>`
      SELECT table_name AS tbl, column_name AS col FROM information_schema.columns
      WHERE table_schema = 'public' AND column_default LIKE 'nextval(%'`;
    for (const s of seqs)
      await tx.unsafe(
        `SELECT setval(pg_get_serial_sequence('${ident(s.tbl)}', '${s.col}'), COALESCE((SELECT max(${ident(s.col)}) FROM ${ident(s.tbl)}), 0) + 1, false)`,
      );
  });
  if (opts.objectsDir && !m.objects_skipped) {
    for (const o of m.objects) {
      const dst = join(opts.objectsDir, ...o.path.split("/"));
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(join(dir, "objects", ...o.path.split("/")), dst);
    }
    log(`objects: ${m.objects.length} files`);
  }
  return m;
}

export interface VerifyReport {
  ok: boolean;
  tables: Array<{ name: string; rows: number; expected_rows: number; match: boolean }>;
  objects: { checked: number; bad: string[] };
  missing_references: string[];
  problems: string[];
}

/**
 * Compares a restored database (and storage) with the manifest. `objectsDir` is the restored storage dir.
 * Object keys referenced by live rows must exist in the backup; keys of deleted/purged rows may legitimately be gone.
 */
export async function verifyRestored(sql: Sql, m: Manifest, objectsDir: string | null): Promise<VerifyReport> {
  const r: VerifyReport = { ok: true, tables: [], objects: { checked: 0, bad: [] }, missing_references: [], problems: [] };
  for (const t of m.tables) {
    const { sha, rows } = await contentHash(sql, t.name, t.columns);
    const match = sha === t.content_sha256 && rows === t.rows;
    r.tables.push({ name: t.name, rows, expected_rows: t.rows, match });
    if (!match) r.problems.push(`table ${t.name}: restored content differs (${rows} rows, expected ${t.rows})`);
  }
  if (objectsDir && !m.objects_skipped) {
    for (const o of m.objects) {
      const p = join(objectsDir, ...o.path.split("/"));
      r.objects.checked++;
      if (!existsSync(p) || (await sha256File(p)) !== o.sha256) r.objects.bad.push(o.path);
    }
    if (r.objects.bad.length) r.problems.push(`${r.objects.bad.length} object(s) missing or corrupt after restore`);
    const present = new Set(m.objects.map((o) => o.path));
    const refs = await sql<{ key: string }[]>`
      SELECT object_key AS key FROM assets WHERE object_key IS NOT NULL AND state = 'READY' AND deleted_at IS NULL
      UNION SELECT object_key FROM exports WHERE object_key IS NOT NULL AND state = 'READY' AND deleted_at IS NULL`;
    const hasRoot = m.objects.some((o) => o.path.startsWith("objects/"));
    for (const { key } of refs) {
      // The local driver stores keys under <dir>/objects/<key> (D-002); accept either layout.
      if (!present.has(key) && !(hasRoot && present.has(`objects/${key}`))) r.missing_references.push(key);
    }
    if (r.missing_references.length) r.problems.push(`${r.missing_references.length} live object reference(s) not in the backup`);
  }
  r.ok = r.problems.length === 0;
  return r;
}

/** Restores into a scratch database + directory, verifies, and removes both. */
export async function verifyBackup(
  admin: Sql,
  connectTo: (db: string) => Sql,
  dir: string,
  scratchDir: string,
  opts: { log?: (m: string) => void } = {},
): Promise<VerifyReport> {
  const db = `ulixes_restore_check_${Date.now()}`;
  await admin.unsafe(`CREATE DATABASE ${ident(db)} ${UTF8_DB}`);
  const target = connectTo(db);
  try {
    await rm(scratchDir, { recursive: true, force: true });
    const m = await restore(target, dir, { objectsDir: scratchDir, log: opts.log });
    return await verifyRestored(target, m, scratchDir);
  } finally {
    await target.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${ident(db)} WITH (FORCE)`);
    await rm(scratchDir, { recursive: true, force: true });
  }
}
