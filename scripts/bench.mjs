// System benchmark against the RUNNING stack (web :3000 -> /api proxy -> API, worker, Postgres). Spec §16 M8.
// Measures, for one source video: upload, validation, analysis to READY (with per-job elapsed time from the jobs table),
// one burned-caption export, and API read latency under concurrency. Writes a JSON report.
// Usage: node --env-file=.env scripts/bench.mjs <video> [--projects N [--distinct]] [--out file.json] [--base http://localhost:3000]
// Every account it creates is a fresh throwaway org; nothing is published and no provider is called.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { basename, dirname, join } from "node:path";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const file = args[0];
if (!file || file.startsWith("--")) throw new Error("usage: bench.mjs <video> [--projects N] [--out file.json] [--base url]");
const origin = opt("--base", "http://localhost:3000");
const base = origin + "/api";
const nProjects = Number(opt("--projects", "1"));
const distinct = args.includes("--distinct");
const outFile = opt("--out");
const postgres = createRequire(new URL("../packages/db/package.json", import.meta.url))("postgres");
const sql = postgres(process.env.DATABASE_URL, { max: 2, onnotice: () => {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const s = (ms) => Math.round(ms / 100) / 10;

async function client() {
  let cookie = "";
  let org = "";
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, {
      method,
      headers: { cookie, "x-ulixes-csrf": "1", ...(org ? { "x-ulixes-org": org } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : null };
  };
  const su = await call("POST", "/v1/auth/signup", { email: `bench-${randomUUID().slice(0, 8)}@example.test`, password: randomUUID() });
  if (su.status !== 201) throw new Error(`signup failed ${su.status}`);
  org = (await call("GET", "/v1/me")).json.workspaces[0].id;
  return { call, org };
}

async function until(fn, done, timeoutS) {
  for (let i = 0; i < timeoutS; i++) {
    const v = await fn();
    if (done(v)) return v;
    await sleep(1000);
  }
  throw new Error("timed out");
}

const data = readFileSync(file);
const c = await client();

async function uploadAsset(buf, name) {
  const up = (await c.call("POST", "/v1/uploads", { filename: name, mime_type: "video/mp4", size_bytes: buf.length }, { "idempotency-key": randomUUID() })).json;
  const parts = (await c.call("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: Array.from({ length: up.part_count }, (_, i) => i + 1) })).json.parts;
  for (const p of parts) await fetch(p.url, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: buf.subarray((p.n - 1) * up.part_size, Math.min(p.n * up.part_size, buf.length)) });
  await c.call("POST", `/v1/uploads/${up.id}/complete`);
  return up.asset_id;
}

// ------------------------------------------------------------------ upload + validation
let t = Date.now();
const assetId = await uploadAsset(data, basename(file));
const uploadMs = Date.now() - t;
t = Date.now();
const asset = await until(async () => (await c.call("GET", `/v1/assets/${assetId}`)).json, (a) => a.state !== "VALIDATING", 600);
const validateMs = Date.now() - t;
if (asset.state !== "READY") throw new Error(`asset ${asset.state}`);
const durationS = asset.duration_us / 1e6;
console.log(`upload ${s(uploadMs)} s (${(data.length / 1e6).toFixed(1)} MB), validation ${s(validateMs)} s, source ${durationS.toFixed(1)} s`);

// --distinct: each extra project gets its own source (the file cut at a different offset), so no transcript is reused
// and every project does full speech recognition. Without it, projects share one source and later ones reuse the
// first transcript (that measures the cache, not capacity).
const assets = [asset];
if (distinct) {
  const tmp = mkdtempSync(join(os.tmpdir(), "ulixes-bench-"));
  for (let i = 1; i < nProjects; i++) {
    const out = join(tmp, `variant-${i}.mp4`);
    execFileSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-y", "-ss", String(i * 3), "-i", file, "-c", "copy", out]);
    const id = await uploadAsset(readFileSync(out), `variant-${i}.mp4`);
    assets.push(await until(async () => (await c.call("GET", `/v1/assets/${id}`)).json, (a) => a.state !== "VALIDATING", 600));
  }
  rmSync(tmp, { recursive: true, force: true });
}

// ------------------------------------------------------------------ analysis (N projects submitted at once share the worker)
t = Date.now();
const projects = await Promise.all(
  Array.from({ length: nProjects }, (_, i) =>
    c.call("POST", "/v1/projects", { asset_id: assets[distinct ? i : 0].id, title: `bench ${i + 1}`, recipe: { language: "en", clip_min_s: 15, clip_max_s: 60, aspect: "9:16", max_clips: 3 } }, { "idempotency-key": randomUUID() }),
  ),
);
const finished = await Promise.all(
  projects.map(async (p, i) => {
    const d = await until(async () => (await c.call("GET", `/v1/projects/${p.json.id}`)).json, (d) => ["READY", "FAILED", "CANCELED"].includes(d.project.state), 3600);
    const src = assets[distinct ? i : 0].duration_us / 1e6;
    return { id: p.json.id, state: d.project.state, ms: Date.now() - t, source_s: src };
  }),
);
const runs = await sql`SELECT project_id, (artifacts->>'reused')::boolean AS reused FROM analysis_runs WHERE organization_id = ${c.org}`;
for (const f of finished) {
  f.transcript_reused = runs.find((r) => r.project_id === f.id)?.reused ?? null;
  console.log(`project ${f.state} after ${s(f.ms)} s (source ${f.source_s.toFixed(1)} s${f.transcript_reused ? ", transcript reused" : ""})`);
}
const ready = finished.filter((f) => f.state === "READY");
if (!ready.length) throw new Error("no project reached READY");
const totalSource = finished.reduce((a, f) => a + f.source_s, 0);
const wallS = Math.max(...finished.map((f) => f.ms)) / 1000;
console.log(`throughput: ${totalSource.toFixed(0)} s of source analysed in ${wallS.toFixed(0)} s wall = ${(totalSource / wallS).toFixed(2)} minutes of source per minute of wall time`);

const jobs = await sql`
  SELECT type, count(*)::int AS n, round(avg(extract(epoch FROM finished_at - greatest(created_at, run_after)))::numeric, 1)::float AS avg_s,
         round(max(extract(epoch FROM finished_at - greatest(created_at, run_after)))::numeric, 1)::float AS max_s,
         sum(attempt)::int AS attempts
  FROM jobs WHERE organization_id = ${c.org} AND state = 'SUCCEEDED' GROUP BY type ORDER BY min(created_at)`;
console.table(jobs);

// ------------------------------------------------------------------ export
const clips = (await c.call("GET", `/v1/projects/${ready[0].id}/clips`)).json.items;
const clip = (await c.call("GET", `/v1/clips/${clips[0].id}`)).json;
t = Date.now();
const ex = (await c.call("POST", `/v1/clips/${clip.id}/exports`, { revision: clip.current_revision, captions: "burn" }, { "idempotency-key": randomUUID() })).json;
const e = await until(async () => (await c.call("GET", `/v1/exports/${ex.id}`)).json, (e) => !["QUEUED", "RENDERING", "VALIDATING"].includes(e.state), 1800);
const exportMs = Date.now() - t;
const clipS = clip.composition.expected_output_duration_us / 1e6;
console.log(`export ${e.state} in ${s(exportMs)} s for a ${clipS.toFixed(1)} s clip (${(exportMs / 1000 / clipS).toFixed(2)}x clip duration)`);

// ------------------------------------------------------------------ API read latency under concurrency (through the web proxy)
async function latency(path, total, concurrency) {
  const times = [];
  let errors = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < total) {
        next++;
        const t0 = performance.now();
        const r = await c.call("GET", path);
        times.push(performance.now() - t0);
        if (r.status !== 200) errors++;
      }
    }),
  );
  times.sort((a, b) => a - b);
  const q = (p) => Math.round(times[Math.min(times.length - 1, Math.floor(p * times.length))]);
  return { path: path.replace(/[0-9a-f-]{36}/g, ":id"), requests: total, concurrency, errors, p50_ms: q(0.5), p95_ms: q(0.95), max_ms: Math.round(times.at(-1)) };
}
const lat = [];
for (const conc of [1, 8, 32]) {
  lat.push(await latency("/v1/me", 200, conc));
  lat.push(await latency(`/v1/projects/${ready[0].id}`, 200, conc));
  lat.push(await latency(`/v1/clips/${clip.id}`, 200, conc));
}
console.table(lat);

const report = {
  measured_at: new Date().toISOString(),
  source: { file: basename(file), bytes: data.length, duration_s: durationS, width: asset.width, height: asset.height },
  hardware: { cpu: os.cpus()[0]?.model, logical_cpus: os.cpus().length, memory_gb: Math.round(os.totalmem() / 1024 ** 3), os: `${os.type()} ${os.release()}`, gpu: null },
  stack: "single machine: web, API, one media worker, embedded PostgreSQL 17, local storage",
  upload_s: s(uploadMs),
  validation_s: s(validateMs),
  projects_submitted_together: nProjects,
  distinct_sources: distinct || nProjects === 1,
  analysis: finished.map((f) => ({ state: f.state, seconds_since_submit: s(f.ms), source_seconds: Number(f.source_s.toFixed(1)), transcript_reused: f.transcript_reused })),
  analysis_throughput_source_minutes_per_minute: Number((totalSource / wallS).toFixed(2)),
  jobs_enqueue_to_finish: jobs,
  export: { state: e.state, seconds: s(exportMs), clip_seconds: Number(clipS.toFixed(2)), x_clip_duration: Number((exportMs / 1000 / clipS).toFixed(2)) },
  api_latency: lat,
};
if (outFile) {
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n");
}
await sql.end();
