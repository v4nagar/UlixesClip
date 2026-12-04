import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { requireOrg } from "../auth.js";
import { AppError, conflict, invalid, notFound } from "../errors.js";
import { cancelPendingJobs, emit, enqueueJob } from "../events.js";
import { idempotencyKey, withIdempotency } from "../idempotency.js";
import { PartSizeError, PENDING_UPLOAD, UploadLostError, type UploadRef } from "../storage.js";
import { storageInUse } from "../quota.js";
import { ACCEPTED_MIME } from "./auth.js";

const uuid = { type: "string", pattern: "^[0-9a-f-]{36}$" } as const;

interface SessionRow {
  id: string;
  asset_id: string;
  storage_upload_id: string;
  expected_size: number;
  part_size: number;
  part_count: number;
  parts: Array<{ n: number; size: number; sha256: string }>;
  status: string;
  expires_at: Date;
  updated_at: Date;
  job_id: string | null;
}

export function partSize(session: Pick<SessionRow, "expected_size" | "part_size" | "part_count">, n: number): number {
  return n < session.part_count ? session.part_size : session.expected_size - session.part_size * (session.part_count - 1);
}

export async function uploadRoutes(app: FastifyInstance, { sql, cfg, storage }: Deps) {
  const view = (s: SessionRow) => ({
    id: s.id,
    asset_id: s.asset_id,
    status: s.status,
    expected_size: s.expected_size,
    part_size: s.part_size,
    part_count: s.part_count,
    completed_parts: s.parts.map((p) => p.n).sort((a, b) => a - b),
    expires_at: s.expires_at,
    job_id: s.job_id,
  });

  async function load(orgId: string, id: string): Promise<SessionRow> {
    const [s] = await sql<SessionRow[]>`
      SELECT u.* FROM upload_sessions u JOIN assets a ON a.organization_id = u.organization_id AND a.id = u.asset_id
      WHERE u.organization_id = ${orgId} AND u.id = ${id} AND a.deleted_at IS NULL`;
    if (!s) throw notFound("upload");
    return s;
  }

  app.post<{ Body: { filename: string; mime_type: string; size_bytes: number } }>(
    "/v1/uploads",
    {
      preHandler: requireOrg(sql, "editor"),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["filename", "mime_type", "size_bytes"],
          properties: {
            filename: { type: "string", minLength: 1, maxLength: 255 },
            mime_type: { type: "string", maxLength: 100 },
            size_bytes: { type: "integer", minimum: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const { orgId } = req.membership!;
      const body = req.body;
      if (!ACCEPTED_MIME.includes(body.mime_type)) throw invalid("upload.unsupported_type", `Unsupported file type ${body.mime_type}. Upload MP4, MOV, WebM or MKV video.`);
      if (body.size_bytes > cfg.limits.maxSourceBytes)
        throw invalid("upload.too_large", `File is larger than the ${cfg.limits.maxSourceBytes} byte limit.`, { max_bytes: cfg.limits.maxSourceBytes });
      const partSizeBytes = cfg.limits.partSizeBytes;
      const partCount = Math.max(1, Math.ceil(body.size_bytes / partSizeBytes));
      if (partCount > cfg.limits.maxParts) throw invalid("upload.too_many_parts", "File needs too many parts.");
      const filename = body.filename.replace(/[\u0000-\u001f\\/]/g, "_");

      if (cfg.storageQuotaBytes !== null) {
        const used = await storageInUse(sql);
        if (used + body.size_bytes > cfg.storageQuotaBytes)
          throw new AppError(507, "storage.quota_exceeded", "Storage is full. Delete old projects or sources, or ask the owner to raise the storage limit.", {
            quota_bytes: cfg.storageQuotaBytes,
            used_bytes: used,
          });
      }

      const r = await withIdempotency(
        sql,
        { orgId, actorId: req.user!.id, operation: "upload.create", key: idempotencyKey(req), body, status: 201 },
        async (tx) => {
          const [asset] = await tx<{ id: string }[]>`SELECT gen_random_uuid() AS id`;
          const assetId = asset!.id;
          const objectKey = `orgs/${orgId}/assets/${assetId}/source`;
          await tx`
            INSERT INTO assets (organization_id, id, object_key, original_filename, mime_type, size_bytes, state, created_by, retention_until)
            VALUES (${orgId}, ${assetId}, ${objectKey}, ${filename}, ${body.mime_type}, ${body.size_bytes}, 'UPLOADING', ${req.user!.id},
                    now() + make_interval(days => ${cfg.limits.sourceRetentionDays}))`;
          const [s] = await tx<SessionRow[]>`
            INSERT INTO upload_sessions (organization_id, asset_id, storage_upload_id, expected_size, part_size, part_count, status, created_by, expires_at)
            VALUES (${orgId}, ${assetId}, ${storage.driver === "local" ? "local" : PENDING_UPLOAD}, ${body.size_bytes}, ${partSizeBytes}, ${partCount}, 'OPEN', ${req.user!.id},
                    now() + ${`${cfg.limits.uploadSessionTtlHours} hours`}::interval)
            RETURNING *`;
          await emit(tx, { orgId, topic: "asset.uploading", resourceType: "asset", resourceId: assetId, payload: { state: "UPLOADING" } });
          return view(s!);
        },
      );
      return reply.status(r.status).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>("/v1/uploads/:id", { preHandler: requireOrg(sql, "editor"), schema: { params: { type: "object", properties: { id: uuid } } } }, async (req) =>
    view(await load(req.membership!.orgId, req.params.id)),
  );

  app.post<{ Params: { id: string }; Body: { part_numbers: number[] } }>(
    "/v1/uploads/:id/parts",
    {
      preHandler: requireOrg(sql, "editor"),
      schema: {
        params: { type: "object", properties: { id: uuid } },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["part_numbers"],
          properties: { part_numbers: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "integer", minimum: 1 } } },
        },
      },
    },
    async (req) => {
      const s = await load(req.membership!.orgId, req.params.id);
      if (s.status !== "OPEN") throw conflict("upload.not_open", `Upload is ${s.status}.`);
      if (s.expires_at.getTime() < Date.now()) throw conflict("upload.expired", "Upload session expired. Start a new upload.");
      const bad = req.body.part_numbers.find((n) => n > s.part_count);
      if (bad) throw invalid("upload.part_out_of_range", `Part ${bad} is outside 1..${s.part_count}.`);
      return {
        parts: req.body.part_numbers.map((n) => ({ n, size: partSize(s, n), ...storage.partUploadUrl(s.id, n, cfg.limits.partUrlTtlSeconds) })),
      };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/uploads/:id/complete",
    { preHandler: requireOrg(sql, "editor"), schema: { params: { type: "object", properties: { id: uuid } } } },
    async (req) => {
      const { orgId } = req.membership!;
      // Phase 1 (short transaction): claim the completion.
      const claimed = await sql.begin(async (tx) => {
        const [s] = await tx<SessionRow[]>`SELECT * FROM upload_sessions WHERE organization_id = ${orgId} AND id = ${req.params.id} FOR UPDATE`;
        if (!s) throw notFound("upload");
        const [a] = await tx`SELECT deleted_at FROM assets WHERE organization_id = ${orgId} AND id = ${s.asset_id}`;
        if (a!.deleted_at) throw notFound("upload");
        if (s.status === "COMPLETED") return { done: s };
        if (s.status === "COMPLETING" && Date.now() - s.updated_at.getTime() < 10 * 60_000)
          throw new AppError(409, "upload.completing", "Upload completion is already in progress.", {}, true);
        if (s.status !== "OPEN" && s.status !== "COMPLETING") throw conflict("upload.not_open", `Upload is ${s.status}.`);
        const have = new Set(s.parts.map((p) => p.n));
        const missing: number[] = [];
        for (let n = 1; n <= s.part_count; n++) if (!have.has(n)) missing.push(n);
        if (missing.length) throw conflict("upload.incomplete", "Some parts have not been uploaded.", { missing_parts: missing.slice(0, 100) });
        await tx`UPDATE upload_sessions SET status = 'COMPLETING', updated_at = now() WHERE organization_id = ${orgId} AND id = ${s.id}`;
        return { claim: s };
      });
      if ("done" in claimed) return view(claimed.done!);
      const s = claimed.claim;

      // Phase 2 (no transaction held): assemble the object and hash the actual bytes.
      const [asset] = await sql<{ object_key: string }[]>`SELECT object_key FROM assets WHERE organization_id = ${orgId} AND id = ${s.asset_id}`;
      const ref: UploadRef = { sessionId: s.id, key: asset!.object_key, uploadId: s.storage_upload_id };
      let result: { size: number; sha256: string };
      try {
        result = await storage.completeMultipart(ref, s.part_count, (n) => partSize(s, n));
      } catch (e) {
        if (e instanceof PartSizeError) {
          // Storage disagrees with the recorded parts (a part or the whole staged upload was lost): forget them so the
          // client sends every part again (it re-reads completed_parts), then retries completion.
          await sql`UPDATE upload_sessions SET status = 'OPEN', parts = '[]'::jsonb, updated_at = now(),
                      storage_upload_id = CASE WHEN ${e instanceof UploadLostError} THEN ${PENDING_UPLOAD} ELSE storage_upload_id END
                    WHERE organization_id = ${orgId} AND id = ${s.id} AND status = 'COMPLETING'`;
          const all = Array.from({ length: Math.min(s.part_count, 100) }, (_, i) => i + 1);
          throw conflict("upload.incomplete", `Storage does not hold every part (${e.message}). Upload the parts again.`, { missing_parts: all });
        }
        await sql`UPDATE upload_sessions SET status = 'OPEN', updated_at = now() WHERE organization_id = ${orgId} AND id = ${s.id} AND status = 'COMPLETING'`;
        throw e;
      }
      if (result.size !== s.expected_size) {
        await sql`UPDATE upload_sessions SET status = 'ABORTED', updated_at = now() WHERE organization_id = ${orgId} AND id = ${s.id}`;
        throw invalid("upload.size_mismatch", `Received ${result.size} bytes, expected ${s.expected_size}.`);
      }

      // Phase 3 (short transaction): commit verified identity, enqueue validation, unless deleted meanwhile.
      const done = await sql.begin(async (tx) => {
        const [a] = await tx`SELECT deleted_at FROM assets WHERE organization_id = ${orgId} AND id = ${s.asset_id} FOR UPDATE`;
        if (a!.deleted_at) throw notFound("upload");
        await tx`UPDATE assets SET sha256 = ${result.sha256}, state = 'VALIDATING', updated_at = now() WHERE organization_id = ${orgId} AND id = ${s.asset_id}`;
        const job = await enqueueJob(tx, {
          orgId,
          operationId: `asset.probe:${s.asset_id}`,
          type: "asset.probe",
          resourceId: s.asset_id,
          input: { asset_id: s.asset_id, sha256: result.sha256 },
        });
        const [row] = await tx<SessionRow[]>`
          UPDATE upload_sessions SET status = 'COMPLETED', updated_at = now(), job_id = ${job.id}
          WHERE organization_id = ${orgId} AND id = ${s.id} RETURNING *`;
        await emit(tx, { orgId, topic: "asset.validating", resourceType: "asset", resourceId: s.asset_id, payload: { state: "VALIDATING", job_id: job.id } });
        return row!;
      });
      await storage.discardMultipart(ref); // remove staged parts only after the commit
      return view(done);
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/v1/uploads/:id",
    { preHandler: requireOrg(sql, "editor"), schema: { params: { type: "object", properties: { id: uuid } } } },
    async (req, reply) => {
      const { orgId } = req.membership!;
      const s = await load(orgId, req.params.id);
      await sql.begin(async (tx) => {
        await tx`UPDATE upload_sessions SET status = 'ABORTED', updated_at = now() WHERE organization_id = ${orgId} AND id = ${s.id} AND status IN ('OPEN','COMPLETING')`;
        await tx`UPDATE assets SET state = 'DELETED', deleted_at = now(), updated_at = now() WHERE organization_id = ${orgId} AND id = ${s.asset_id} AND deleted_at IS NULL`;
        await cancelPendingJobs(tx, orgId, s.asset_id);
        await emit(tx, { orgId, topic: "asset.deleted", resourceType: "asset", resourceId: s.asset_id, payload: {} });
      });
      const [a] = await sql<{ object_key: string }[]>`SELECT object_key FROM assets WHERE organization_id = ${orgId} AND id = ${s.asset_id}`;
      await storage.discardMultipart({ sessionId: s.id, key: a!.object_key, uploadId: s.storage_upload_id });
      return reply.status(204).send();
    },
  );
}
