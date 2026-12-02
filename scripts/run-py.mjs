// Runs the worker virtualenv's Python (workers/media/.venv) cross-platform.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const venv = join("workers", "media", ".venv");
const py = process.platform === "win32" ? join(venv, "Scripts", "python.exe") : join(venv, "bin", "python");
if (!existsSync(py)) {
  console.error(`Missing ${py}. Run: node scripts/setup-py.mjs`);
  process.exit(1);
}
const r = spawnSync(py, process.argv.slice(2), { stdio: "inherit" });
process.exit(r.status ?? 1);
