import { randomUUID } from "node:crypto";
import { connect, migrate } from "./index.js";

// usage:
//   cli.ts migrate
//   cli.ts sql "<query>"                         one statement, rows printed as a table (operator use; docs/RUNBOOK.md)
//   cli.ts grant <workspace-id> <units> [days]   add credit units to a workspace (local operator grant; billing is M7)
const USAGE = 'usage: cli.ts migrate | cli.ts sql "<query>" | cli.ts grant <workspace-id> <units> [days=365]';
const [cmd, ...args] = process.argv.slice(2);
const ok =
  cmd === "migrate" ||
  (cmd === "sql" && !!args[0]) ||
  (cmd === "grant" && /^[0-9a-f-]{36}$/i.test(args[0] ?? "") && Number.isInteger(Number(args[1])) && Number(args[1]) > 0);
if (!ok) {
  console.error(USAGE);
  process.exit(2);
}
const sql = connect();
try {
  if (cmd === "migrate") {
    const applied = await migrate(sql);
    console.log(applied.length ? `applied ${applied.length} migration(s)` : "database is up to date");
  } else if (cmd === "sql") {
    const rows = await sql.unsafe(args[0]!);
    if (rows.length) console.table(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v]))));
    else console.log(`${rows.count ?? 0} row(s)`);
  } else {
    const [org, units, days = "365"] = args;
    const [o] = await sql`SELECT name FROM organizations WHERE id = ${org!}`;
    if (!o) throw new Error(`workspace ${org} not found`);
    await sql`SELECT credit_grant(${org!}, ${Number(units)}, now() + make_interval(days => ${Number(days)}), 'local-dev-1',
                                  ${"operator:" + randomUUID()}, 'Operator grant (pnpm credits:grant)')`;
    const [b] = await sql`SELECT credit_available(${org!})::int AS available`;
    console.log(`granted ${units} units to "${o.name}" (expires in ${days} days); available now: ${b!.available}`);
  }
} finally {
  await sql.end();
}
