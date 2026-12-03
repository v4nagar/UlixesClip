import { connect, migrate } from "./index.js";

// usage: cli.ts migrate | cli.ts sql "<query>"
// `sql` runs one statement against DATABASE_URL and prints the rows as a table (operator use; see docs/RUNBOOK.md).
const [cmd, query] = process.argv.slice(2);
if (cmd !== "migrate" && !(cmd === "sql" && query)) {
  console.error('usage: cli.ts migrate | cli.ts sql "<query>"');
  process.exit(2);
}
const sql = connect();
try {
  if (cmd === "migrate") {
    const applied = await migrate(sql);
    console.log(applied.length ? `applied ${applied.length} migration(s)` : "database is up to date");
  } else {
    const rows = await sql.unsafe(query!);
    if (rows.length) console.table(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v]))));
    else console.log(`${rows.count ?? 0} row(s)`);
  }
} finally {
  await sql.end();
}
