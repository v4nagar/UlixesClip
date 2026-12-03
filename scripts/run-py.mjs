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
// The worker stops by itself when this process disappears (Windows does not end child processes with their parent).
const r = spawnSync(py, process.argv.slice(2), { stdio: "inherit", env: { ...process.env, ULIXES_PARENT_PID: String(process.pid) } });
process.exit(r.status ?? 1);
