// M4 end-to-end test against the RUNNING stack (web :3000 -> /api proxy -> API, worker, Postgres).
// Gate: full edit/save/reload/export journey; concurrent editing cannot silently lose changes.
// Correction, cut, reorder, crop, undo, redo -> reload -> preview of the latest revision -> export that revision while
// another edit lands (EXPORT-01) -> download and decode: duration, SRT text and frame count match the exported revision.
// Usage: node --env-file=.env scripts/e2e-m4.mjs <speech-video> [base=http://localhost:3000]
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const file = process.argv[2];
const origin = process.argv[3] ?? "http://localhost:3000";
const base = origin + "/api";
if (!file) throw new Error("usage: e2e-m4.mjs <speech-video> [base]");
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const out = mkdtempSync(join(tmpdir(), "ulixes-e2e-m4-"));
let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1) + "s";
const abs = (u) => (u.startsWith("http") ? u : origin + u);
const opId = () => `op-${randomUUID()}`;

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

// ---------------------------------------------------------------- source + analysis
const a = await client(true);
const data = readFileSync(file);
const up = (await a.call("POST", "/v1/uploads", { filename: basename(file), mime_type: "video/mp4", size_bytes: data.length }, { "idempotency-key": randomUUID() })).json;
const parts = (await a.call("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: Array.from({ length: up.part_count }, (_, i) => i + 1) })).json.parts;
for (const p of parts) await fetch(p.url, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: data.subarray((p.n - 1) * up.part_size, Math.min(p.n * up.part_size, data.length)) });
await a.call("POST", `/v1/uploads/${up.id}/complete`);
let asset;
for (let i = 0; i < 600; i++) {
  asset = (await a.call("GET", `/v1/assets/${up.asset_id}`)).json;
  if (asset.state !== "VALIDATING") break;
  await sleep(1000);
}
const t1 = Date.now();
const proj = (await a.call("POST", "/v1/projects", { asset_id: asset.id, title: "E2E M4", recipe: { language: "en", clip_min_s: 15, clip_max_s: 60, aspect: "9:16", max_clips: 1 } }, { "idempotency-key": randomUUID() })).json;
let d;
for (let i = 0; i < 2400; i++) {
  d = (await a.call("GET", `/v1/projects/${proj.id}`)).json;
  if (["READY", "FAILED", "CANCELED"].includes(d.project.state)) break;
  await sleep(1000);
}
check(d.project.state === "READY", `project READY in ${secs(t1)}`);
const clipId = (await a.call("GET", `/v1/projects/${proj.id}/clips`)).json.items[0].id;
const words = (await a.call("GET", `/v1/projects/${proj.id}/transcript`)).json.words;
let clip = (await a.call("GET", `/v1/clips/${clipId}`)).json;
const span0 = clip.composition.spans[0];
const inClip = words.filter((w) => w.source_start_us >= span0.source_start_us && w.source_end_us <= span0.source_end_us);
check(inClip.length > 20, `clip r1: ${(clip.composition.expected_output_duration_us / 1e6).toFixed(2)} s, ${inClip.length} words`);

// ---------------------------------------------------------------- edits
async function edit(type, payload, base = clip.current_revision) {
  const r = await a.call("POST", `/v1/clips/${clipId}/operations`, { operation_id: opId(), base_revision: base, type, payload });
  if (r.status === 200) clip = r.json;
  return r;
}
const fixWord = inClip[3];
const fixed = "CORRECTED";
let r = await edit("caption.replace_text", { word_id: fixWord.id, text: fixed });
check(r.status === 200 && clip.composition.captions.overrides[fixWord.id] === fixed, `correction "${fixWord.text_original}" -> "${fixed}" saved as r${clip.current_revision}`);

// Cut a run of words from the middle (whole words, by their timings).
const cutWords = inClip.slice(8, 14);
const cutA = cutWords[0].source_start_us;
const cutB = cutWords.at(-1).source_end_us;
const before = clip.composition.expected_output_duration_us;
r = await edit("timeline.remove_span", { source_start_us: cutA, source_end_us: cutB });
check(r.status === 200 && clip.composition.spans.length === 2 && before - clip.composition.expected_output_duration_us === cutB - cutA,
  `cut "${cutWords.map((w) => w.text_original).join(" ")}" (${((cutB - cutA) / 1e6).toFixed(2)} s) -> 2 segments, r${clip.current_revision}`);

r = await edit("timeline.reorder", { span_ids: [clip.composition.spans[1].id, clip.composition.spans[0].id] });
check(r.status === 200, `reorder segments -> r${clip.current_revision}`);
const cropW = Math.min(asset.width, (asset.height * 9) / 16) / asset.width;
r = await edit("crop.set_keyframe", { span_id: clip.composition.spans[0].id, keyframe: { source_time_us: clip.composition.spans[0].source_start_us, x: 0, y: 0, width: Number(cropW.toFixed(6)), height: 1 } });
check(r.status === 200, `manual framing on the first segment -> r${clip.current_revision}`);
const afterCrop = clip.current_revision;

// Undo the crop and the reorder, redo the reorder.
r = await edit("revision.undo", {});
r = await edit("revision.undo", {});
check(r.status === 200 && clip.composition.crop_tracks.length === 0 && clip.composition.spans[0].source_start_us < clip.composition.spans[1].source_start_us && clip.history.redo_to !== null,
  `undo x2 -> r${clip.current_revision}: crop gone, original order, redo available`);
r = await edit("revision.redo", {});
const target = clip.current_revision;
check(r.status === 200 && clip.composition.spans[0].source_start_us > clip.composition.spans[1].source_start_us && clip.composition.crop_tracks.length === 0,
  `redo -> r${target}: reordered again (r${afterCrop} crop stays undone)`);

// EDIT-01 live: two sessions edit the same base revision at once.
const [x, y] = await Promise.all([edit("audio.set_gain", { gain_db: -2 }, target), edit("audio.set_gain", { gain_db: 3 }, target)]);
const statuses = [x.status, y.status].sort();
const loser = x.status === 409 ? x : y;
check(statuses[0] === 200 && statuses[1] === 409 && loser.json.details.current_revision === target + 1, `concurrent edits on r${target}: one saved, one 409 with current revision ${loser.json.details?.current_revision}`);
const exportRev = clip.current_revision;
const gain = clip.composition.audio.gain_db;

// Reload: a fresh GET (as after a browser restart) returns exactly the saved state.
const reloaded = (await a.call("GET", `/v1/clips/${clipId}`)).json;
check(reloaded.current_revision === exportRev && JSON.stringify(reloaded.composition) === JSON.stringify(clip.composition) && reloaded.composition.audio.gain_db === gain,
  `reload returns r${exportRev} unchanged (gain ${gain} dB)`);

// The preview converges to the latest revision; intermediate previews are skipped, never shown as current.
const tp = Date.now();
for (let i = 0; i < 300; i++) {
  clip = (await a.call("GET", `/v1/clips/${clipId}`)).json;
  if (clip.preview?.revision === exportRev && clip.preview_state === "READY") break;
  await sleep(1000);
}
check(clip.preview?.revision === exportRev && !clip.preview.stale, `preview of r${exportRev} ready in ${secs(tp)}`);
const pv = join(out, "preview.mp4");
writeFileSync(pv, Buffer.from(await (await fetch(abs(clip.preview.url))).arrayBuffer()));
const pdur = Number(execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", pv]).toString());
check(Math.abs(pdur * 1e6 - clip.composition.expected_output_duration_us) < 50_000, `preview duration ${pdur.toFixed(3)} s = composition ${(clip.composition.expected_output_duration_us / 1e6).toFixed(3)} s`);

// ---------------------------------------------------------------- export, with an edit landing while it renders
const ex = (await a.call("POST", `/v1/clips/${clipId}/exports`, { revision: exportRev, captions: "burn" }, { "idempotency-key": randomUUID() })).json;
r = await edit("timeline.trim", { span_id: clip.composition.spans[0].id, source_start_us: clip.composition.spans[0].source_start_us + 2_000_000, source_end_us: clip.composition.spans[0].source_end_us });
check(r.status === 200 && clip.current_revision === exportRev + 1, `edit while export runs -> r${clip.current_revision}`);
let e = ex;
const te = Date.now();
while (["QUEUED", "RENDERING", "VALIDATING"].includes(e.state)) {
  await sleep(1000);
  e = (await a.call("GET", `/v1/exports/${e.id}`)).json;
}
check(e.state === "READY" && e.revision === exportRev, `export READY for r${e.revision} in ${secs(te)} ${e.failure ? JSON.stringify(e.failure) : ""}`);
const comp = (await a.call("GET", `/v1/clips/${clipId}`)).json.revisions.find((x) => x.revision === exportRev);
check(!!comp, "exported revision still in history");
const mp4 = join(out, "export.mp4");
const srt = join(out, "export.srt");
writeFileSync(mp4, Buffer.from(await (await fetch(abs(e.downloads.mp4.url))).arrayBuffer()));
writeFileSync(srt, Buffer.from(await (await fetch(abs(e.downloads.srt.url))).arrayBuffer()));
const pr = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-count_packets", "-show_entries", "stream=codec_type,nb_read_packets,width,height:format=duration", "-of", "json", mp4]));
const v = pr.streams.find((s) => s.codec_type === "video");
const expectedUs = reloaded.composition.expected_output_duration_us;
const expectedFrames = Math.round((expectedUs * 30) / 1e6);
check(Math.abs(Number(pr.format.duration) * 1e6 - expectedUs) < 50_000 && Math.abs(Number(v.nb_read_packets) - expectedFrames) <= 1,
  `export is r${exportRev}: ${Number(pr.format.duration).toFixed(3)} s, ${v.nb_read_packets} frames (r${exportRev} = ${(expectedUs / 1e6).toFixed(3)} s; r${exportRev + 1} would be 2 s shorter)`);
let decodeErr = "";
try {
  execFileSync(FFMPEG, ["-v", "error", "-xerror", "-i", mp4, "-f", "null", "-"], { stdio: ["ignore", "ignore", "pipe"] });
} catch (err) {
  decodeErr = String(err.stderr).slice(0, 200);
}
check(!decodeErr, `export decodes cleanly ${decodeErr}`);
const srtText = readFileSync(srt, "utf8");
const cutPhrase = cutWords.slice(1, 4).map((w) => w.text_original).join(" ");
check(srtText.includes(fixed), `SRT carries the caption correction "${fixed}"`);
check(!srtText.includes(cutPhrase), `SRT no longer contains the cut words "${cutPhrase}"`);
const firstCue = srtText.split("\n").slice(2, 4).join(" ");
const span2First = inClip.find((w) => w.source_start_us >= cutB);
check(firstCue.startsWith(span2First.text_original.replace(/[.,]$/, "")) || firstCue.includes(span2First.text_original), `reordered: export opens with the segment after the cut ("${firstCue.slice(0, 50)}")`);

console.log(`\nfiles: ${out}`);
console.log(`editor: ${origin}/app/clips/${clipId}`);
console.log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
