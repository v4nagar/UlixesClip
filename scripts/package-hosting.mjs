// Export independent, credential-free build contexts. Never copies runtime data.
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, join, basename } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const output = join(root, ".data", "hosting", new Date().toISOString().replace(/[:.]/g, "-"));
const excluded = new Set(["node_modules", "dist", ".next", ".venv", "__pycache__", ".pytest_cache", ".git", ".data"]);
function copy(source, destination) {
  cpSync(source, destination, { recursive: true, filter: (path) => {
    const name = basename(path);
    return !excluded.has(name) && !name.endsWith(".egg-info") && !name.endsWith(".tsbuildinfo") && !name.endsWith(".pyc") && !(name.startsWith(".env") && name !== ".env.example");
  }});
}
for (const kind of ["frontend", "backend"]) {
  const dest = join(output, kind);
  mkdirSync(dest, { recursive: true });
  const paths = kind === "frontend" ? ["frontend"] : ["backend", "packages", "infra/migrations", "assets", "tsconfig.base.json"];
  for (const path of paths) copy(join(root, path), join(dest, path));
  copy(join(root, "hosting", kind), dest);
  copy(join(root, ".dockerignore"), join(dest, ".dockerignore"));
  copy(join(root, "pnpm-lock.yaml"), join(dest, "pnpm-lock.yaml"));
  const packages = kind === "frontend" ? ["frontend"] : ["backend/api", "packages/*"];
  writeFileSync(join(dest, "pnpm-workspace.yaml"), `packages:\n${packages.map(p => `  - '${p}'`).join("\n")}\nonlyBuiltDependencies:\n  - esbuild\n`);
  const original = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  writeFileSync(join(dest, "package.json"), JSON.stringify({ name: `ulixes-${kind}-hosting`, private: true, packageManager: original.packageManager,
    scripts: kind === "frontend" ? { build: "pnpm --filter @ulixes/web build", start: "pnpm --filter @ulixes/web start" } : { build: "pnpm -r build", gen: "pnpm --filter @ulixes/contracts gen", start: "pnpm --filter @ulixes/api start" }
  }, null, 2) + "\n");
  if (!existsSync(join(dest, "compose.yml"))) throw new Error("Missing hosting template");
}
writeFileSync(join(root, ".data", "hosting", "latest.txt"), output);
console.log(`Independent hosting folders created:\n${join(output, "frontend")}\n${join(output, "backend")}\nNo .env files, credentials, dependencies or runtime data included.`);
