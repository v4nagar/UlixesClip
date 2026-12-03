/**
 * Operator commands:
 *   ops/cli.ts alarms [--json]        evaluate alarms; exit 2 if a critical alarm fires, 1 if a warning fires, else 0
 *   ops/cli.ts preflight [--production]  deployment checks; exit 1 if any check fails
 * Schedule `alarms` every few minutes (Task Scheduler / cron / a monitoring agent); see docs/RUNBOOK.md "Alarms".
 */
import { connect } from "@ulixes/db";
import { loadConfig } from "../config.js";
import { DEFAULT_THRESHOLDS, evaluate, snapshot } from "./alarms.js";
import { preflight } from "./preflight.js";

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "alarms") {
  const cfg = loadConfig();
  const sql = connect(cfg.databaseUrl, { max: 1, connect_timeout: 5 });
  try {
    const snap = await snapshot(sql, cfg, { backupDir: cfg.backupDir, t: DEFAULT_THRESHOLDS });
    const alarms = evaluate(snap, DEFAULT_THRESHOLDS, cfg);
    const firing = alarms.filter((a) => a.firing);
    if (args.includes("--json")) console.log(JSON.stringify({ at: new Date().toISOString(), firing, snapshot: snap }, null, 2));
    else {
      for (const a of alarms) console.log(`${a.firing ? (a.severity === "critical" ? "CRIT" : "WARN") : " ok "}  ${a.id.padEnd(30)} ${a.firing ? `${a.summary} (value ${a.value}; RUNBOOK: ${a.runbook})` : ""}`);
      console.log(firing.length ? `${firing.length} alarm(s) firing` : "no alarms firing");
    }
    process.exitCode = firing.some((a) => a.severity === "critical") ? 2 : firing.length ? 1 : 0;
  } finally {
    await sql.end({ timeout: 1 });
  }
} else if (cmd === "preflight") {
  const production = args.includes("--production");
  const checks = await preflight(process.env, { production });
  for (const c of checks) console.log(`${c.status.toUpperCase().padEnd(4)}  ${c.id.padEnd(24)} ${c.detail}`);
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  console.log(`${production ? "production rules" : "current environment"}: ${fails} failed, ${warns} warning(s), ${checks.length - fails - warns} passed`);
  process.exitCode = fails ? 1 : 0;
} else {
  console.error("usage: ops/cli.ts alarms [--json] | preflight [--production]");
  process.exitCode = 2;
}
