// M1 end-to-end smoke test against the RUNNING stack (web :3000 -> /api proxy -> API, worker, Postgres).
// Usage: node scripts/e2e-m1.mjs <video-file> [base=http://localhost:3000]
// Creates two throwaway accounts; prints evidence lines; exits non-zero on any failed check.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const file = process.argv[2];
const base = (process.argv[3] ?? "http://localhost:3000") + "/api";
if (!file) throw new Error("usage: e2e-m1.mjs <video-file> [base]");
const data = readFileSync(file);
let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
  if (!ok) failures++;
};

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
  const email = `e2e-${randomUUID().slice(0, 8)}@example.test`;
  const s = await call("POST", "/v1/auth/signup", { email, password: randomUUID() });
  if (s.status !== 201) throw new Error(`signup failed ${s.status}`);
  org = (await call("GET", "/v1/me")).json.workspaces[0].id;
  return { call, org };
}

const put = (url, buf) => fetch(url, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: buf });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const a = await client();
const t0 = Date.now();
const up = (await a.call("POST", "/v1/uploads", { filename: basename(file), mime_type: "video/mp4", size_bytes: data.length }, { "idempotency-key": randomUUID() })).json;
console.log(`upload ${up.id}: ${data.length} bytes in ${up.part_count} part(s) of ${up.part_size}`);
const slice = (n) => data.subarray((n - 1) * up.part_size, Math.min(n * up.part_size, data.length));

// Upload only the first part, then "lose the connection".
const [p1] = (await a.call("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: [1] })).json.parts;
check((await put(p1.url, slice(1))).status === 200, "part 1 uploaded through the web proxy");
const resumed = (await a.call("GET", `/v1/uploads/${up.id}`)).json;
check(JSON.stringify(resumed.completed_parts) === "[1]", `resume state reports completed parts ${JSON.stringify(resumed.completed_parts)}`);
const rest = Array.from({ length: up.part_count - 1 }, (_, i) => i + 2);
if (rest.length) {
  for (const p of (await a.call("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: rest })).json.parts) {
    check((await put(p.url, slice(p.n))).status === 200, `part ${p.n} uploaded after resume`);
  }
}
const done = await a.call("POST", `/v1/uploads/${up.id}/complete`);
check(done.status === 200 && done.json.status === "COMPLETED", "upload completed");
const again = await a.call("POST", `/v1/uploads/${up.id}/complete`);
check(again.json.job_id === done.json.job_id, "repeated complete returns the same probe job (no duplicate processing)");

let asset;
for (let i = 0; i < 600; i++) {
  asset = (await a.call("GET", `/v1/assets/${up.asset_id}`)).json;
  if (asset.state !== "VALIDATING") break;
  await sleep(1000);
}
check(asset.state === "READY", `asset validated: ${asset.state} ${asset.failure ? JSON.stringify(asset.failure) : ""}`);
check(asset.sha256 === createHash("sha256").update(data).digest("hex"), "server SHA-256 matches the local file");
console.log(`probe: ${asset.width}x${asset.height} ${asset.fps_num}/${asset.fps_den} fps, ${asset.duration_us} us, audio=${asset.has_audio}; ${((Date.now() - t0) / 1000).toFixed(1)}s total`);

const proxy = await fetch(asset.media.proxy.url, { headers: { range: "bytes=0-1023" } });
check(proxy.status === 206 && proxy.headers.get("content-type") === "video/mp4", "proxy MP4 served with HTTP range support");
check((await fetch(asset.media.thumbnail.url)).status === 200, "thumbnail served");

const proj = await a.call("POST", "/v1/projects", { asset_id: asset.id, recipe: { language: "en", clip_min_s: 30, clip_max_s: 60, aspect: "9:16" } }, { "idempotency-key": randomUUID() });
check(proj.status === 201, `project created ${proj.json.id}`);
const detail = (await a.call("GET", `/v1/projects/${proj.json.id}`)).json;
check(detail.project.state === "QUEUED" && detail.jobs.some((j) => j.type === "project.analyze"), "project queued with an analyze job (worker for it arrives in M2)");

const b = await client();
const leak = await b.call("GET", `/v1/projects/${proj.json.id}`);
const leakAsset = await b.call("GET", `/v1/assets/${asset.id}`);
check(leak.status === 404 && leakAsset.status === 404 && !JSON.stringify([leak.json, leakAsset.json]).includes("storage"), "AUTH-01: other tenant gets 404 and no media URLs");

console.log(`\nproject: ${base.replace("/api", "")}/app/projects/${proj.json.id}`);
console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
