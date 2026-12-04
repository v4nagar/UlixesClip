/**
 * STORAGE_DRIVER=s3 end to end through the API against moto's S3 server (an emulator of the documented S3 API, started
 * from the worker's virtualenv; it is not RunPod — the live RunPod check is `pnpm storage:check`).
 * Upload parts arrive in parallel through the signed part URLs, completion verifies every part in the bucket and hashes
 * the stored bytes, downloads (full and ranged) stream from the bucket, abandoned uploads are aborted in the bucket.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CreateBucketCommand, ListMultipartUploadsCommand, S3Client } from "@aws-sdk/client-s3";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, migrate } from "@ulixes/db";
import { buildApp } from "../../src/app.js";
import { loadConfig, repoRoot } from "../../src/config.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL is required (integration tests are a failure, not a skip, without it)");
if (!/test/i.test(url)) throw new Error("refusing to reset a non-test database");

const venvPy = ["Scripts/python.exe", "bin/python"].map((p) => resolve(repoRoot, "workers/media/.venv", p)).find(existsSync);
if (!venvPy) throw new Error("worker virtualenv missing: run pnpm setup:py (it installs moto, the S3 emulator)");

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });

const BUCKET = "test-volume";
const storageDir = mkdtempSync(join(tmpdir(), "ulixes-s3-"));
const sql = connect(url, { max: 5 });
let cfg: ReturnType<typeof loadConfig>;
let moto: ChildProcess;
let s3: S3Client;
let app: FastifyInstance;
let cookie = "";
let org = "";

beforeAll(async () => {
  const port = await freePort();
  moto = spawn(venvPy, ["-m", "moto.server", "-H", "127.0.0.1", "-p", String(port)], { stdio: "ignore" });
  const endpoint = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      await fetch(endpoint);
      break;
    } catch {
      if (i > 150) throw new Error("moto S3 server did not start (pip install moto[server] in the worker venv: pnpm setup:py)");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  s3 = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: "fake", secretAccessKey: "fake" } });
  await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
  cfg = loadConfig({
    DATABASE_URL: url,
    STORAGE_LOCAL_DIR: storageDir,
    APP_ORIGIN: "http://localhost:3000",
    NODE_ENV: "test",
    STORAGE_DRIVER: "s3",
    S3_ENDPOINT: endpoint,
    S3_REGION: "us-east-1",
    S3_BUCKET: BUCKET,
    S3_ACCESS_KEY_ID: "fake",
    S3_SECRET_ACCESS_KEY: "fake",
    UPLOAD_PART_BYTES: String(5 * 1024 * 1024),
  });
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(sql, undefined, () => {});
  app = await buildApp(cfg, sql, { logger: false });
  const r = await app.inject({ method: "POST", url: "/v1/auth/signup", headers: { "x-ulixes-csrf": "1" }, payload: { email: `s3-${Date.now()}@example.test`, password: "correct horse battery" } });
  cookie = String(r.headers["set-cookie"]).split(";")[0]!;
  org = (await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } })).json().workspaces[0].id;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await sql.end();
  s3?.destroy();
  moto?.kill();
  rmSync(storageDir, { recursive: true, force: true });
});

const api = (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as never, url: path, headers: { cookie, "x-ulixes-csrf": "1", "x-ulixes-org": org, ...headers }, ...(payload === undefined ? {} : { payload: payload as never }) });
const local = (signed: string) => signed.replace("http://localhost:3000/api", "");

async function startUpload(data: Buffer) {
  const r = await api("POST", "/v1/uploads", { filename: "talk.mp4", mime_type: "video/mp4", size_bytes: data.length }, { "idempotency-key": `s3-${crypto.randomUUID()}` });
  expect(r.statusCode, r.body).toBe(201);
  const up = r.json() as { id: string; asset_id: string; part_size: number; part_count: number };
  const parts = (await api("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: Array.from({ length: up.part_count }, (_, i) => i + 1) })).json().parts as Array<{ n: number; url: string }>;
  const put = (n: number, body = data.subarray((n - 1) * up.part_size, Math.min(n * up.part_size, data.length))) =>
    app.inject({ method: "PUT", url: local(parts[n - 1]!.url), headers: { "content-type": "application/octet-stream" }, payload: body });
  return { up, put };
}

describe("S3 storage through the API", () => {
  it("parallel parts -> complete -> stored bytes verified -> full and ranged download", async () => {
    const data = randomBytes(12 * 1024 * 1024 + 4321); // 3 parts of 5 MB
    const { up, put } = await startUpload(data);
    expect(up.part_count).toBe(3);
    // Parts race to create the bucket's multipart upload: exactly one survives and every part lands in it.
    const results = await Promise.all([put(3), put(1), put(2)]);
    for (const r of results) expect(r.statusCode, r.body).toBe(200);
    const [row] = await sql`SELECT storage_upload_id FROM upload_sessions WHERE id = ${up.id}`;
    expect(row!.storage_upload_id).not.toBe("pending");
    expect((await s3.send(new ListMultipartUploadsCommand({ Bucket: BUCKET }))).Uploads?.map((u) => u.UploadId)).toEqual([row!.storage_upload_id]);

    // A short part is refused (and does not replace the good one).
    const short = await put(3, data.subarray(0, 10));
    expect(short.statusCode).toBe(422);

    const done = await api("POST", `/v1/uploads/${up.id}/complete`);
    expect(done.statusCode, done.body).toBe(200);
    const [asset] = await sql`SELECT sha256, state, object_key FROM assets WHERE id = ${up.asset_id}`;
    expect(asset).toMatchObject({ state: "VALIDATING", sha256: createHash("sha256").update(data).digest("hex") });
    expect((await s3.send(new ListMultipartUploadsCommand({ Bucket: BUCKET }))).Uploads ?? []).toEqual([]);

    const { createStorage } = await import("../../src/storage.js");
    const signed = createStorage(cfg).downloadUrl(asset!.object_key, 60);
    const full = await app.inject({ method: "GET", url: local(signed.url) });
    expect(full.statusCode).toBe(200);
    expect(Number(full.headers["content-length"])).toBe(data.length);
    expect(full.rawPayload.equals(data)).toBe(true);
    const ranged = await app.inject({ method: "GET", url: local(signed.url), headers: { range: "bytes=5242870-5242889" } });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.rawPayload.equals(data.subarray(5242870, 5242890))).toBe(true);
  }, 60_000);

  it("an abandoned upload is aborted in the bucket", async () => {
    const data = randomBytes(6 * 1024 * 1024);
    const { up, put } = await startUpload(data);
    expect((await put(1)).statusCode).toBe(200);
    expect((await s3.send(new ListMultipartUploadsCommand({ Bucket: BUCKET }))).Uploads?.length).toBe(1);
    expect((await api("DELETE", `/v1/uploads/${up.id}`)).statusCode).toBe(204);
    expect((await s3.send(new ListMultipartUploadsCommand({ Bucket: BUCKET }))).Uploads ?? []).toEqual([]);
  }, 60_000);

  it("an upload the bucket lost is reset so the client sends the parts again, then completes", async () => {
    const data = randomBytes(6 * 1024 * 1024);
    const { up, put } = await startUpload(data);
    expect((await put(1)).statusCode).toBe(200);
    expect((await put(2)).statusCode).toBe(200);
    const { AbortMultipartUploadCommand } = await import("@aws-sdk/client-s3");
    const [s] = await sql`SELECT u.storage_upload_id, a.object_key FROM upload_sessions u JOIN assets a ON a.id = u.asset_id WHERE u.id = ${up.id}`;
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: s!.object_key, UploadId: s!.storage_upload_id }));

    const r = await api("POST", `/v1/uploads/${up.id}/complete`);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ code: "upload.incomplete", details: { missing_parts: [1, 2] } });
    const view = (await api("GET", `/v1/uploads/${up.id}`)).json();
    expect(view).toMatchObject({ status: "OPEN", completed_parts: [] });

    expect((await put(1)).statusCode).toBe(200);
    expect((await put(2)).statusCode).toBe(200);
    const again = await api("POST", `/v1/uploads/${up.id}/complete`);
    expect(again.statusCode, again.body).toBe(200);
    const [a] = await sql`SELECT sha256 FROM assets WHERE id = ${up.asset_id}`;
    expect(a!.sha256).toBe(createHash("sha256").update(data).digest("hex"));
  }, 60_000);
});
