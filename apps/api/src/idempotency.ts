import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { Sql, TransactionSql } from "postgres";
import { badRequest, conflict } from "./errors.js";

/** Canonical JSON (sorted keys) so semantically identical bodies hash the same. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(v as object)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

export const requestHash = (body: unknown) => createHash("sha256").update(canonicalJson(body ?? null)).digest("hex");

export function idempotencyKey(req: FastifyRequest): string {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw badRequest("idempotency.key_required", "Idempotency-Key header (8-128 chars of [A-Za-z0-9_-]) is required.");
  }
  return key;
}

/**
 * Runs `create` once per (tenant, actor, operation, key) inside one transaction.
 * Same key + same body returns the stored response; same key + different body is 409.
 * The key row is inserted first (and locked), so concurrent duplicates serialize.
 */
export async function withIdempotency<T extends object>(
  sql: Sql,
  args: { orgId: string; actorId: string; operation: string; key: string; body: unknown; status: number },
  create: (tx: TransactionSql) => Promise<T>,
): Promise<{ status: number; body: T; replayed: boolean }> {
  const hash = requestHash(args.body);
  return sql.begin(async (tx) => {
    const inserted = await tx`
      INSERT INTO idempotency_keys (organization_id, actor_id, operation, key, request_hash)
      VALUES (${args.orgId}, ${args.actorId}, ${args.operation}, ${args.key}, ${hash})
      ON CONFLICT DO NOTHING RETURNING key`;
    if (inserted.length === 0) {
      const [row] = await tx<{ request_hash: string; response_status: number; response_body: T }[]>`
        SELECT request_hash, response_status, response_body FROM idempotency_keys
        WHERE organization_id = ${args.orgId} AND actor_id = ${args.actorId} AND operation = ${args.operation} AND key = ${args.key}
        FOR UPDATE`;
      if (!row || row.request_hash !== hash) throw conflict("idempotency.key_reused", "This Idempotency-Key was already used with a different request.");
      return { status: row.response_status, body: row.response_body, replayed: true };
    }
    const body = await create(tx);
    await tx`
      UPDATE idempotency_keys SET response_status = ${args.status}, response_body = ${tx.json(body as never)}
      WHERE organization_id = ${args.orgId} AND actor_id = ${args.actorId} AND operation = ${args.operation} AND key = ${args.key}`;
    return { status: args.status, body, replayed: false };
  });
}
