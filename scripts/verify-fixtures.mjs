// Verifies fixtures/manifest.json: committed and downloaded files must match their SHA-256; generated files are
// reported (their bytes depend on the machine's voice and encoder). Missing local files are listed, not failed.
// Part of `pnpm check`.
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { files } = JSON.parse(readFileSync(join(root, "fixtures", "manifest.json"), "utf8"));
const sha = (p) =>
  new Promise((res, rej) => {
    const h = createHash("sha256");
    createReadStream(p).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });

let failed = 0;
for (const f of files) {
  const p = join(root, f.path);
  if (!existsSync(p)) {
    if (f.kind === "committed") {
      console.log(`FAIL  ${f.path}  missing`);
      failed++;
    } else console.log(`skip  ${f.path}  not present (${f.command})`);
    continue;
  }
  const got = await sha(p);
  if (got === f.sha256) console.log(`ok    ${f.path}`);
  else if (f.kind === "generated") console.log(`note  ${f.path}  differs from the measured copy (regenerated locally)`);
  else {
    console.log(`FAIL  ${f.path}  sha256 ${got.slice(0, 12)}… expected ${f.sha256.slice(0, 12)}…`);
    failed++;
  }
}
console.log(failed ? `${failed} fixture(s) failed verification` : "fixtures verified");
process.exitCode = failed ? 1 : 0;
