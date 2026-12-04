import type { Sql } from "postgres";

/**
 * Bytes stored now: the sweeper's last measurement of the backend plus every upload started since (D-042).
 * Derived files (previews, exports) written since the measurement are counted at the next one.
 */
export async function storageInUse(sql: Sql): Promise<number> {
  const [r] = await sql<{ used: string }[]>`
    SELECT (coalesce((SELECT used_bytes FROM storage_usage WHERE id = 1), 0)
          + coalesce((SELECT sum(expected_size) FROM upload_sessions
                      WHERE status IN ('OPEN', 'COMPLETING', 'COMPLETED')
                        AND created_at > coalesce((SELECT measured_at FROM storage_usage WHERE id = 1), '-infinity')), 0))::text AS used`;
  return Number(r!.used);
}
