import { connect, migrate } from "./index.js";

const cmd = process.argv[2];
if (cmd !== "migrate") {
  console.error("usage: cli.ts migrate");
  process.exit(2);
}
const sql = connect();
try {
  const applied = await migrate(sql);
  console.log(applied.length ? `applied ${applied.length} migration(s)` : "database is up to date");
} finally {
  await sql.end();
}
