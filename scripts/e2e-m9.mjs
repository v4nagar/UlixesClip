// M9 Developer API end-to-end against the RUNNING stack (web :3000 -> /api proxy -> API, worker, Postgres).
// A session is used only to sign up and create the key; everything after that uses the key alone:
// upload -> validation -> project -> clips -> export -> signed download, then quota headers, refused routes, revocation.
// Usage: node --env-file=.env scripts/e2e-m9.mjs <speech-video> [base=http://localhost:3000]
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const file = process.argv[2];
const origin = process.argv[3] ?? "http://localhost:3000";
const base = origin + "/api";
if (!file) throw new Error("usage: e2e-m9.mjs <speech-video> [base]");
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abs = (u) => (u.startsWith("http") ? u : origin + u);

// ---------------------------------------------------------------- session: sign up, create a write key
let cookie = "";
let org = "";
const session = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { cookie, "x-ulixes-csrf": "1", ...(org ? { "x-ulixes-org": org } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  return { status: r.status, json: await r.json().catch(() => null) };
};
await session("POST", "/v1/auth/signup", { email: `e2e-m9-${randomUUID().slice(0, 8)}@example.test`, password: randomUUID() });
org = (await session("GET", "/v1/me")).json.workspaces[0].id;
const created = await session("POST", "/v1/api-keys", { name: "e2e-m9", scope: "write", rate_limit_per_minute: 600 });
check(created.status === 201 && /^ulx_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/.test(created.json.key), "write key created and shown once");
const KEY = created.json.key;
const keyId = created.json.id;

// ---------------------------------------------------------------- key only from here on (no cookie, no CSRF, no org header)
let lastHeaders;
const call = async (method, path, body, headers = {}) => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  lastHeaders = r.headers;
  return { status: r.status, json: await r.json().catch(() => null) };
};

const data = readFileSync(file);
const up = (await call("POST", "/v1/uploads", { filename: basename(file), mime_type: "video/mp4", size_bytes: data.length }, { "idempotency-key": randomUUID() })).json;
const parts = (await call("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: Array.from({ length: up.part_count }, (_, i) => i + 1) })).json.parts;
for (const p of parts) await fetch(p.url, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: data.subarray((p.n - 1) * up.part_size, Math.min(p.n * up.part_size, data.length)) });
const done = await call("POST", `/v1/uploads/${up.id}/complete`);
check(done.status < 300, `upload of ${(data.length / 1e6).toFixed(1)} MB completed with the key (${parts.length} parts)`);
let asset;
for (let i = 0; i < 600; i++) {
  asset = (await call("GET", `/v1/assets/${up.asset_id}`)).json;
  if (asset.state !== "VALIDATING") break;
  await sleep(1000);
}
check(asset.state === "READY", `asset validated: ${(asset.duration_us / 1e6).toFixed(1)} s`);

const projKey = randomUUID();
const projBody = { asset_id: asset.id, title: "Created with an API key", recipe: { language: "en", clip_min_s: 15, clip_max_s: 60, aspect: "9:16", max_clips: 2 } };
const proj = await call("POST", "/v1/projects", projBody, { "idempotency-key": projKey });
const replay = await call("POST", "/v1/projects", projBody, { "idempotency-key": projKey });
check(proj.status === 201 && replay.json.id === proj.json.id, "project created; retry with the same Idempotency-Key returned the same project");
let d;
for (let i = 0; i < 2400; i++) {
  d = (await call("GET", `/v1/projects/${proj.json.id}`)).json;
  if (["READY", "FAILED", "CANCELED"].includes(d.project.state)) break;
  await sleep(1000);
}
check(d.project.state === "READY", `project READY`);
const clips = (await call("GET", `/v1/projects/${proj.json.id}/clips`)).json.items;
check(clips.length > 0, `${clips.length} clip(s) suggested`);
const clip = (await call("GET", `/v1/clips/${clips[0].id}`)).json;
const ex = (await call("POST", `/v1/clips/${clip.id}/exports`, { revision: clip.current_revision, captions: "burn" }, { "idempotency-key": randomUUID() })).json;
let e = ex;
while (["QUEUED", "RENDERING", "VALIDATING"].includes(e.state)) {
  await sleep(1000);
  e = (await call("GET", `/v1/exports/${e.id}`)).json;
}
check(e.state === "READY", `export READY for r${e.revision}`);
const out = join(mkdtempSync(join(tmpdir(), "ulixes-e2e-m9-")), "export.mp4");
writeFileSync(out, Buffer.from(await (await fetch(abs(e.downloads.mp4.url))).arrayBuffer()));
const dur = Number(execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out]).toString());
check(Math.abs(dur * 1e6 - clip.composition.expected_output_duration_us) < 50_000, `downloaded export decodes: ${dur.toFixed(3)} s = composition`);

// ---------------------------------------------------------------- quota headers, refused routes, revocation
await call("GET", "/v1/projects");
check(lastHeaders.get("x-ratelimit-limit") === "600" && Number(lastHeaders.get("x-ratelimit-remaining")) < 600, `quota headers present (limit ${lastHeaders.get("x-ratelimit-limit")}, remaining ${lastHeaders.get("x-ratelimit-remaining")})`);
for (const p of ["/v1/me", "/v1/api-keys", "/v1/orgs/current/members", "/v1/billing"]) {
  const r = await call("GET", p);
  check(r.status === 403 && r.json.code === "api_key.route_not_allowed", `GET ${p} refused for keys (${r.status} ${r.json?.code})`);
}
const log = (await session("GET", `/v1/api-keys/${keyId}/requests?limit=200`)).json.items;
check(log.length > 10 && log.some((l) => l.route === "/v1/projects/:id") && !JSON.stringify(log).includes(KEY.slice(18)), `request log: ${log.length} entries, route patterns only, no secret`);
await session("POST", `/v1/api-keys/${keyId}/revoke`);
const after = await call("GET", "/v1/projects");
check(after.status === 401 && after.json.code === "api_key.invalid", "revoked key refused on the next request");

console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
