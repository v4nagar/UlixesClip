// Seed data for two isolated test workspaces (spec §17), through the public API of the RUNNING stack so every row is
// created by the same code paths customers use. No private media, no provider credentials.
//
//   node scripts/seed.mjs [--media <file>] [--base http://localhost:3000]
//
// Workspace A ("Seed A") and workspace B ("Seed B") each get an owner, an editor and a viewer, one recipe and one brand
// kit. The two workspaces share no member, so anything visible in one and not the other demonstrates isolation.
// With --media, the file (use the synthetic fixture: pnpm fixtures:speech) is uploaded to A and a project is started.
// Passwords are random and written to .data/seed-accounts.txt (git-ignored); they are never printed.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const origin = opt("--base") ?? "http://localhost:3000";
const media = opt("--media");
const accountsFile = join(root, ".data", "seed-accounts.txt");
if (existsSync(accountsFile)) {
  console.error(`Already seeded: ${accountsFile} exists. Delete it (and the seed accounts) to seed again.`);
  process.exit(1);
}

function session() {
  let cookie = "";
  let org = "";
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(`${origin}/api${path}`, {
      method,
      headers: { cookie, "x-ulixes-csrf": "1", ...(org ? { "x-ulixes-org": org } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    const text = await r.text();
    const json = text ? JSON.parse(text) : null;
    if (r.status >= 400) throw new Error(`${method} ${path} -> ${r.status} ${json?.code ?? ""} ${json?.message ?? ""}`);
    return json;
  };
  return { call, setOrg: (id) => (org = id) };
}

const accounts = [];
async function signup(email, workspace) {
  const password = randomBytes(18).toString("base64url");
  const s = session();
  await s.call("POST", "/v1/auth/signup", { email, password, ...(workspace ? { workspace_name: workspace } : {}) });
  accounts.push(`${email}\t${password}`);
  const me = await s.call("GET", "/v1/me");
  s.setOrg(me.workspaces[0].id);
  return { ...s, orgId: me.workspaces[0].id };
}

const summary = [];
for (const key of ["a", "b"]) {
  const name = `Seed ${key.toUpperCase()}`;
  const owner = await signup(`owner@${key}.seed.example.test`, name);
  for (const role of ["editor", "viewer"]) {
    await signup(`${role}@${key}.seed.example.test`);
    await owner.call("POST", "/v1/orgs/current/members", { email: `${role}@${key}.seed.example.test`, role });
  }
  await owner.call("POST", "/v1/recipes", { name: `${name} shorts`, params: { language: "en", clip_min_s: 20, clip_max_s: 60, aspect: "9:16", max_clips: 3 } }, { "idempotency-key": randomUUID() });
  await owner.call("POST", "/v1/brand-kits", {
    name: `${name} captions`,
    style: { captions_enabled: true, caption: { font_asset_id: "default-sans", font_size_px: 64, fill: key === "a" ? "#FFFFFF" : "#FFE14D", outline: "#000000", safe_margin_x_px: 60, safe_margin_y_px: 220 } },
  }, { "idempotency-key": randomUUID() });
  let project = "";
  if (key === "a" && media) {
    const data = readFileSync(media);
    const up = await owner.call("POST", "/v1/uploads", { filename: basename(media), mime_type: "video/mp4", size_bytes: data.length }, { "idempotency-key": randomUUID() });
    const { parts } = await owner.call("POST", `/v1/uploads/${up.id}/parts`, { part_numbers: Array.from({ length: up.part_count }, (_, i) => i + 1) });
    for (const p of parts) await fetch(p.url, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: data.subarray((p.n - 1) * up.part_size, Math.min(p.n * up.part_size, data.length)) });
    await owner.call("POST", `/v1/uploads/${up.id}/complete`);
    for (let i = 0; i < 300; i++) {
      const a = await owner.call("GET", `/v1/assets/${up.asset_id}`);
      if (a.state !== "VALIDATING") break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const p = await owner.call("POST", "/v1/projects", { asset_id: up.asset_id, title: "Seed project", recipe: { language: "en", clip_min_s: 20, clip_max_s: 60, aspect: "9:16", max_clips: 3 } }, { "idempotency-key": randomUUID() });
    project = `, project ${p.id} (analysis queued)`;
  }
  summary.push(`${name}: workspace ${owner.orgId}, members owner/editor/viewer@${key}.seed.example.test, 1 recipe, 1 brand kit${project}`);
}

mkdirSync(dirname(accountsFile), { recursive: true });
writeFileSync(accountsFile, `# Seed accounts (local test data only). email<TAB>password\n${accounts.join("\n")}\n`);
console.log(summary.join("\n"));
console.log(`Passwords: ${accountsFile}`);
