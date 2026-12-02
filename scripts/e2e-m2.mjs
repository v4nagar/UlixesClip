// M2 end-to-end test against the RUNNING stack (web :3000 -> /api proxy -> API, worker, Postgres).
// Upload -> probe -> project -> real ASR -> clip suggestions, timed, plus tenant isolation.
// Usage: node scripts/e2e-m2.mjs <speech-video> [base=http://localhost:3000]
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const file = process.argv[2];
const base = (process.argv[3] ?? "http://localhost:3000") + "/api";
if (!file) throw new Error("usage: e2e-m2.mjs <speech-video> [base]");
const data = readFileSync(file);
let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1) + "s";

// Optional: E2E_ACCOUNT_FILE=<path> saves the first test account's credentials (for viewing the result in a browser).
async function client(save = false) {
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
  const password = randomUUID();
  const s = await call("POST", "/v1/auth/signup", { email, password });
  if (save && process.env.E2E_ACCOUNT_FILE) writeFileSync(process.env.E2E_ACCOUNT_FILE, `${email}
${password}
`);
  if (s.status !== 201) throw new Error(`signup failed ${s.status}`);
  org = (await call("GET", "/v1/me")).json.workspaces[0].id;
  return { call };
}

const a = await client(true);
const t0 = Date.now();
const up = (await a.call("POST", "/v1/uploads", { filename: basename(file), mime_type: "video/mp4", size_bytes: data.length }, { "idempotency-key": randomUUID() })).json;
const parts = (await a.call("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: Array.from({ length: up.part_count }, (_, i) => i + 1) })).json.parts;
for (const p of parts) {
  const slice = data.subarray((p.n - 1) * up.part_size, Math.min(p.n * up.part_size, data.length));
  await fetch(p.url, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: slice });
}
check((await a.call("POST", `/v1/uploads/${up.id}/complete`)).json?.status === "COMPLETED", `upload completed (${secs(t0)})`);

let asset;
for (let i = 0; i < 600; i++) {
  asset = (await a.call("GET", `/v1/assets/${up.asset_id}`)).json;
  if (asset.state !== "VALIDATING") break;
  await sleep(1000);
}
check(asset.state === "READY", `asset ready: ${(asset.duration_us / 1e6).toFixed(1)} s source (${secs(t0)})`);

const t1 = Date.now();
const recipe = { language: "en", clip_min_s: 15, clip_max_s: 60, aspect: "9:16", max_clips: 5 };
const proj = (await a.call("POST", "/v1/projects", { asset_id: asset.id, title: "E2E M2", recipe }, { "idempotency-key": randomUUID() })).json;
const seen = new Set();
let d;
for (let i = 0; i < 1800; i++) {
  d = (await a.call("GET", `/v1/projects/${proj.id}`)).json;
  if (!seen.has(d.project.state)) {
    seen.add(d.project.state);
    console.log(`  ${d.project.state} at ${secs(t1)}`);
  }
  if (["READY", "FAILED", "CANCELED"].includes(d.project.state)) break;
  await sleep(1000);
}
const analyzeSecs = (Date.now() - t1) / 1000;
check(d.project.state === "READY", `project READY in ${analyzeSecs.toFixed(1)} s (RTF ${(analyzeSecs / (asset.duration_us / 1e6)).toFixed(2)} incl. queueing) ${d.project.failure ? JSON.stringify(d.project.failure) : ""}`);
const topics = (await a.call("GET", `/v1/projects/${proj.id}/events`)).json.events.map((e) => e.topic);
check(["project.analyzing", "project.curating", "project.ready"].every((t) => topics.includes(t)), `event feed: ${topics.filter((t) => t.startsWith("project.")).join(" -> ")}`);

const clips = (await a.call("GET", `/v1/projects/${proj.id}/clips`)).json.items;
const tr = (await a.call("GET", `/v1/projects/${proj.id}/transcript`)).json;
check(tr.words?.length > 50, `transcript: ${tr.words?.length} words, ${tr.language}, ${tr.provider}/${tr.model}`);
check(clips.length >= 2, `${clips.length} clip suggestions`);
const ids = new Map(tr.words.map((w) => [w.id, w]));
for (const [i, x] of clips.entries())
  for (const y of clips.slice(i + 1)) {
    const inter = Math.max(0, Math.min(x.source_end_us, y.source_end_us) - Math.max(x.source_start_us, y.source_start_us));
    const shorter = Math.min(x.source_end_us - x.source_start_us, y.source_end_us - y.source_start_us);
    check(inter / shorter < 0.3, `clips #${x.rank + 1} and #${y.rank + 1} share ${(inter / 1e6).toFixed(1)} s`);
  }
for (const c of clips) {
  const one = (await a.call("GET", `/v1/clips/${c.id}`)).json;
  const ev = c.score_details.evidence;
  const first = ids.get(ev.start_word_id);
  const last = ids.get(ev.end_word_id);
  const span = one.composition.spans[0];
  const ok = first && last && c.source_start_us <= first.source_start_us && last.source_end_us <= c.source_end_us &&
    span.source_start_us === c.source_start_us && span.source_end_us === c.source_end_us &&
    one.composition.transcript_version_id === tr.transcript_version_id && one.revisions[0].revision === 1;
  check(ok, `#${c.rank + 1} [${c.score}] ${(c.source_start_us / 1e6).toFixed(1)}-${(c.source_end_us / 1e6).toFixed(1)}s "${c.title.slice(0, 60)}" (${c.score_method})`);
}

const b = await client();
const leaks = await Promise.all([`/v1/projects/${proj.id}/clips`, `/v1/projects/${proj.id}/transcript`, ...clips.map((c) => `/v1/clips/${c.id}`)].map((p) => b.call("GET", p)));
check(leaks.every((r) => r.status === 404), "AUTH-01: another tenant gets 404 for clips, clip detail and transcript");

console.log(`\nproject: ${base.replace("/api", "")}/app/projects/${proj.id}`);
console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
