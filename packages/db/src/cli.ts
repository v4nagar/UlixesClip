import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { backup, readManifest, restore, verifyBackup, verifyRestored } from "./backup.js";
import { connect, loadMigrations, migrate, UTF8_DB } from "./index.js";

// usage:
//   cli.ts migrate
//   cli.ts status                                applied vs pending migrations, and drift
//   cli.ts sql "<query>"                         one statement, rows printed as a table (operator use; docs/RUNBOOK.md)
//   cli.ts grant <workspace-id> <units> [days]   add credit units to a workspace (operator grant)
//   cli.ts backup <dir> [--no-objects]           consistent logical backup of DATABASE_URL + the local object store
//   cli.ts restore <dir> [--no-objects]          restore into an EMPTY DATABASE_URL and EMPTY STORAGE_LOCAL_DIR
//   cli.ts convert-utf8 <database>               rebuild a non-UTF-8 database as UTF-8 via backup/restore (app stopped)
//   cli.ts verify-backup <dir>                   restore into a scratch database + directory, compare, clean up
const USAGE =
  'usage: cli.ts migrate | status | sql "<query>" | grant <workspace-id> <units> [days=365] | backup <dir> [--no-objects] | restore <dir> [--no-objects] | verify-backup <dir> | convert-utf8 <database>';
const [cmd, ...args] = process.argv.slice(2);
const ok =
  cmd === "migrate" ||
  cmd === "status" ||
  (cmd === "sql" && !!args[0]) ||
  (["backup", "restore", "verify-backup"].includes(cmd ?? "") && !!args[0]) ||
  (cmd === "convert-utf8" && /^[a-z_][a-z0-9_]*$/.test(args[0] ?? "")) ||
  (cmd === "grant" && /^[0-9a-f-]{36}$/i.test(args[0] ?? "") && Number.isInteger(Number(args[1])) && Number(args[1]) > 0);
if (!ok) {
  console.error(USAGE);
  process.exit(2);
}
const repoRoot = resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const fromRoot = (p: string) => (isAbsolute(p) ? p : resolve(repoRoot, p));
const storageDir = fromRoot(process.env.STORAGE_LOCAL_DIR ?? ".data/objects");
const withDb = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};
// With S3 storage the objects are not on this machine: a backup would silently contain the database only (D-042).
if ((cmd === "backup" || cmd === "restore") && process.env.STORAGE_DRIVER === "s3" && !args.includes("--no-objects")) {
  console.error(
    `STORAGE_DRIVER=s3: media objects live in the bucket, not in ${storageDir}, so pnpm ${cmd} cannot include them.
` +
      `Run it with --no-objects (database only) and copy the bucket separately (RUNBOOK: Back up and restore, S3 storage).`,
  );
  process.exit(2);
}
const sql = connect();
try {
  if (cmd === "migrate") {
    const applied = await migrate(sql);
    console.log(applied.length ? `applied ${applied.length} migration(s)` : "database is up to date");
  } else if (cmd === "status") {
    const all = loadMigrations();
    const [{ exists }] = (await sql`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`) as unknown as [{ exists: boolean }];
    const done = exists ? await sql<{ version: string; checksum: string; applied_at: Date }[]>`SELECT version, checksum, applied_at FROM schema_migrations` : [];
    const byV = new Map(done.map((d) => [d.version, d]));
    let drift = 0;
    for (const m of all) {
      const d = byV.get(m.version);
      const state = !d ? "pending" : d.checksum === m.checksum ? "applied" : "MODIFIED AFTER APPLY";
      if (d && d.checksum !== m.checksum) drift++;
      console.log(`${m.version}_${m.name}`.padEnd(40), state, d ? d.applied_at.toISOString() : "");
    }
    const unknown = done.filter((d) => !all.some((m) => m.version === d.version));
    for (const u of unknown) console.log(`${u.version}`.padEnd(40), "APPLIED BUT UNKNOWN TO THIS BUILD");
    if (drift || unknown.length) process.exitCode = 1;
  } else if (cmd === "backup") {
    const out = fromRoot(args[0]!);
    const m = await backup(sql, out, { objectsDir: args.includes("--no-objects") ? null : storageDir, log: console.log });
    const rows = m.tables.reduce((a, t) => a + t.rows, 0);
    console.log(`backup written to ${out}: ${m.tables.length} tables, ${rows} rows, ${m.objects.length} objects, schema ${m.migrations.at(-1)!.version}`);
  } else if (cmd === "restore") {
    const m = await restore(sql, fromRoot(args[0]!), { objectsDir: args.includes("--no-objects") ? null : storageDir, log: console.log });
    console.log(`restored ${m.tables.length} tables and ${m.objects.length} objects (backup of ${m.created_at}); start the app and run the sweeper once`);
  } else if (cmd === "verify-backup") {
    const dir = fromRoot(args[0]!);
    await readManifest(dir);
    const base = process.env.DATABASE_URL!;
    const r = await verifyBackup(sql, (db) => connect(withDb(base, db), { max: 2 }), dir, join(repoRoot, ".data", "restore-check"), { log: () => {} });
    for (const t of r.tables) if (!t.match) console.log(`MISMATCH ${t.name}: ${t.rows} rows (expected ${t.expected_rows})`);
    console.log(`tables: ${r.tables.filter((t) => t.match).length}/${r.tables.length} identical; objects: ${r.objects.checked - r.objects.bad.length}/${r.objects.checked} intact; missing live references: ${r.missing_references.length}`);
    for (const p of r.problems) console.log(`problem: ${p}`);
    const manifest = await readManifest(dir);
    await writeFile(
      join(dir, "verified.json"),
      JSON.stringify({ ok: r.ok, verified_at: new Date().toISOString(), backup_created_at: manifest.created_at, problems: r.problems }, null, 2),
    );
    console.log(r.ok ? "BACKUP VERIFIED" : "BACKUP NOT VERIFIED");
    if (!r.ok) process.exitCode = 1;
  } else if (cmd === "convert-utf8") {
    const db = args[0]!;
    const base = process.env.DATABASE_URL!;
    const sql = connect(withDb(base, "postgres"), { max: 2 }); // maintenance db: the target must have no connections
    try {
    const [row] = await sql<{ enc: string }[]>`SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = ${db}`;
    if (!row) throw new Error(`database ${db} does not exist`);
    if (row.enc === "UTF8") console.log(`${db} is already UTF-8; nothing to do`);
    else {
      const [{ n }] = (await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${db} AND pid <> pg_backend_pid()`) as unknown as [{ n: number }];
      if (n > 0) throw new Error(`${db} has ${n} open connection(s); stop the API, workers and integrations worker first`);
      const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
      const dir = join(repoRoot, ".data", "backups", `${db}-pre-utf8-${stamp}`);
      const old = connect(withDb(base, db), { max: 2 });
      const [{ has }] = (await old`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS has`) as unknown as [{ has: boolean }];
      const m = has ? await backup(old, dir, { objectsDir: null }) : null; // a never-migrated database has nothing to keep
      await old.end();
      const tmp = `${db}_utf8_${stamp}`;
      await sql.unsafe(`CREATE DATABASE ${tmp} ${UTF8_DB}`);
      const target = connect(withDb(base, tmp), { max: 2 });
      try {
        if (m) {
          await restore(target, dir, { objectsDir: null });
          const r = await verifyRestored(target, m, null);
          if (!r.ok) throw new Error(`converted copy differs from the original: ${r.problems.join("; ")}`);
        }
      } catch (e) {
        await target.end();
        await sql.unsafe(`DROP DATABASE IF EXISTS ${tmp} WITH (FORCE)`);
        throw e;
      }
      await target.end();
      await sql.unsafe(`ALTER DATABASE ${db} RENAME TO ${db}_${row.enc.toLowerCase()}_${stamp}`);
      await sql.unsafe(`ALTER DATABASE ${tmp} RENAME TO ${db}`);
      console.log(`${db} is now UTF-8 (${m ? `${m.tables.length} tables verified identical` : "it had no schema yet"}). The old database is kept as ${db}_${row.enc.toLowerCase()}_${stamp}; ${m ? `backup in ${dir}` : "no backup was needed"}.`);
    }
    } finally {
      await sql.end();
    }
  } else if (cmd === "sql") {
    const rows = await sql.unsafe(args[0]!);
    if (rows.length) console.table(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v]))));
    else console.log(`${rows.count ?? 0} row(s)`);
  } else {
    const [org, units, days = "365"] = args;
    const [o] = await sql`SELECT name FROM organizations WHERE id = ${org!}`;
    if (!o) throw new Error(`workspace ${org} not found`);
    await sql`SELECT credit_grant(${org!}, ${Number(units)}, now() + make_interval(days => ${Number(days)}), 'local-dev-1',
                                  ${"operator:" + randomUUID()}, 'Operator grant (pnpm credits:grant)')`;
    const [b] = await sql`SELECT credit_available(${org!})::int AS available`;
    console.log(`granted ${units} units to "${o.name}" (expires in ${days} days); available now: ${b!.available}`);
  }
} finally {
  await sql.end();
}
