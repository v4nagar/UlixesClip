/**
 * DEVELOPMENT ONLY: runs a local PostgreSQL server from the embedded-postgres package
 * (no Docker/admin install needed). Data lives in <repo>/.data/postgres.
 * Production must use a managed/real PostgreSQL via DATABASE_URL.
 */
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dataDir = join(repo, ".data", "postgres");
const port = Number(process.env.DEV_PG_PORT ?? 54329);
const user = process.env.DEV_PG_USER ?? "ulixes";
const password = process.env.DEV_PG_PASSWORD ?? "ulixes_dev_only";

// Postgres output is kept quiet unless something fails; then it is printed with the error.
const log: string[] = [];
const pg = new EmbeddedPostgres({ databaseDir: dataDir, user, password, port, persistent: true, onLog: (m: unknown) => void log.push(String(m)) });

const fresh = !existsSync(join(dataDir, "PG_VERSION"));
try {
  if (fresh) await pg.initialise();
  await pg.start();
} catch (e) {
  console.error(log.slice(-40).join("\n"));
  console.error(`\ndev postgres failed to start: ${e instanceof Error ? e.message : String(e)}`);
  if (/\s/.test(repo))
    console.error(
      `The repository path contains a space (${repo}). The embedded PostgreSQL cannot initialise its cluster there on Windows.\n` +
        "Clone the repository into a path without spaces (for example D:\\UlixesClip), or point DATABASE_URL at another PostgreSQL 15+ server.",
    );
  if (fresh) console.error(`If you retry, delete the partial cluster first: ${dataDir}`);
  process.exit(1);
}
if (fresh) {
  await pg.createDatabase("ulixes");
  await pg.createDatabase("ulixes_test");
}
console.log(`dev postgres ready: postgres://${user}:***@127.0.0.1:${port}/ulixes (data: ${dataDir})`);
console.log("press Ctrl+C to stop");

const stop = async () => {
  await pg.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
setInterval(() => {}, 1 << 30);
