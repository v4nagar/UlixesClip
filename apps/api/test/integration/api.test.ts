/**
 * API against real PostgreSQL (TEST_DATABASE_URL, schema reset) and real local storage (temp dir).
 * Covers AUTH-01, AUTH-02, UPLOAD-01, idempotency, project lifecycle and CSRF.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, migrate } from "@ulixes/db";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL is required (integration tests are a failure, not a skip, without it)");
if (!/test/i.test(url)) throw new Error("refusing to reset a non-test database");

const storageDir = mkdtempSync(join(tmpdir(), "ulixes-api-"));
const cfg = {
  ...loadConfig({ DATABASE_URL: url, STORAGE_LOCAL_DIR: storageDir, APP_ORIGIN: "http://localhost:3000", NODE_ENV: "test" }),
};
cfg.limits.partSizeBytes = 1024; // tiny parts so tests exercise multipart
cfg.limits.maxSourceBytes = 10_000;
const sql = connect(url, { max: 5 });
let app: FastifyInstance;

beforeAll(async () => {
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(sql, undefined, () => {});
  app = await buildApp(cfg, sql, { logger: false });
});
afterAll(async () => {
  await app.close();
  await sql.end();
  rmSync(storageDir, { recursive: true, force: true });
});

interface Client {
  cookie: string;
  orgId: string;
  req: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
}

let seq = 0;
async function signup(name = `u${++seq}`): Promise<Client> {
  const email = `${name}-${Date.now()}@example.test`;
  const r = await app.inject({ method: "POST", url: "/v1/auth/signup", headers: { "x-ulixes-csrf": "1" }, payload: { email, password: "correct horse battery" } });
  expect(r.statusCode, r.body).toBe(201);
  const cookie = String(r.headers["set-cookie"]).split(";")[0]!;
  const me = await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } });
  const orgId = me.json().workspaces[0].id;
  const client: Client = {
    cookie,
    orgId,
    req: (method, path, body, headers = {}) =>
      app.inject({
        method: method as never,
        url: path,
        headers: { cookie, "x-ulixes-csrf": "1", "x-ulixes-org": client.orgId, ...headers },
        ...(body === undefined ? {} : { payload: body as never }),
      }),
  };
  return Object.assign(client, { email });
}

const key = () => `k-${crypto.randomUUID()}`;
const bytes = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + 3) % 251));

async function putPart(u: string, data: Buffer) {
  const path = u.replace(cfg.publicApiBase, "");
  return app.inject({ method: "PUT", url: path, headers: { "content-type": "application/octet-stream" }, payload: data });
}

async function uploadAll(c: Client, data: Buffer, opts: { stopAfter?: number } = {}) {
  const create = await c.req("POST", "/v1/uploads", { filename: "talk.mp4", mime_type: "video/mp4", size_bytes: data.length }, { "idempotency-key": key() });
  expect(create.statusCode, create.body).toBe(201);
  const up = create.json();
  const nums = Array.from({ length: up.part_count }, (_, i) => i + 1).slice(0, opts.stopAfter);
  const urls = nums.length ? (await c.req("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: nums })).json().parts : [];
  for (const p of urls) {
    const r = await putPart(p.url, data.subarray((p.n - 1) * up.part_size, (p.n - 1) * up.part_size + p.size));
    expect(r.statusCode, r.body).toBe(200);
  }
  return up;
}

describe("auth", () => {
  it("rejects unauthenticated and CSRF-less requests", async () => {
    expect((await app.inject({ method: "GET", url: "/v1/projects" })).statusCode).toBe(401);
    const c = await signup();
    const noCsrf = await app.inject({ method: "POST", url: "/v1/uploads", headers: { cookie: c.cookie, "x-ulixes-org": c.orgId }, payload: {} });
    expect(noCsrf.statusCode).toBe(403);
    const crossOrigin = await c.req("POST", "/v1/orgs", { name: "x" }, { origin: "https://evil.example" });
    expect(crossOrigin.statusCode).toBe(403);
  });

  it("login/logout and duplicate signup", async () => {
    const email = `dup-${Date.now()}@example.test`;
    const h = { "x-ulixes-csrf": "1" };
    expect((await app.inject({ method: "POST", url: "/v1/auth/signup", headers: h, payload: { email, password: "correct horse battery" } })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: "/v1/auth/signup", headers: h, payload: { email, password: "correct horse battery" } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/v1/auth/login", headers: h, payload: { email, password: "wrong password!!" } })).statusCode).toBe(401);
    const ok = await app.inject({ method: "POST", url: "/v1/auth/login", headers: h, payload: { email: email.toUpperCase(), password: "correct horse battery" } });
    expect(ok.statusCode).toBe(200);
    const cookie = String(ok.headers["set-cookie"]).split(";")[0]!;
    expect((await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } })).statusCode).toBe(200);
    await app.inject({ method: "POST", url: "/v1/auth/logout", headers: { cookie, ...h } });
    expect((await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } })).statusCode).toBe(401);
  });

  it("errors follow the standard shape with request_id", async () => {
    const r = await app.inject({ method: "GET", url: "/v1/projects" });
    expect(Object.keys(r.json()).sort()).toEqual(["code", "details", "message", "request_id", "retryable"]);
  });
});

describe("UPLOAD-01 resumable multipart upload", () => {
  it("resumes after interruption and produces one verified asset + one probe job", async () => {
    const c = await signup();
    const data = bytes(2500); // 3 parts of 1024/1024/452
    const up = await uploadAll(c, data, { stopAfter: 1 });
    // "network drops": client comes back and asks what is done
    const state = (await c.req("GET", `/v1/uploads/${up.id}`)).json();
    expect(state.completed_parts).toEqual([1]);
    expect((await c.req("POST", `/v1/uploads/${up.id}/complete`)).statusCode).toBe(409); // incomplete
    const rest = (await c.req("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: [2, 3] })).json().parts;
    // a wrong-size part is rejected and can be retried
    expect((await putPart(rest[1].url, bytes(10))).statusCode).toBe(422);
    for (const p of rest) expect((await putPart(p.url, data.subarray((p.n - 1) * 1024, (p.n - 1) * 1024 + p.size))).statusCode).toBe(200);
    // re-uploading an already completed part is harmless
    const again = (await c.req("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: [1] })).json().parts[0];
    expect((await putPart(again.url, data.subarray(0, 1024))).statusCode).toBe(200);

    const done = await c.req("POST", `/v1/uploads/${up.id}/complete`);
    expect(done.statusCode, done.body).toBe(200);
    const replay = await c.req("POST", `/v1/uploads/${up.id}/complete`);
    expect(replay.json().job_id).toBe(done.json().job_id);

    const asset = (await c.req("GET", `/v1/assets/${up.asset_id}`)).json();
    expect(asset.state).toBe("VALIDATING");
    expect(asset.sha256).toBe(createHash("sha256").update(data).digest("hex"));
    const jobs = await sql`SELECT * FROM jobs WHERE resource_id = ${up.asset_id}`;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.type).toBe("asset.probe");
  });

  it("rejects tampered or expired part URLs and oversize/unsupported uploads", async () => {
    const c = await signup();
    const up = await uploadAll(c, bytes(100), { stopAfter: 0 });
    const [p] = (await c.req("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: [1] })).json().parts;
    expect((await putPart(p.url.replace(/sig=[^&]+/, "sig=AAAA"), bytes(100))).statusCode).toBe(403);
    expect((await putPart(p.url.replace(/exp=\d+/, "exp=1"), bytes(100))).statusCode).toBe(403);
    const big = await c.req("POST", "/v1/uploads", { filename: "a.mp4", mime_type: "video/mp4", size_bytes: 10_001 }, { "idempotency-key": key() });
    expect(big.statusCode).toBe(422);
    const exe = await c.req("POST", "/v1/uploads", { filename: "a.exe", mime_type: "application/x-msdownload", size_bytes: 10 }, { "idempotency-key": key() });
    expect(exe.json().code).toBe("upload.unsupported_type");
  });

  it("Idempotency-Key: same body replays, different body conflicts", async () => {
    const c = await signup();
    const k = key();
    const body = { filename: "a.mp4", mime_type: "video/mp4", size_bytes: 50 };
    const a = await c.req("POST", "/v1/uploads", body, { "idempotency-key": k });
    const b = await c.req("POST", "/v1/uploads", body, { "idempotency-key": k });
    expect(b.json().id).toBe(a.json().id);
    const d = await c.req("POST", "/v1/uploads", { ...body, size_bytes: 51 }, { "idempotency-key": k });
    expect(d.statusCode).toBe(409);
    expect((await c.req("POST", "/v1/uploads", body)).statusCode).toBe(400);
  });
});

async function readyAsset(c: Client) {
  const up = await uploadAll(c, bytes(300));
  await c.req("POST", `/v1/uploads/${up.id}/complete`);
  // Simulate the worker's verified result (worker behaviour itself is tested in workers/media tests).
  const proxyKey = `orgs/${c.orgId}/assets/${up.asset_id}/proxy.mp4`;
  await sql`UPDATE assets SET state='READY', duration_us=60000000, width=1920, height=1080, fps_num=30, fps_den=1, has_audio=true,
            artifacts=${sql.json({ proxy: proxyKey, thumbnail: `orgs/${c.orgId}/assets/${up.asset_id}/thumb.jpg` })}
            WHERE id=${up.asset_id}`;
  return up.asset_id as string;
}

const recipe = { language: "en", clip_min_s: 30, clip_max_s: 60, aspect: "9:16" };

describe("projects", () => {
  it("creates, lists with cursor, shows, cancels and deletes", async () => {
    const c = await signup();
    const assetId = await readyAsset(c);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await c.req("POST", "/v1/projects", { asset_id: assetId, title: `P${i}`, recipe }, { "idempotency-key": key() });
      expect(r.statusCode, r.body).toBe(201);
      ids.push(r.json().id);
    }
    const page1 = (await c.req("GET", "/v1/projects?limit=2")).json();
    expect(page1.items.map((p: { title: string }) => p.title)).toEqual(["P2", "P1"]);
    const page2 = (await c.req("GET", `/v1/projects?limit=2&cursor=${page1.next_cursor}`)).json();
    expect(page2.items.map((p: { title: string }) => p.title)).toEqual(["P0"]);
    expect(page2.next_cursor).toBeNull();

    const detail = (await c.req("GET", `/v1/projects/${ids[0]}`)).json();
    expect(detail.project.state).toBe("QUEUED");
    expect(detail.project.recipe_snapshot).toMatchObject({ ...recipe, version: 1 });
    expect(detail.asset.media.proxy.url).toContain("/storage/objects/");
    expect(detail.jobs.map((j: { type: string }) => j.type)).toContain("project.analyze");

    const ev = (await c.req("GET", `/v1/projects/${ids[0]}/events`)).json();
    expect(ev.events.map((e: { topic: string }) => e.topic)).toContain("project.queued");

    expect((await c.req("POST", `/v1/projects/${ids[1]}/cancel`)).json().state).toBe("CANCELED");
    const job = await sql`SELECT state FROM jobs WHERE resource_id = ${ids[1]!}`;
    expect(job[0]!.state).toBe("CANCELED");

    expect((await c.req("DELETE", `/v1/projects/${ids[2]}`)).statusCode).toBe(204);
    expect((await c.req("GET", `/v1/projects/${ids[2]}`)).statusCode).toBe(404);
    expect((await c.req("GET", "/v1/projects")).json().items).toHaveLength(2);
  });

  it("validates interval, recipe and asset readiness", async () => {
    const c = await signup();
    const assetId = await readyAsset(c);
    const bad = await c.req("POST", "/v1/projects", { asset_id: assetId, source_start_us: 0, source_end_us: 61_000_000, recipe }, { "idempotency-key": key() });
    expect(bad.json().code).toBe("project.interval");
    const range = await c.req("POST", "/v1/projects", { asset_id: assetId, recipe: { ...recipe, clip_min_s: 90, clip_max_s: 30 } }, { "idempotency-key": key() });
    expect(range.json().code).toBe("recipe.duration_range");
    const up = await uploadAll(c, bytes(10));
    const notReady = await c.req("POST", "/v1/projects", { asset_id: up.asset_id, recipe }, { "idempotency-key": key() });
    expect(notReady.json().code).toBe("asset.not_ready");
  });
});

describe("clip suggestions and transcript", () => {
  it("lists clips, shows composition + revisions and transcript; other tenants and deleted projects get 404", async () => {
    const a = await signup("clipper");
    const b = await signup("outsider");
    const assetId = await readyAsset(a);
    const p = (await a.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).json();
    expect((await a.req("GET", `/v1/projects/${p.id}/clips`)).json().items).toEqual([]);
    expect((await a.req("GET", `/v1/projects/${p.id}/transcript`)).statusCode).toBe(404);

    // Simulate the analyze worker's committed result (worker behaviour is tested in workers/media tests).
    const words = [{ id: "w000001", source_start_us: 1_000_000, source_end_us: 1_400_000, text_original: "Hello.", text_corrected: null, language: "en", speaker_id: null, confidence: 0.9 }];
    const wordsKey = `orgs/${a.orgId}/assets/${assetId}/transcripts/t.json`;
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const file = join(storageDir, "objects", ...wordsKey.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ schema_version: 1, language: "en", provider: "faster-whisper", model: "tiny", words }));
    const [run] = await sql`INSERT INTO analysis_runs (organization_id, project_id, attempt, versions, input_hash, status)
                            VALUES (${a.orgId}, ${p.id}, 1, '{}', 'h', 'SUCCEEDED') RETURNING id`;
    const [tv] = await sql`INSERT INTO transcript_versions (organization_id, analysis_run_id, language, words_object_key, word_count, checksum)
                           VALUES (${a.orgId}, ${run!.id}, 'en', ${wordsKey}, 1, 'c') RETURNING id`;
    const [clip] = await sql`INSERT INTO clips (organization_id, project_id, title, rank, score, score_method, explanation, source_start_us, source_end_us, transcript_version_id)
                             VALUES (${a.orgId}, ${p.id}, 'Hello', 0, 72.5, 'baseline-v1', 'Baseline rules: test.', 900000, 1650000, ${tv!.id}) RETURNING id`;
    const comp = { schema_version: 1, revision: 1, spans: [{ id: "span-1", source_start_us: 900000, source_end_us: 1650000 }] };
    await sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type)
              VALUES (${a.orgId}, ${clip!.id}, 1, ${sql.json(comp)}, 'h', 'initial')`;

    const list = (await a.req("GET", `/v1/projects/${p.id}/clips`)).json().items;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: clip!.id, score: 72.5, score_method: "baseline-v1", source_start_us: 900000, source_end_us: 1650000 });
    const one = (await a.req("GET", `/v1/clips/${clip!.id}`)).json();
    expect(one.composition).toEqual(comp);
    expect(one.revisions).toEqual([expect.objectContaining({ revision: 1, operation_type: "initial" })]);
    const t = (await a.req("GET", `/v1/projects/${p.id}/transcript`)).json();
    expect(t).toMatchObject({ transcript_version_id: tv!.id, language: "en", model: "tiny", words });

    for (const path of [`/v1/projects/${p.id}/clips`, `/v1/clips/${clip!.id}`, `/v1/projects/${p.id}/transcript`]) {
      const r = await b.req("GET", path);
      expect(r.statusCode, path).toBe(404);
      expect(r.body).not.toContain("Hello");
    }
    expect((await a.req("DELETE", `/v1/projects/${p.id}`)).statusCode).toBe(204);
    expect((await a.req("GET", `/v1/clips/${clip!.id}`)).statusCode).toBe(404);
  });
});

describe("previews and exports", () => {
  async function seedClip(c: Client) {
    const assetId = await readyAsset(c);
    const p = (await c.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).json();
    const [clip] = await sql`INSERT INTO clips (organization_id, project_id, title, rank, score, score_method, explanation, source_start_us, source_end_us)
                             VALUES (${c.orgId}, ${p.id}, 'Habit one', 0, 80, 'baseline-v1', 'Baseline rules: test.', 1000000, 31000000) RETURNING id`;
    for (const revision of [1, 2]) {
      const comp = { schema_version: 1, revision, canvas: { width: 1080, height: 1920, fps_num: 30, fps_den: 1 }, spans: [] };
      await sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type)
                VALUES (${c.orgId}, ${clip!.id}, ${revision}, ${sql.json(comp)}, ${`h${revision}`}, 'initial')`;
    }
    await sql`UPDATE clips SET current_revision = 2 WHERE id = ${clip!.id}`;
    return { projectId: p.id as string, clipId: clip!.id as string };
  }

  it("shows the latest verified preview with its revision and flags it stale after edits", async () => {
    const a = await signup("previewer");
    const { projectId, clipId } = await seedClip(a);
    const key1 = `orgs/${a.orgId}/clips/${clipId}/preview-r1.mp4`;
    await sql`UPDATE clips SET preview_state='READY', preview=${sql.json({ revision: 1, object_key: key1, width: 540, height: 960 })} WHERE id=${clipId}`;
    let c = (await a.req("GET", `/v1/projects/${projectId}/clips`)).json().items[0];
    expect(c.preview).toMatchObject({ revision: 1, stale: true }); // rendered from revision 1, clip is at 2
    expect(JSON.stringify(c)).not.toContain("object_key");
    await sql`UPDATE clips SET preview=${sql.json({ revision: 2, object_key: key1.replace("r1", "r2"), width: 540, height: 960 })} WHERE id=${clipId}`;
    c = (await a.req("GET", `/v1/clips/${clipId}`)).json();
    expect(c.preview).toMatchObject({ revision: 2, width: 540, height: 960, stale: false });
    expect(c.preview.url).toContain("/storage/objects/");
    await sql`UPDATE clips SET preview_state='FAILED', preview=${sql.json({ error: { message: "boom" } })} WHERE id=${clipId}`;
    c = (await a.req("GET", `/v1/clips/${clipId}`)).json();
    expect(c.preview).toBeNull();
    expect(c.preview_error).toBe("boom");
  });

  it("creates exports of an exact revision, lists, downloads, cancels; enforces roles and tenancy", async () => {
    const owner = await signup("exporter");
    const viewer = await signup("exp-viewer");
    const other = await signup("exp-other");
    const { projectId, clipId } = await seedClip(owner);

    const idem = key();
    const r1 = await owner.req("POST", `/v1/clips/${clipId}/exports`, { revision: 1, captions: "none" }, { "idempotency-key": idem });
    expect(r1.statusCode, r1.body).toBe(202);
    const e1 = r1.json();
    expect(e1).toMatchObject({ clip_id: clipId, revision: 1, state: "QUEUED", downloads: null });
    expect(e1.preset).toMatchObject({ captions: "none", width: 1080, height: 1920 });
    const replay = await owner.req("POST", `/v1/clips/${clipId}/exports`, { revision: 1, captions: "none" }, { "idempotency-key": idem });
    expect(replay.json().id).toBe(e1.id);
    const [job] = await sql`SELECT type, input FROM jobs WHERE resource_id = ${e1.id}`;
    expect(job).toMatchObject({ type: "export.render", input: { revision: 1 } });

    const e2 = (await owner.req("POST", `/v1/clips/${clipId}/exports`, {}, { "idempotency-key": key() })).json();
    expect(e2).toMatchObject({ revision: 2, preset: { captions: "burn" } }); // default = current revision
    const missing = await owner.req("POST", `/v1/clips/${clipId}/exports`, { revision: 9 }, { "idempotency-key": key() });
    expect(missing.json().code).toBe("export.revision_missing");

    // Simulate the worker's verified result, then download with a real filename.
    const base = `orgs/${owner.orgId}/exports/${e1.id}`;
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(storageDir, "objects", ...base.split("/")), { recursive: true });
    writeFileSync(join(storageDir, "objects", ...`${base}/habit-one.mp4`.split("/")), Buffer.from("mp4-bytes"));
    writeFileSync(join(storageDir, "objects", ...`${base}/habit-one.srt`.split("/")), "1\n00:00:00,000 --> 00:00:01,000\nhi\n\n");
    await sql`UPDATE exports SET state='READY', object_key=${`${base}/habit-one.mp4`}, sha256='abc', duration_us=30000000,
              sidecars=${sql.json({ srt: `${base}/habit-one.srt`, vtt: `${base}/habit-one.vtt` })} WHERE id=${e1.id}`;
    const ready = (await owner.req("GET", `/v1/exports/${e1.id}`)).json();
    expect(ready.state).toBe("READY");
    expect(JSON.stringify(ready)).not.toContain("cache_key");
    const dl = await app.inject({ method: "GET", url: ready.downloads.mp4.url.replace(/^.*\/storage\//, "/storage/") });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-disposition"]).toBe('attachment; filename="habit-one.mp4"');
    expect(dl.body).toBe("mp4-bytes");
    const srt = await app.inject({ method: "GET", url: ready.downloads.srt.url.replace(/^.*\/storage\//, "/storage/") });
    expect(srt.headers["content-type"]).toContain("application/x-subrip");

    const list = (await owner.req("GET", `/v1/clips/${clipId}/exports`)).json().items;
    expect(list.map((e: { id: string }) => e.id)).toEqual([e2.id, e1.id]);
    expect((await owner.req("POST", `/v1/exports/${e2.id}/cancel`)).json().state).toBe("CANCELED");
    const [j2] = await sql`SELECT state FROM jobs WHERE resource_id = ${e2.id}`;
    expect(j2!.state).toBe("CANCELED");
    expect((await owner.req("POST", `/v1/exports/${e1.id}/cancel`)).json().code).toBe("export.not_active");

    const vEmail = (viewer as unknown as { email: string }).email;
    expect((await owner.req("POST", "/v1/orgs/current/members", { email: vEmail, role: "viewer" })).statusCode).toBe(201);
    viewer.orgId = owner.orgId;
    expect((await viewer.req("GET", `/v1/exports/${e1.id}`)).statusCode).toBe(200);
    expect((await viewer.req("POST", `/v1/clips/${clipId}/exports`, {}, { "idempotency-key": key() })).statusCode).toBe(403);
    expect((await viewer.req("POST", `/v1/exports/${e1.id}/cancel`)).statusCode).toBe(403);

    for (const [m, path] of [["GET", `/v1/exports/${e1.id}`], ["GET", `/v1/clips/${clipId}/exports`], ["POST", `/v1/exports/${e1.id}/cancel`]] as const) {
      const r = await other.req(m, path);
      expect(r.statusCode, path).toBe(404);
      expect(r.body).not.toContain("storage/objects");
    }
    expect((await other.req("POST", `/v1/clips/${clipId}/exports`, {}, { "idempotency-key": key() })).statusCode).toBe(404);

    // Deleting the project revokes already-issued download links.
    expect((await owner.req("DELETE", `/v1/projects/${projectId}`)).statusCode).toBeLessThan(300);
    const gone = await app.inject({ method: "GET", url: ready.downloads.mp4.url.replace(/^.*\/storage\//, "/storage/") });
    expect(gone.statusCode).toBe(404);
  });
});

describe("EDIT-01 / EDIT-02 reversible editor", () => {
  const words = [
    { id: "w000001", source_start_us: 10_000_000, source_end_us: 10_500_000, text_original: "Hello", text_corrected: null, language: "en", speaker_id: null, confidence: 0.9 },
    { id: "w000002", source_start_us: 30_000_000, source_end_us: 30_400_000, text_original: "world.", text_corrected: null, language: "en", speaker_id: null, confidence: 0.9 },
  ];
  async function seedEditable(c: Client) {
    const assetId = await readyAsset(c);
    const p = (await c.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).json();
    await sql`UPDATE projects SET state = 'READY' WHERE id = ${p.id}`;
    const wordsKey = `orgs/${c.orgId}/assets/${assetId}/transcripts/t.json`;
    const { mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const file = join(storageDir, "objects", ...wordsKey.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ schema_version: 1, language: "en", provider: "faster-whisper", model: "tiny", words }));
    const [run] = await sql`INSERT INTO analysis_runs (organization_id, project_id, attempt, versions, input_hash, status)
                            VALUES (${c.orgId}, ${p.id}, 1, '{}', 'h', 'SUCCEEDED') RETURNING id`;
    const [tv] = await sql`INSERT INTO transcript_versions (organization_id, analysis_run_id, language, words_object_key, word_count, checksum)
                           VALUES (${c.orgId}, ${run!.id}, 'en', ${wordsKey}, 2, 'c') RETURNING id`;
    const [clip] = await sql`INSERT INTO clips (organization_id, project_id, title, rank, score, score_method, explanation, source_start_us, source_end_us, transcript_version_id)
                             VALUES (${c.orgId}, ${p.id}, 'Two spans', 0, 70, 'baseline-v1', 'Baseline rules: test.', 10000000, 40000000, ${tv!.id}) RETURNING id`;
    const { fixturesDir } = await import("@ulixes/contracts");
    const comp = { ...JSON.parse(readFileSync(join(fixturesDir, "compositions/two-span.json"), "utf8")), revision: 1, source_asset_id: assetId, transcript_version_id: tv!.id };
    await sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type)
              VALUES (${c.orgId}, ${clip!.id}, 1, ${sql.json(comp)}, 'h1', 'initial')`;
    return { projectId: p.id as string, clipId: clip!.id as string, comp };
  }
  const opId = () => `op-${crypto.randomUUID()}`;

  it("EDIT-01: two edits on the same base revision — exactly one wins, the other gets 409 with the current revision", async () => {
    const a = await signup("editor-a");
    const { clipId } = await seedEditable(a);
    const fix = { operation_id: opId(), base_revision: 1, type: "caption.replace_text", payload: { word_id: "w000001", text: "Hi" } };
    const cut = { operation_id: opId(), base_revision: 1, type: "timeline.trim", payload: { span_id: "span-a", source_start_us: 12_000_000, source_end_us: 20_000_000 } };
    const [r1, r2] = await Promise.all([a.req("POST", `/v1/clips/${clipId}/operations`, fix), a.req("POST", `/v1/clips/${clipId}/operations`, cut)]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([200, 409]);
    const [won, lost] = r1.statusCode === 200 ? [r1, r2] : [r2, r1];
    expect(lost.json()).toMatchObject({ code: "revision.conflict", details: { current_revision: 2, base_revision: 1 } });
    const clip = won.json();
    expect(clip).toMatchObject({ current_revision: 2, applied_revision: 2, replayed: false, preview_state: "PENDING" });
    const losingType = won === r1 ? "timeline.trim" : "caption.replace_text";
    expect(clip.revisions[0]).toMatchObject({ revision: 2, base_revision: 1, operation_type: won === r1 ? "caption.replace_text" : "timeline.trim" });
    // the losing edit left no trace
    if (losingType === "timeline.trim") expect(clip.composition.spans[0].source_start_us).toBe(10_000_000);
    else expect(clip.composition.captions.overrides).toEqual({});

    // replay of the winner is idempotent; reusing its ID for another edit is refused
    const winnerBody = won === r1 ? fix : cut;
    const replay = await a.req("POST", `/v1/clips/${clipId}/operations`, winnerBody);
    expect(replay.json()).toMatchObject({ applied_revision: 2, replayed: true, current_revision: 2 });
    const reuse = await a.req("POST", `/v1/clips/${clipId}/operations`, { ...winnerBody, payload: { word_id: "w000002", text: "x" }, type: "caption.replace_text" });
    expect(reuse.statusCode).toBe(409);
    expect(reuse.json().code).toBe("operation.id_reused");
    const jobs = await sql`SELECT input FROM jobs WHERE resource_id = ${clipId} AND type = 'clip.preview'`;
    expect(jobs.map((j) => j.input.revision)).toEqual([2]);
  });

  it("EDIT-02: correction, cut, reorder, crop, style, gain; undo/redo/restore as new revisions; validation errors", async () => {
    const a = await signup("editor-b");
    const { clipId, comp } = await seedEditable(a);
    let rev = 1;
    const edit = async (type: string, payload: object, expectStatus = 200) => {
      const r = await a.req("POST", `/v1/clips/${clipId}/operations`, { operation_id: opId(), base_revision: rev, type, payload });
      expect(r.statusCode, r.body).toBe(expectStatus);
      if (r.statusCode === 200) rev = r.json().current_revision;
      return r.json();
    };
    await edit("caption.replace_text", { word_id: "w000002", text: "World!" });
    let c = await edit("timeline.remove_span", { source_start_us: 14_000_000, source_end_us: 16_000_000 });
    expect(c.composition.spans.map((s: { id: string }) => s.id)).toEqual(["span-a", "span-a-s2", "span-b"]);
    expect(c.composition.expected_output_duration_us).toBe(18_000_000);
    c = await edit("timeline.reorder", { span_ids: ["span-b", "span-a", "span-a-s2"] });
    c = await edit("crop.set_keyframe", { span_id: "span-b", keyframe: { source_time_us: 30_000_000, x: 0.5, y: 0, width: 0.31640625, height: 1 } });
    c = await edit("caption.set_style", { style: { ...comp.captions.style, font_size_px: 72, fill: "#FFE600" } });
    c = await edit("audio.set_gain", { gain_db: -6 });
    expect(rev).toBe(7);
    expect(c.history).toEqual({ undo_to: 6, redo_to: null });

    // validation: useful errors, nothing written
    expect((await edit("timeline.remove_span", { source_start_us: 0, source_end_us: 60_000_000 }, 422)).code).toBe("timeline.empty");
    expect((await edit("caption.replace_text", { word_id: "w999999", text: "x" }, 422)).code).toBe("caption.unknown_word");
    expect((await edit("timeline.reorder", { span_ids: ["span-b"] }, 422)).code).toBe("reorder.not_permutation");
    expect((await edit("timeline.trim", { span_id: "span-b", source_start_us: 30_000_000, source_end_us: 70_000_000 }, 422)).code).toBe("span.out_of_bounds");
    expect((await edit("audio.set_gain", { gain_db: 99 }, 422)).code).toBe("operation.invalid");
    expect((await edit("revision.redo", {}, 409)).code).toBe("history.nothing_to_redo");
    const stale = await a.req("POST", `/v1/clips/${clipId}/operations`, { operation_id: opId(), base_revision: 3, type: "audio.set_gain", payload: { gain_db: 0 } });
    expect(stale.json()).toMatchObject({ code: "revision.conflict", details: { current_revision: 7 } });

    // undo twice, redo once: each is a new revision whose content equals an earlier one
    const contentOf = async (r: number) => {
      const [row] = await sql`SELECT composition FROM clip_revisions WHERE clip_id = ${clipId} AND revision = ${r}`;
      const { revision: _r, ...rest } = row!.composition;
      return rest;
    };
    c = await edit("revision.undo", {});
    expect(c.current_revision).toBe(8);
    expect(await contentOf(8)).toEqual(await contentOf(6));
    expect(c.history).toEqual({ undo_to: 5, redo_to: 7 });
    c = await edit("revision.undo", {});
    expect(await contentOf(9)).toEqual(await contentOf(5));
    c = await edit("revision.redo", {});
    expect(await contentOf(10)).toEqual(await contentOf(6));
    expect(c.history).toEqual({ undo_to: 5, redo_to: 7 });
    expect(c.revisions[0]).toMatchObject({ revision: 10, operation_type: "revision.redo", restored_from: 6, base_revision: 9 });

    // explicit restore of the original; historical revisions are untouched
    const r = await a.req("POST", `/v1/clips/${clipId}/restore`, { operation_id: opId(), base_revision: 10, revision: 1 });
    expect(r.statusCode, r.body).toBe(200);
    expect(await contentOf(11)).toEqual(await contentOf(1));
    expect(r.json().history).toEqual({ undo_to: 6, redo_to: null }); // revision 10 has the content of 6
    expect((await sql`SELECT count(*)::int AS n FROM clip_revisions WHERE clip_id = ${clipId}`)[0]!.n).toBe(11);
    await expect(sql`UPDATE clip_revisions SET content_hash = 'x' WHERE clip_id = ${clipId} AND revision = 1`).rejects.toThrow();

    // reload: GET returns the persisted state
    const reloaded = (await a.req("GET", `/v1/clips/${clipId}`)).json();
    expect(reloaded).toMatchObject({ current_revision: 11, source: { width: 1920, height: 1080, duration_us: 60_000_000 } });
    expect(reloaded.composition.revision).toBe(11);
    const previews = await sql`SELECT input FROM jobs WHERE resource_id = ${clipId} AND type = 'clip.preview' ORDER BY created_at`;
    expect(previews.map((j) => j.input.revision)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("EXPORT-01: an edit after an export is queued does not change what the export renders", async () => {
    const a = await signup("editor-c");
    const { clipId } = await seedEditable(a);
    const e = (await a.req("POST", `/v1/clips/${clipId}/exports`, { revision: 1 }, { "idempotency-key": key() })).json();
    const r = await a.req("POST", `/v1/clips/${clipId}/operations`, { operation_id: opId(), base_revision: 1, type: "audio.set_gain", payload: { gain_db: 3 } });
    expect(r.json().current_revision).toBe(2);
    expect((await a.req("GET", `/v1/exports/${e.id}`)).json().revision).toBe(1);
    const [job] = await sql`SELECT input FROM jobs WHERE resource_id = ${e.id}`;
    expect(job!.input.revision).toBe(1);
  });

  it("viewers cannot edit, other tenants get 404, deleted projects cannot be edited", async () => {
    const owner = await signup("editor-own");
    const viewer = await signup("editor-view");
    const other = await signup("editor-other");
    const { clipId, projectId } = await seedEditable(owner);
    const body = () => ({ operation_id: opId(), base_revision: 1, type: "audio.set_gain", payload: { gain_db: 1 } });
    const vEmail = (viewer as unknown as { email: string }).email;
    expect((await owner.req("POST", "/v1/orgs/current/members", { email: vEmail, role: "viewer" })).statusCode).toBe(201);
    viewer.orgId = owner.orgId;
    expect((await viewer.req("GET", `/v1/clips/${clipId}`)).statusCode).toBe(200);
    expect((await viewer.req("POST", `/v1/clips/${clipId}/operations`, body())).statusCode).toBe(403);
    expect((await viewer.req("POST", `/v1/clips/${clipId}/restore`, { operation_id: opId(), base_revision: 1, revision: 1 })).statusCode).toBe(403);
    const leak = await other.req("POST", `/v1/clips/${clipId}/operations`, body());
    expect(leak.statusCode).toBe(404);
    expect(leak.body).not.toContain("revision");
    await owner.req("DELETE", `/v1/projects/${projectId}`);
    expect((await owner.req("POST", `/v1/clips/${clipId}/operations`, body())).statusCode).toBe(404);
  });
});

describe("AUTH-01 / AUTH-02 sweep over every route", () => {
  it("another tenant gets a non-disclosing 404 and a viewer cannot write, on every route that takes an id", async () => {
    const owner = await signup("sweep-owner");
    const viewer = await signup("sweep-viewer");
    const other = await signup("sweep-other");
    // A full set of tenant-A resources.
    const assetId = await readyAsset(owner);
    const upload = (await owner.req("POST", "/v1/uploads", { filename: "b.mp4", mime_type: "video/mp4", size_bytes: 2000 }, { "idempotency-key": key() })).json();
    const p = (await owner.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).json();
    await sql`UPDATE projects SET state = 'READY' WHERE id = ${p.id}`;
    const [clip] = await sql`INSERT INTO clips (organization_id, project_id, title, rank, score, score_method, explanation, source_start_us, source_end_us)
                             VALUES (${owner.orgId}, ${p.id}, 'Secret title', 0, 50, 'baseline-v1', 'Secret explanation', 0, 1000000) RETURNING id`;
    const { fixturesDir } = await import("@ulixes/contracts");
    const { readFileSync } = await import("node:fs");
    const comp = { ...JSON.parse(readFileSync(join(fixturesDir, "compositions/two-span.json"), "utf8")), revision: 1 };
    await sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type)
              VALUES (${owner.orgId}, ${clip!.id}, 1, ${sql.json(comp)}, 'h', 'initial')`;
    const exp = (await owner.req("POST", `/v1/clips/${clip!.id}/exports`, {}, { "idempotency-key": key() })).json();
    const [job] = await sql`SELECT id FROM jobs WHERE resource_id = ${exp.id}`;
    const ids: Record<string, string> = {
      "/v1/assets/:id": assetId, "/v1/uploads/:id": upload.id, "/v1/projects/:id": p.id, "/v1/clips/:id": clip!.id,
      "/v1/exports/:id": exp.id, "/v1/jobs/:id": job!.id,
    };
    const secrets = [assetId, upload.id, clip!.id, exp.id, "Secret title", "Secret explanation", "storage/objects", "object_key"];
    const vEmail = (viewer as unknown as { email: string }).email;
    expect((await owner.req("POST", "/v1/orgs/current/members", { email: vEmail, role: "viewer" })).statusCode).toBe(201);
    viewer.orgId = owner.orgId;

    const inventory = (app as unknown as { routeInventory: Array<{ method: string; url: string }> }).routeInventory;
    const withId = inventory.filter((r) => r.url.startsWith("/v1/") && r.url.includes(":id"));
    expect(withId.length).toBeGreaterThan(15);
    const bodies: Record<string, unknown> = {
      "POST /v1/clips/:id/operations": { operation_id: "op-sweep-0001", base_revision: 1, type: "audio.set_gain", payload: { gain_db: 1 } },
      "POST /v1/clips/:id/restore": { operation_id: "op-sweep-0002", base_revision: 1, revision: 1 },
      "POST /v1/clips/:id/exports": {},
      "POST /v1/uploads/:id/parts": { part_numbers: [1] },
    };
    const checked: string[] = [];
    for (const r of withId) {
      const prefix = Object.keys(ids).find((k) => r.url.startsWith(k));
      expect(prefix, `no tenant fixture for ${r.method} ${r.url}: add one to this sweep`).toBeTruthy();
      const path = r.url.replace(":id", ids[prefix!]!);
      const body = bodies[`${r.method} ${r.url}`] ?? (r.method === "GET" || r.method === "DELETE" ? undefined : {});
      const res = await other.req(r.method, path, body, { "idempotency-key": key() });
      expect(res.statusCode, `${r.method} ${r.url} as another tenant`).toBe(404);
      for (const s of secrets) expect(res.body, `${r.method} ${r.url} leaked ${s}`).not.toContain(s);
      if (r.method !== "GET") {
        const v = await viewer.req(r.method, path, body, { "idempotency-key": key() });
        expect(v.statusCode, `${r.method} ${r.url} as viewer`).toBe(403);
      }
      checked.push(`${r.method} ${r.url}`);
    }
    // The owner's resources are untouched by all of the above.
    expect((await owner.req("GET", `/v1/clips/${clip!.id}`)).json().current_revision).toBe(1);
    expect((await owner.req("GET", `/v1/projects/${p.id}`)).statusCode).toBe(200);
    expect(checked).toEqual(expect.arrayContaining(["DELETE /v1/assets/:id", "POST /v1/clips/:id/operations", "GET /v1/exports/:id"]));
  });
});

describe("source deletion and retention", () => {
  it("deleting a source stops pending work, keeps delivered exports, and blocks edits/exports with a clear reason", async () => {
    const a = await signup("src-del");
    const assetId = await readyAsset(a);
    const p = (await a.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).json();
    const asset = (await a.req("GET", `/v1/assets/${assetId}`)).json();
    const days = (new Date(asset.retention_until).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30); // SOURCE_RETENTION_DAYS default, visible to the client
    await sql`UPDATE projects SET state = 'PREVIEWING' WHERE id = ${p.id}`;
    const [clip] = await sql`INSERT INTO clips (organization_id, project_id, title, rank, score, score_method, explanation, source_start_us, source_end_us)
                             VALUES (${a.orgId}, ${p.id}, 'C', 0, 50, 'baseline-v1', 'e', 10000000, 40000000) RETURNING id`;
    const { fixturesDir } = await import("@ulixes/contracts");
    const { readFileSync } = await import("node:fs");
    const comp = { ...JSON.parse(readFileSync(join(fixturesDir, "compositions/two-span.json"), "utf8")), revision: 1 };
    await sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type)
              VALUES (${a.orgId}, ${clip!.id}, 1, ${sql.json(comp)}, 'h', 'initial')`;
    const queued = (await a.req("POST", `/v1/clips/${clip!.id}/exports`, {}, { "idempotency-key": key() })).json();
    const done = (await a.req("POST", `/v1/clips/${clip!.id}/exports`, { captions: "none" }, { "idempotency-key": key() })).json();
    await sql`UPDATE exports SET state = 'READY', object_key = ${`orgs/${a.orgId}/exports/${done.id}/c.mp4`}, sha256 = 'abc' WHERE id = ${done.id}`;
    await sql`UPDATE jobs SET state = 'SUCCEEDED' WHERE resource_id = ${done.id}`;

    expect((await a.req("DELETE", `/v1/assets/${assetId}`)).statusCode).toBe(204);
    expect((await a.req("GET", `/v1/assets/${assetId}`)).statusCode).toBe(404);
    expect((await a.req("DELETE", `/v1/assets/${assetId}`)).statusCode).toBe(404);
    const detail = (await a.req("GET", `/v1/projects/${p.id}`)).json();
    expect(detail).toMatchObject({ asset: null, source_deleted: { reason: "user" }, project: { state: "READY" } });
    expect((await a.req("GET", `/v1/exports/${queued.id}`)).json()).toMatchObject({ state: "FAILED", failure: { code: "source.deleted" } });
    const [qj] = await sql`SELECT state FROM jobs WHERE resource_id = ${queued.id}`;
    expect(qj!.state).toBe("CANCELED");
    expect((await a.req("GET", `/v1/exports/${done.id}`)).json()).toMatchObject({ state: "READY" });
    const c = (await a.req("GET", `/v1/clips/${clip!.id}`)).json();
    expect(c).toMatchObject({ source: null, source_deleted: { reason: "user" }, current_revision: 1 });
    const edit = await a.req("POST", `/v1/clips/${clip!.id}/operations`, { operation_id: "op-after-delete", base_revision: 1, type: "audio.set_gain", payload: { gain_db: 1 } });
    expect(edit.statusCode).toBe(409);
    expect(edit.json().code).toBe("source.deleted");
    const ex = await a.req("POST", `/v1/clips/${clip!.id}/exports`, {}, { "idempotency-key": key() });
    expect(ex.json().code).toBe("source.deleted");
    const [audit] = await sql`SELECT action FROM audit_events WHERE resource_id = ${assetId}`;
    expect(audit!.action).toBe("asset.delete");
  });

  it("readiness reports dependencies and queue metrics without tenant data", async () => {
    const r = await app.inject({ method: "GET", url: "/ready" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: "ready", checks: { database: "ok", storage: "ok" }, queue: { waiting: expect.any(Number), running: expect.any(Number) } });
    expect(r.body).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
});

describe("AUTH-01 / AUTH-02 tenant isolation and roles", () => {
  it("another tenant gets non-disclosing 404s and no media URLs", async () => {
    const a = await signup("alice");
    const b = await signup("bob");
    const assetId = await readyAsset(a);
    const p = (await a.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).json();
    const up = (await a.req("POST", "/v1/uploads", { filename: "x.mp4", mime_type: "video/mp4", size_bytes: 10 }, { "idempotency-key": key() })).json();

    for (const path of [`/v1/projects/${p.id}`, `/v1/assets/${assetId}`, `/v1/uploads/${up.id}`, `/v1/jobs/${p.job_id}`, `/v1/projects/${p.id}/events`]) {
      const r = await b.req("GET", path);
      expect(r.statusCode, path).toBe(404);
      expect(r.body).not.toContain("storage/objects");
    }
    expect((await b.req("DELETE", `/v1/projects/${p.id}`)).statusCode).toBe(404);
    expect((await b.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).statusCode).toBe(404);
    expect((await b.req("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: [1] })).statusCode).toBe(404);
    // Bob naming Alice's workspace in the header is not membership.
    const spoof = await b.req("GET", "/v1/projects", undefined, { "x-ulixes-org": a.orgId });
    expect(spoof.statusCode).toBe(404);
    expect((await b.req("GET", "/v1/projects")).json().items).toHaveLength(0);
  });

  it("viewer can read but cannot upload, process or delete", async () => {
    const owner = await signup("owner");
    const viewer = await signup("viewer");
    const vEmail = (viewer as unknown as { email: string }).email;
    expect((await owner.req("POST", "/v1/orgs/current/members", { email: vEmail, role: "viewer" })).statusCode).toBe(201);
    const assetId = await readyAsset(owner);
    const p = (await owner.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).json();
    viewer.orgId = owner.orgId;
    expect((await viewer.req("GET", `/v1/projects/${p.id}`)).statusCode).toBe(200);
    expect((await viewer.req("POST", "/v1/projects", { asset_id: assetId, recipe }, { "idempotency-key": key() })).statusCode).toBe(403);
    expect((await viewer.req("POST", "/v1/uploads", { filename: "x.mp4", mime_type: "video/mp4", size_bytes: 10 }, { "idempotency-key": key() })).statusCode).toBe(403);
    expect((await viewer.req("DELETE", `/v1/projects/${p.id}`)).statusCode).toBe(403);
    expect((await viewer.req("POST", "/v1/orgs/current/members", { email: vEmail, role: "admin" })).statusCode).toBe(403);
  });
});

describe("signed media URLs", () => {
  it("serve ranges and stop working once the asset is deleted", async () => {
    const c = await signup();
    const data = bytes(2000);
    const up = await uploadAll(c, data);
    await c.req("POST", `/v1/uploads/${up.id}/complete`);
    await sql`UPDATE assets SET state='READY', duration_us=1000000, artifacts=${sql.json({ proxy: `orgs/${c.orgId}/assets/${up.asset_id}/source` })} WHERE id=${up.asset_id}`;
    const media = (await c.req("GET", `/v1/assets/${up.asset_id}`)).json().media;
    const path = media.proxy.url.replace(cfg.publicApiBase, "");
    const range = await app.inject({ method: "GET", url: path, headers: { range: "bytes=10-19" } });
    expect(range.statusCode).toBe(206);
    expect(range.rawPayload).toEqual(data.subarray(10, 20));
    expect((await app.inject({ method: "GET", url: path.replace("source", "proxy.mp4") })).statusCode).toBe(403); // signature bound to key
    await c.req("DELETE", `/v1/uploads/${up.id}`);
    expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(404);
  });
});
