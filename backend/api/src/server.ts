import { connect, migrate } from "@ulixes/db";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const cfg = loadConfig();
const sql = connect(cfg.databaseUrl);
if (process.env.MIGRATE_ON_START !== "false") await migrate(sql);
const app = await buildApp(cfg, sql);

const close = async () => {
  await app.close();
  await sql.end({ timeout: 5 });
  process.exit(0);
};
process.on("SIGINT", close);
process.on("SIGTERM", close);

await app.listen({ port: cfg.port, host: cfg.host });
