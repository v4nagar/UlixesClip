import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { requireOrg } from "../auth.js";
import { conflict, notFound } from "../errors.js";
import { emit, enqueueJob } from "../events.js";
import { idempotencyKey, withIdempotency } from "../idempotency.js";
import type { LocalStorage } from "../storage.js";

const uuid = { type: "string", pattern: "^[0-9a-f-]{36}$" } as const;
const idParams = { type: "object", properties: { id: uuid } } as const;
const ACTIVE_EXPORT = ["QUEUED", "RENDERING", "VALIDATING"];

type ClipRow = Record<string, unknown> & {
  id: string;
  score: string | null;
  current_revision: number;
  preview_state: string;
  preview: { revision?: number; object_key?: string; width?: number; height?: number; duration_us?: number; error?: { message: string } } | null;
};
type ExportRow = Record<string, unknown> & {
  id: string;
  state: string;
  object_key: string | null;
  sidecars: { srt?: string; vtt?: string };
};

/** Public clip shape: numeric score, preview URL only for a verified preview of the current revision. */
function clipView(storage: LocalStorage, ttl: number, c: ClipRow) {
  const { preview, ...rest } = c;
  const current = c.preview_state === "READY" && preview?.object_key && preview.revision === c.current_revision;
  return {
    ...rest,
    score: c.score === null ? null : Number(c.score),
    preview: current
      ? { ...storage.downloadUrl(preview!.object_key!, ttl), revision: preview!.revision, width: preview!.width, height: preview!.height, duration_us: preview!.duration_us }
      : null,
    preview_error: c.preview_state === "FAILED" ? (preview?.error?.message ?? "Preview rendering failed.") : null,
  };
}

function exportView(storage: LocalStorage, ttl: number, e: ExportRow) {
  const { object_key, sidecars, cache_key: _c, ...rest } = e;
  const name = object_key?.split("/").pop();
  return {
    ...rest,
    downloads:
      e.state === "READY" && object_key
        ? {
            mp4: storage.downloadUrl(object_key, ttl, name),
            srt: sidecars.srt ? storage.downloadUrl(sidecars.srt, ttl, sidecars.srt.split("/").pop()) : null,
            vtt: sidecars.vtt ? storage.downloadUrl(sidecars.vtt, ttl, sidecars.vtt.split("/").pop()) : null,
          }
        : null,
  };
}

const CLIP_COLS = `c.id, c.project_id, c.title, c.rank, c.score, c.score_method, c.explanation, c.source_start_us, c.source_end_us,
  c.score_details, c.current_revision, c.preview_state, c.preview, c.transcript_version_id, c.created_at, c.updated_at`;
const EXPORT_COLS = `id, clip_id, revision, preset, state, failure, object_key, sidecars, sha256, duration_us, renderer_version,
  verification, reused_from, created_at, updated_at`;

export async function clipRoutes(app: FastifyInstance, { sql, cfg, storage }: Deps) {
  const ttl = cfg.limits.downloadUrlTtlSeconds;

  // Suggestions for a project, best first.
  app.get<{ Params: { id: string } }>("/v1/projects/:id/clips", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [p] = await sql`SELECT id FROM projects WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL`;
    if (!p) throw notFound("project");
    const rows = await sql.unsafe<ClipRow[]>(
      `SELECT ${CLIP_COLS} FROM clips c WHERE c.organization_id = $1 AND c.project_id = $2 AND c.deleted_at IS NULL ORDER BY c.rank`,
      [orgId, p.id],
    );
    return { items: rows.map((c) => clipView(storage, ttl, c)) };
  });

  // One clip with its current composition and revision history (newest first).
  app.get<{ Params: { id: string } }>("/v1/clips/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [c] = await sql.unsafe<ClipRow[]>(
      `SELECT ${CLIP_COLS} FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
       WHERE c.organization_id = $1 AND c.id = $2 AND c.deleted_at IS NULL AND p.deleted_at IS NULL`,
      [orgId, req.params.id],
    );
    if (!c) throw notFound("clip");
    const revisions = await sql`
      SELECT revision, composition, content_hash, operation_type, created_by, created_at
      FROM clip_revisions WHERE organization_id = ${orgId} AND clip_id = ${c.id} ORDER BY revision DESC`;
    const current = revisions.find((r) => r.revision === c.current_revision);
    return { ...clipView(storage, ttl, c), composition: current?.composition ?? null, revisions: revisions.map(({ composition: _, ...r }) => r) };
  });

  // Latest verified transcript for a project (words carry source-clock microseconds).
  app.get<{ Params: { id: string } }>("/v1/projects/:id/transcript", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [p] = await sql`SELECT id FROM projects WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL`;
    if (!p) throw notFound("project");
    const [t] = await sql`
      SELECT t.id, t.language, t.words_object_key, t.word_count, t.checksum, t.created_at
      FROM transcript_versions t JOIN analysis_runs r ON r.organization_id = t.organization_id AND r.id = t.analysis_run_id
      WHERE t.organization_id = ${orgId} AND r.project_id = ${p.id}
      ORDER BY t.created_at DESC LIMIT 1`;
    if (!t) throw notFound("transcript");
    const doc = JSON.parse(await readFile(storage.objectPath(t.words_object_key), "utf8"));
    return { transcript_version_id: t.id, language: t.language, word_count: t.word_count, checksum: t.checksum,
             provider: doc.provider, model: doc.model, words: doc.words };
  });

  // ---------------------------------------------------------------- exports

  // Export an exact revision (default: current). The export keeps that revision even if the clip is edited later.
  app.post<{ Params: { id: string }; Body: { revision?: number; captions?: "burn" | "none" } }>(
    "/v1/clips/:id/exports",
    {
      preHandler: requireOrg(sql, "editor"),
      schema: {
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          properties: { revision: { type: "integer", minimum: 1 }, captions: { enum: ["burn", "none"] } },
        },
      },
    },
    async (req, reply) => {
      const { orgId } = req.membership!;
      const b = req.body ?? {};
      const r = await withIdempotency(
        sql,
        { orgId, actorId: req.user!.id, operation: `clip.export:${req.params.id}`, key: idempotencyKey(req), body: b, status: 202 },
        async (tx) => {
          const [c] = await tx`
            SELECT c.id, c.current_revision FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
            WHERE c.organization_id = ${orgId} AND c.id = ${req.params.id} AND c.deleted_at IS NULL AND p.deleted_at IS NULL FOR SHARE OF c`;
          if (!c) throw notFound("clip");
          const revision = b.revision ?? c.current_revision;
          const [rev] = await tx`SELECT composition FROM clip_revisions WHERE organization_id = ${orgId} AND clip_id = ${c.id} AND revision = ${revision}`;
          if (!rev) throw conflict("export.revision_missing", `Revision ${revision} of this clip does not exist.`);
          const canvas = rev.composition.canvas;
          const preset = { name: "final", captions: b.captions ?? "burn", width: canvas.width, height: canvas.height, fps_num: canvas.fps_num, fps_den: canvas.fps_den };
          const [e] = await tx<ExportRow[]>`
            INSERT INTO exports (organization_id, clip_id, revision, preset, state, created_by)
            VALUES (${orgId}, ${c.id}, ${revision}, ${tx.json(preset)}, 'QUEUED', ${req.user!.id})
            RETURNING id, clip_id, revision, preset, state, failure, object_key, sidecars, sha256, duration_us, renderer_version, verification, reused_from, created_at, updated_at`;
          const job = await enqueueJob(tx, { orgId, operationId: `export.render:${e!.id}`, type: "export.render", resourceId: e!.id, input: { revision } });
          await emit(tx, { orgId, topic: "export.queued", resourceType: "export", resourceId: e!.id, payload: { clip_id: c.id, revision } });
          return { ...exportView(storage, ttl, e!), job_id: job.id };
        },
      );
      return reply.status(r.status).send(r.body);
    },
  );

  app.get<{ Params: { id: string } }>("/v1/clips/:id/exports", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [c] = await sql`
      SELECT c.id FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
      WHERE c.organization_id = ${orgId} AND c.id = ${req.params.id} AND c.deleted_at IS NULL AND p.deleted_at IS NULL`;
    if (!c) throw notFound("clip");
    const rows = await sql.unsafe<ExportRow[]>(
      `SELECT ${EXPORT_COLS} FROM exports WHERE organization_id = $1 AND clip_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 20`,
      [orgId, c.id],
    );
    return { items: rows.map((e) => exportView(storage, ttl, e)) };
  });

  app.get<{ Params: { id: string } }>("/v1/exports/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [e] = await sql.unsafe<ExportRow[]>(`SELECT ${EXPORT_COLS} FROM exports WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`, [
      orgId,
      req.params.id,
    ]);
    if (!e) throw notFound("export");
    return exportView(storage, ttl, e);
  });

  // Cancel wins over a late render: the worker re-checks the row before publishing and discards its output.
  app.post<{ Params: { id: string } }>("/v1/exports/:id/cancel", { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    return sql.begin(async (tx) => {
      const [e] = await tx`SELECT id, state FROM exports WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!e) throw notFound("export");
      if (!ACTIVE_EXPORT.includes(e.state)) throw conflict("export.not_active", `The export is already ${e.state.toLowerCase()}.`);
      await tx`UPDATE exports SET state = 'CANCELED', updated_at = now() WHERE organization_id = ${orgId} AND id = ${e.id}`;
      await tx`UPDATE jobs SET state = 'CANCELED', finished_at = now(), updated_at = now()
               WHERE organization_id = ${orgId} AND resource_id = ${e.id} AND state IN ('QUEUED','RETRY_WAIT')`;
      await emit(tx, { orgId, topic: "export.canceled", resourceType: "export", resourceId: e.id, payload: { state: "CANCELED" } });
      return { id: e.id, state: "CANCELED" };
    });
  });
}
