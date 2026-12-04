import type { TransactionSql } from "postgres";
import type { Config } from "./config.js";

/** Local credit policy identifier, stored on grants so later policy changes stay auditable. */
export const CREDIT_POLICY = "local-dev-1";

/** One processing unit per started minute of the selected interval (spec §11): max(1, ceil(duration / 60 s)). */
export const chargeUnits = (durationUs: number) => Math.max(1, Math.ceil(durationUs / 60_000_000));

/** Creates a workspace owned by `userId`, with the configured starter grant. Runs inside the caller's transaction. */
export async function createWorkspace(tx: TransactionSql, cfg: Config, name: string, userId: string): Promise<{ id: string; name: string }> {
  const [o] = await tx<{ id: string; name: string }[]>`INSERT INTO organizations (name) VALUES (${name}) RETURNING id, name`;
  await tx`INSERT INTO memberships (organization_id, user_id, role) VALUES (${o!.id}, ${userId}, 'owner')`;
  if (cfg.limits.starterCreditUnits > 0) {
    await tx`SELECT credit_grant(${o!.id}, ${cfg.limits.starterCreditUnits}, now() + make_interval(days => ${cfg.limits.starterCreditDays}),
                                 ${CREDIT_POLICY}, ${"starter:" + o!.id}, 'Starter units (local development policy)')`;
  }
  return o!;
}
