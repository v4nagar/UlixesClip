/**
 * M8: backup / restore / verify and migration recovery against real PostgreSQL.
 * Uses its own throwaway databases (created through TEST_DATABASE_URL's server), so it never touches the shared test schema.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backup, connect, loadMigrations, migrate, readManifest, restore, UTF8_DB, verifyBackup, verifyRestored } from "../../src/index.js";
import type { Migration } from "../../src/index.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL is required for integration tests (this is a failure, not a skip)");
if (!/test/i.test(url)) throw new Error("refusing to use a database whose URL does not contain 'test'");

const withDb = (db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};
const admin = connect(url, { max: 2 });
const created: string[] = [];
const conns: Array<ReturnType<typeof connect>> = [];
async function freshDb(tag: string) {
  const db = `ulixes_test_m8_${tag}_${randomBytes(3).toString("hex")}`;
  await admin.unsafe(`CREATE DATABASE "${db}" ${UTF8_DB}`);
  created.push(db);
  const c = connect(withDb(db), { max: 4 });
  conns.push(c);
  return c;
}
const work = mkdtempSync(join(tmpdir(), "ulixes-m8-backup-"));

afterAll(async () => {
  await Promise.all(conns.map((c) => c.end()));
  for (const db of created) await admin.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
  await admin.end();
  rmSync(work, { recursive: true, force: true });
});

describe("backup → restore → verify", () => {
  let src: Awaited<ReturnType<typeof freshDb>>;
  const objects = join(work, "objects-src");
  const dir = join(work, "bk1");
  let orgId = "";

  beforeAll(async () => {
    src = await freshDb("src");
    await migrate(src, undefined, () => {});
    const [o] = await src`INSERT INTO organizations (name) VALUES ('Backup "quoted" org, with commas\nand a newline') RETURNING id`;
    orgId = o!.id;
    const [u] = await src`INSERT INTO users (email, display_name, password_hash) VALUES ('owner@example.test', 'Zoë 🎬 हिंदी', 'scrypt$x') RETURNING id`;
    await src`INSERT INTO memberships (organization_id, user_id, role) VALUES (${orgId}, ${u!.id}, 'owner')`;
    // Units via the ledger functions (bigserial ids, triggers), arrays, jsonb, timestamps.
    await src`SELECT credit_grant(${orgId}, 42, now() + interval '10 days', 'local-dev-1', ${"t:" + randomUUID()}, 'note with ''quotes''')`;
    for (let i = 0; i < 1200; i++) // more than one restore batch
      await src`INSERT INTO outbox_events (organization_id, topic, resource_type, resource_id, payload) VALUES (${orgId}, 't', 'job', ${randomUUID()}, ${src.json({ i, nested: { s: "tab\there", n: null } })})`;
    const key = `orgs/${orgId}/assets/a1/original.mp4`;
    await src`INSERT INTO assets (organization_id, state, original_filename, mime_type, size_bytes, object_key, duration_us, width, height, fps_num, fps_den, has_audio, sha256)
              VALUES (${orgId}, 'READY', 'a.mp4', 'video/mp4', 5, ${key}, 1000000, 16, 16, 30, 1, true, ${"b".repeat(64)})`;
    mkdirSync(join(objects, "objects", "orgs", orgId, "assets", "a1"), { recursive: true });
    writeFileSync(join(objects, "objects", ...key.split("/")), randomBytes(300_000));
    mkdirSync(join(objects, "objects", ".work-dead"), { recursive: true });
    writeFileSync(join(objects, "objects", ".work-dead", "scratch.bin"), "x"); // job scratch is not backed up
  });

  it("round-trips every row and object exactly, resets sequences, and skips job scratch", async () => {
    const m = await backup(src, dir, { objectsDir: objects });
    expect(m.migrations.map((x) => x.version)).toEqual(loadMigrations().map((x) => x.version));
    expect(m.tables.find((t) => t.name === "outbox_events")!.rows).toBe(1200 + (await src`SELECT count(*)::int AS n FROM outbox_events WHERE topic <> 't'`)[0]!.n);
    expect(m.objects.map((o) => o.path)).toEqual([`objects/orgs/${orgId}/assets/a1/original.mp4`]);
    await expect(backup(src, dir, { objectsDir: objects })).rejects.toThrow(/not empty/);

    const dst = await freshDb("dst");
    const restored = join(work, "objects-dst");
    await restore(dst, dir, { objectsDir: restored });
    const report = await verifyRestored(dst, m, restored);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.tables.every((t) => t.match)).toBe(true);
    const [org] = await dst`SELECT name FROM organizations WHERE id = ${orgId}`;
    expect(org!.name).toBe('Backup "quoted" org, with commas\nand a newline');
    const [u] = await dst`SELECT display_name FROM users`;
    expect(u!.display_name).toBe("Zoë 🎬 हिंदी");
    expect((await dst`SELECT credit_available(${orgId})::int AS n`)[0]!.n).toBe(42);
    // Sequences continue after restored ids; triggers are active again after the load.
    const [{ max }] = (await dst`SELECT max(id)::int AS max FROM outbox_events`) as unknown as [{ max: number }];
    const [next] = await dst`INSERT INTO outbox_events (organization_id, topic, resource_type, resource_id, payload) VALUES (${orgId}, 'after', 'job', ${randomUUID()}, '{}') RETURNING id`;
    expect(Number(next!.id)).toBeGreaterThan(max);
    const err = await dst`UPDATE assets SET object_key = 'x' WHERE organization_id = ${orgId}`.catch((e) => e);
    expect(err).toBeInstanceOf(Error); // asset identity is immutable (trigger) — triggers were re-enabled
  });

  it("detects tampering, a missing object and a dangling live reference", async () => {
    const m = await readManifest(dir);
    const dst = await freshDb("tamper");
    const restored = join(work, "objects-tamper");
    await restore(dst, dir, { objectsDir: restored });
    await dst`SET session_replication_role = replica`;
    await dst`UPDATE organizations SET name = 'changed' WHERE id = ${orgId}`;
    await dst`SET session_replication_role = DEFAULT`;
    rmSync(join(restored, "objects", "orgs", orgId, "assets", "a1", "original.mp4"));
    const r = await verifyRestored(dst, m, restored);
    expect(r.ok).toBe(false);
    expect(r.tables.find((t) => t.name === "organizations")!.match).toBe(false);
    expect(r.objects.bad).toEqual([`objects/orgs/${orgId}/assets/a1/original.mp4`]);

    // A READY asset whose file was never backed up is reported, not silently accepted.
    const m2 = { ...m, objects: [] };
    const r2 = await verifyRestored(dst, m2, restored);
    expect(r2.missing_references).toEqual([`orgs/${orgId}/assets/a1/original.mp4`]);
  });

  it("refuses a corrupt backup, a non-empty target, and a backup from an unknown schema version, before writing anything", async () => {
    const corrupt = join(work, "bk-corrupt");
    await backup(src, corrupt, { objectsDir: null });
    const f = join(corrupt, "db", "organizations.jsonl");
    writeFileSync(f, readFileSync(f, "utf8").replace("Backup", "Bakcup"));
    const t1 = await freshDb("corrupt");
    await expect(restore(t1, corrupt)).rejects.toThrow(/corrupt/);
    expect((await t1`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)[0]!.n).toBe(0);

    await expect(restore(src, dir)).rejects.toThrow(/not empty/);

    const t2 = await freshDb("older");
    await expect(restore(t2, dir, { migrations: loadMigrations().slice(0, -1) })).rejects.toThrow(/does not have/);
    expect((await t2`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)[0]!.n).toBe(0);
  });

  it("verifyBackup restores into a scratch database and directory and removes both", async () => {
    const scratch = join(work, "scratch");
    const before = (await admin`SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'ulixes_restore_check_%'`)[0]!.n;
    const r = await verifyBackup(admin, (db) => connect(withDb(db), { max: 2 }), dir, scratch);
    expect(r.ok).toBe(true);
    expect((await admin`SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'ulixes_restore_check_%'`)[0]!.n).toBe(before);
  }, 60_000);
});

describe("migration recovery", () => {
  it("refuses to migrate a database that is not UTF-8 (Hindi text would be unstorable)", async () => {
    const db = `ulixes_test_m8_latin1_${randomBytes(3).toString("hex")}`;
    await admin.unsafe(`CREATE DATABASE "${db}" ENCODING 'LATIN1' TEMPLATE template0 LOCALE 'C'`);
    created.push(db);
    const c = connect(withDb(db), { max: 1 });
    conns.push(c);
    await expect(migrate(c, undefined, () => {})).rejects.toThrow(/needs UTF8/);
    expect((await c`SELECT to_regclass('public.schema_migrations') AS t`)[0]!.t).toBeNull();
  });

  const good: Migration = { version: "9001", name: "good", sql: "CREATE TABLE m8_good (id int);", checksum: "g1" };
  const bad: Migration = { version: "9002", name: "bad", sql: "CREATE TABLE m8_bad (id int); SELECT 1/0;", checksum: "b1" };

  it("a failing migration rolls back the whole run; fixing it and re-running applies both", async () => {
    const db = await freshDb("migr");
    await expect(migrate(db, [good, bad], () => {})).rejects.toThrow(/division by zero/);
    expect((await db`SELECT to_regclass('public.m8_good') AS t`)[0]!.t).toBeNull();
    expect((await db`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'schema_migrations'`)[0]!.n).toBe(0);
    const fixed = { ...bad, sql: "CREATE TABLE m8_bad (id int);", checksum: "b2" };
    expect(await migrate(db, [good, fixed], () => {})).toEqual(["9001", "9002"]);
    expect(await migrate(db, [good, fixed], () => {})).toEqual([]);
  });

  it("refuses to run when an applied migration was edited", async () => {
    const db = await freshDb("drift");
    await migrate(db, [good], () => {});
    await expect(migrate(db, [{ ...good, checksum: "edited" }], () => {})).rejects.toThrow(/modified after being applied/);
  });

  it("concurrent starters apply each migration once", async () => {
    const db = await freshDb("race");
    const results = await Promise.all([migrate(db, undefined, () => {}), migrate(db, undefined, () => {}), migrate(db, undefined, () => {})]);
    expect(results.flat().sort()).toEqual(loadMigrations().map((m) => m.version));
    expect((await db`SELECT count(*)::int AS n FROM schema_migrations`)[0]!.n).toBe(loadMigrations().length);
  });
});
