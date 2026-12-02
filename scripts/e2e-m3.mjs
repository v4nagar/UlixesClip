// M3 end-to-end test against the RUNNING stack (web :3000 -> /api proxy -> API, worker, Postgres).
// Upload -> analyze -> rendered previews -> exports (burned / plain captions, fixed revision, cache reuse)
// -> download -> independent ffprobe/ffmpeg checks of the files a user actually receives.
// Usage: node --env-file=.env scripts/e2e-m3.mjs <speech-video> [base=http://localhost:3000]
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const file = process.argv[2];
const origin = process.argv[3] ?? "http://localhost:3000";
const base = origin + "/api";
if (!file) throw new Error("usage: e2e-m3.mjs <speech-video> [base]");
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const data = readFileSync(file);
const out = mkdtempSync(join(tmpdir(), "ulixes-e2e-m3-"));
let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1) + "s";
const abs = (u) => (u.startsWith("http") ? u : origin + u);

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
  if (save && process.env.E2E_ACCOUNT_FILE) writeFileSync(process.env.E2E_ACCOUNT_FILE, `${email}\n${password}\n`);
  if (s.status !== 201) throw new Error(`signup failed ${s.status}`);
  org = (await call("GET", "/v1/me")).json.workspaces[0].id;
  return { call };
}

function probe(path) {
  const j = JSON.parse(
    execFileSync(FFPROBE, ["-v", "error", "-count_packets", "-show_entries", "stream=codec_type,codec_name,pix_fmt,width,height,r_frame_rate,sample_rate,channels,nb_read_packets,duration:format=duration", "-of", "json", path]),
  );
  const v = j.streams.find((s) => s.codec_type === "video");
  const a = j.streams.find((s) => s.codec_type === "audio");
  return { v, a, duration: Number(j.format.duration) };
}
function decodeErrors(path) {
  try {
    execFileSync(FFMPEG, ["-v", "error", "-xerror", "-i", path, "-f", "null", "-"], { stdio: ["ignore", "ignore", "pipe"] });
    return "";
  } catch (e) {
    return String(e.stderr || e.message).slice(0, 300);
  }
}
const ts = (s) => {
  const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(s);
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1e6 + +m[4] * 1000;
};
function cueTimes(text) {
  return [...text.matchAll(/([\d:,.]+) --> ([\d:,.]+)/g)].map((m) => [ts(m[1]), ts(m[2])]);
}

// ---------------------------------------------------------------- upload + analyze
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
check(asset.state === "READY", `asset ready: ${(asset.duration_us / 1e6).toFixed(1)} s ${asset.width}x${asset.height}`);

const t1 = Date.now();
const recipe = { language: "en", clip_min_s: 15, clip_max_s: 60, aspect: "9:16", max_clips: 3 };
const proj = (await a.call("POST", "/v1/projects", { asset_id: asset.id, title: "E2E M3", recipe }, { "idempotency-key": randomUUID() })).json;
const seen = [];
let d;
for (let i = 0; i < 2400; i++) {
  d = (await a.call("GET", `/v1/projects/${proj.id}`)).json;
  if (seen.at(-1) !== d.project.state) {
    seen.push(d.project.state);
    console.log(`  ${d.project.state} at ${secs(t1)}`);
  }
  if (["READY", "FAILED", "CANCELED"].includes(d.project.state)) break;
  await sleep(1000);
}
check(d.project.state === "READY" && seen.includes("PREVIEWING"), `project ${seen.join(" -> ")} in ${secs(t1)} ${d.project.failure ? JSON.stringify(d.project.failure) : ""}`);

// ---------------------------------------------------------------- previews
const clips = (await a.call("GET", `/v1/projects/${proj.id}/clips`)).json.items;
check(clips.length >= 1, `${clips.length} clips`);
for (const c of clips) {
  const pv = c.preview;
  check(c.preview_state === "READY" && pv?.revision === c.current_revision, `#${c.rank + 1} preview READY for revision ${c.current_revision} (${c.preview_error ?? "ok"})`);
  if (!pv) continue;
  const path = join(out, `preview-${c.rank + 1}.mp4`);
  const r = await fetch(abs(pv.url));
  writeFileSync(path, Buffer.from(await r.arrayBuffer()));
  const p = probe(path);
  const clipS = (c.source_end_us - c.source_start_us) / 1e6;
  check(
    r.status === 200 && p.v.width === pv.width && p.v.height === pv.height && p.v.width * 16 === p.v.height * 9 && Math.abs(p.duration - clipS) < 0.1 && !decodeErrors(path),
    `#${c.rank + 1} preview plays: ${p.v.width}x${p.v.height} ${p.v.codec_name}/${p.a?.codec_name} ${p.duration.toFixed(2)} s (clip ${clipS.toFixed(2)} s)`,
  );
}

// ---------------------------------------------------------------- exports
const clip = clips[0];
async function exportAndWait(body) {
  const r = await a.call("POST", `/v1/clips/${clip.id}/exports`, body, { "idempotency-key": randomUUID() });
  if (r.status !== 202) throw new Error(`export create ${r.status} ${JSON.stringify(r.json)}`);
  const t = Date.now();
  let e = r.json;
  while (["QUEUED", "RENDERING", "VALIDATING"].includes(e.state)) {
    await sleep(1000);
    e = (await a.call("GET", `/v1/exports/${e.id}`)).json;
  }
  return { e, secs: secs(t) };
}

const burn = await exportAndWait({ revision: 1, captions: "burn" });
check(burn.e.state === "READY" && burn.e.revision === 1, `burned export READY for fixed revision 1 in ${burn.secs} ${burn.e.failure ? JSON.stringify(burn.e.failure) : ""}`);
const files = {};
for (const kind of ["mp4", "srt", "vtt"]) {
  const link = burn.e.downloads?.[kind];
  if (!link) {
    check(false, `${kind} download link present`);
    continue;
  }
  const r = await fetch(abs(link.url));
  const buf = Buffer.from(await r.arrayBuffer());
  const cd = r.headers.get("content-disposition") ?? "";
  files[kind] = join(out, `export.${kind}`);
  writeFileSync(files[kind], buf);
  check(r.status === 200 && cd.startsWith("attachment") && cd.includes(`.${kind}"`), `${kind} download: ${buf.length} bytes, ${cd}`);
}
if (files.mp4) {
  const p = probe(files.mp4);
  const fps = p.v.r_frame_rate.split("/").map(Number);
  const expectFrames = burn.e.verification?.frames;
  check(p.v.codec_name === "h264" && p.v.pix_fmt === "yuv420p" && p.v.width === 1080 && p.v.height === 1920, `video ${p.v.codec_name} ${p.v.pix_fmt} ${p.v.width}x${p.v.height} @ ${fps[0]}/${fps[1]}`);
  check(p.a?.codec_name === "aac" && Number(p.a.sample_rate) === 48000, `audio ${p.a?.codec_name} ${p.a?.sample_rate} Hz ${p.a?.channels} ch`);
  check(Number(p.v.nb_read_packets) === expectFrames, `frame count ${p.v.nb_read_packets} = planned ${expectFrames}`);
  check(Math.abs(p.duration * 1e6 - burn.e.duration_us) < 50_000, `duration ${p.duration.toFixed(3)} s matches export record ${(burn.e.duration_us / 1e6).toFixed(3)} s`);
  check(Math.abs(Number(p.v.duration) - Number(p.a.duration)) <= 0.08, `A/V stream lengths within 80 ms (${p.v.duration} / ${p.a.duration})`);
  const err = decodeErrors(files.mp4);
  check(!err, `full decode without errors ${err}`);
}
for (const kind of ["srt", "vtt"]) {
  if (!files[kind]) continue;
  const text = readFileSync(files[kind], "utf8");
  const cues = cueTimes(text);
  const ordered = cues.every(([s, e], i) => s < e && (i === 0 || s >= cues[i - 1][1]));
  const inside = cues.length > 0 && cues.at(-1)[1] <= burn.e.duration_us + 1000;
  check((kind === "vtt" ? text.startsWith("WEBVTT") : true) && cues.length > 3 && ordered && inside, `${kind}: ${cues.length} cues on the output clock, ordered and within the clip`);
}

const plain = await exportAndWait({ revision: 1, captions: "none" });
check(plain.e.state === "READY" && !plain.e.reused_from && plain.e.downloads?.srt, `export without burned captions renders anew (${plain.secs}) and still ships SRT/VTT`);
const again = await exportAndWait({ revision: 1, captions: "burn" });
check(again.e.state === "READY" && again.e.reused_from === burn.e.id, `identical export reuses the verified render in ${again.secs} (reused_from ${again.e.reused_from})`);

// Different pixels between burned and plain: the captions really are in the picture.
if (files.mp4 && plain.e.downloads) {
  const pp = join(out, "plain.mp4");
  writeFileSync(pp, Buffer.from(await (await fetch(abs(plain.e.downloads.mp4.url))).arrayBuffer()));
  // Full-resolution grey crop of the caption area; count pixels that changed strongly (text edges, not encoder noise).
  const frame = (f) => execFileSync(FFMPEG, ["-v", "error", "-ss", "3", "-i", f, "-frames:v", "1", "-vf", "crop=iw:ih*0.4:0:ih*0.6,format=gray", "-f", "rawvideo", "-"], { maxBuffer: 1 << 24 });
  const x = frame(files.mp4);
  const y = frame(pp);
  let changed = 0;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - y[i]) > 64) changed++;
  check(changed > 500, `burned captions change ${changed} pixels in the caption area of the same frame`);
}

const b = await client();
const leaks = await Promise.all([`/v1/exports/${burn.e.id}`, `/v1/clips/${clip.id}/exports`].map((p) => b.call("GET", p)));
check(leaks.every((r) => r.status === 404), "AUTH-01: another tenant gets 404 for exports");

console.log(`\nfiles: ${out}`);
console.log(`project: ${origin}/app/projects/${proj.id}`);
console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
