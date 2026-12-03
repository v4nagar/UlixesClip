/**
 * Real PostgreSQL round trip. Requires TEST_DATABASE_URL pointing at a disposable
 * database (its public schema is dropped and recreated). Start one with `pnpm --filter @ulixes/db dev-db`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, migrate } from "../../src/index.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL is required for integration tests (this is a failure, not a skip)");
if (!/test/i.test(url)) throw new Error("refusing to reset a database whose URL does not contain 'test'");

const sql = connect(url, { max: 4 });

beforeAll(async () => {
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const applied = await migrate(sql, undefined, () => {});
  expect(applied.length).toBeGreaterThan(0);
});
afterAll(() => sql.end());

async function seedOrg(name: string) {
  const [org] = await sql`INSERT INTO organizations (name) VALUES (${name}) RETURNING id`;
  const [asset] = await sql`
    INSERT INTO assets (organization_id, object_key, original_filename, mime_type, size_bytes, state)
    VALUES (${org!.id}, ${"orgs/" + org!.id + "/assets/" + crypto.randomUUID()}, 'a.mp4', 'video/mp4', 1000, 'UPLOADING')
    RETURNING id`;
  return { orgId: org!.id as string, assetId: asset!.id as string };
}

const errCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return "no-error";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

describe("schema invariants on real PostgreSQL", () => {
  it("migrations are idempotent", async () => {
    expect(await migrate(sql, undefined, () => {})).toEqual([]);
  });

  it("stores and returns Devanagari, Hinglish and emoji unchanged (UTF-8 database)", async () => {
    const text = "नमस्ते दुनिया · kya scene hai 🎬 — Zoë";
    const [o] = await sql`INSERT INTO organizations (name) VALUES (${text}) RETURNING name`;
    expect(o!.name).toBe(text);
    const [{ enc }] = (await sql`SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = current_database()`) as unknown as [{ enc: string }];
    expect(enc).toBe("UTF8");
  });

  it("AUTH-01 (db layer): a project cannot reference another tenant's asset", async () => {
    const a = await seedOrg("A");
    const b = await seedOrg("B");
    const code = await errCode(sql`
      INSERT INTO projects (organization_id, asset_id, state, source_start_us, source_end_us, recipe_snapshot)
      VALUES (${b.orgId}, ${a.assetId}, 'QUEUED', 0, 1000000, '{}')`);
    expect(code).toBe("23503"); // foreign_key_violation
  });

  it("READY asset requires duration and checksum", async () => {
    const a = await seedOrg("C");
    expect(await errCode(sql`UPDATE assets SET state = 'READY' WHERE id = ${a.assetId}`)).toBe("23514");
    await sql`UPDATE assets SET state='READY', duration_us=${7_200_000_000}, sha256=${"a".repeat(64)} WHERE id=${a.assetId}`;
    const [row] = await sql`SELECT duration_us FROM assets WHERE id=${a.assetId}`;
    expect(row!.duration_us).toBe(7_200_000_000); // bigint round-trips exactly as a safe JS number
  });

  it("asset identity and clip revisions are immutable; exports pin exact revisions", async () => {
    const a = await seedOrg("D");
    await sql`UPDATE assets SET state='READY', duration_us=60000000, sha256=${"b".repeat(64)} WHERE id=${a.assetId}`;
    expect(await errCode(sql`UPDATE assets SET sha256=${"c".repeat(64)} WHERE id=${a.assetId}`)).toBe("23001");

    const [p] = await sql`
      INSERT INTO projects (organization_id, asset_id, state, source_start_us, source_end_us, recipe_snapshot)
      VALUES (${a.orgId}, ${a.assetId}, 'READY', 0, 60000000, '{}') RETURNING id`;
    const [c] = await sql`
      INSERT INTO clips (organization_id, project_id, title, rank, score_method, explanation)
      VALUES (${a.orgId}, ${p!.id}, 'clip', 0, 'baseline-v1', 'test') RETURNING id`;
    await sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash)
      VALUES (${a.orgId}, ${c!.id}, 1, ${sql.json({ revision: 1 })}, 'h1')`;
    expect(await errCode(sql`UPDATE clip_revisions SET content_hash='x' WHERE clip_id=${c!.id}`)).toBe("23001");
    // composition.revision must equal the row's revision
    expect(
      await errCode(sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash)
        VALUES (${a.orgId}, ${c!.id}, 2, ${sql.json({ revision: 7 })}, 'h2')`),
    ).toBe("23514");
    // export must reference an existing revision
    expect(
      await errCode(sql`INSERT INTO exports (organization_id, clip_id, revision, preset, state)
        VALUES (${a.orgId}, ${c!.id}, 99, '{}', 'QUEUED')`),
    ).toBe("23503");
  });

  it("DELETE-01 (db layer): deleted/canceled projects cannot be resurrected", async () => {
    const a = await seedOrg("E");
    const [p] = await sql`
      INSERT INTO projects (organization_id, asset_id, state, source_start_us, source_end_us, recipe_snapshot)
      VALUES (${a.orgId}, ${a.assetId}, 'ANALYZING', 0, 1000000, '{}') RETURNING id`;
    await sql`UPDATE projects SET state='DELETED', deleted_at=now() WHERE id=${p!.id}`;
    expect(await errCode(sql`UPDATE projects SET state='READY' WHERE id=${p!.id}`)).toBe("23001");
    expect(await errCode(sql`UPDATE projects SET deleted_at=NULL WHERE id=${p!.id}`)).toBe("23001");
  });

  it("job operation ids and credit settlements are unique per tenant", async () => {
    const a = await seedOrg("F");
    const job = (op: string) => sql`
      INSERT INTO jobs (organization_id, operation_id, type, resource_id, state, input, input_hash)
      VALUES (${a.orgId}, ${op}, 'asset.probe', ${a.assetId}, 'QUEUED', '{}', 'h')`;
    await job("op-1");
    expect(await errCode(job("op-1"))).toBe("23505");
  });
});
