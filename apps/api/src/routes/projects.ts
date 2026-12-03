import type { FastifyInstance } from "fastify";
import type { Sql } from "postgres";
import type { Deps } from "../app.js";
import { requireOrg } from "../auth.js";
import { conflict, invalid, notFound } from "../errors.js";
import { cancelPendingClipJobs, cancelPendingJobs, emit, enqueueJob } from "../events.js";
import { idempotencyKey, withIdempotency } from "../idempotency.js";
import { decodeCursor, encodeCursor, pageLimit } from "../pagination.js";
import type { LocalStorage } from "../storage.js";

const uuid = { type: "string", pattern: "^[0-9a-f-]{36}$" } as const;
const idParams = { type: "object", properties: { id: uuid } } as const;
const TERMINAL = ["CANCELED", "FAILED", "DELETED", "READY"];

export const RECIPE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["language", "clip_min_s", "clip_max_s", "aspect"],
  properties: {
    language: { enum: ["auto", "en", "hi"] },
    clip_min_s: { type: "integer", minimum: 15, maximum: 180 },
    clip_max_s: { type: "integer", minimum: 15, maximum: 180 },
    aspect: { enum: ["9:16", "1:1", "16:9"] },
    max_clips: { type: "integer", minimum: 1, maximum: 10 },
    prompt: { type: "string", maxLength: 500 },
  },
} as const;

interface ProjectBody {
  asset_id: string;
  title?: string;
  source_start_us?: number;
  source_end_us?: number;
  recipe: { language: string; clip_min_s: number; clip_max_s: number; aspect: string; max_clips?: number; prompt?: string };
}

/** Signed playback/thumbnail URLs for a READY asset. Issued only after tenant authorization. */
export function assetMedia(storage: LocalStorage, ttl: number, a: { state: string; artifacts: Record<string, string> | null }) {
  if (a.state !== "READY" || !a.artifacts) return null;
  return {
    proxy: a.artifacts.proxy ? storage.downloadUrl(a.artifacts.proxy, ttl) : null,
    thumbnail: a.artifacts.thumbnail ? storage.downloadUrl(a.artifacts.thumbnail, ttl) : null,
  };
}

async function loadAsset(sql: Sql, orgId: string, id: string) {
  const [a] = await sql`
    SELECT id, original_filename, mime_type, size_bytes, sha256, state, failure, duration_us, width, height, rotation,
           fps_num, fps_den, has_audio, artifacts, created_at, retention_until
    FROM assets WHERE organization_id = ${orgId} AND id = ${id} AND deleted_at IS NULL`;
  return a;
}

export async function projectRoutes(app: FastifyInstance, { sql, cfg, storage }: Deps) {
  const ttl = cfg.limits.downloadUrlTtlSeconds;

  app.get<{ Params: { id: string } }>("/v1/assets/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const a = await loadAsset(sql, req.membership!.orgId, req.params.id);
    if (!a) throw notFound("asset");
    const { artifacts, ...rest } = a;
    return { ...rest, media: assetMedia(storage, ttl, a as never) };
  });

  // Delete an uploaded source now instead of waiting for retention. Projects stay (clips, transcript, rendered exports);
  // anything still waiting on the source stops with a visible reason; the sweeper removes the bytes.
  app.delete<{ Params: { id: string } }>("/v1/assets/:id", { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } }, async (req, reply) => {
    const { orgId } = req.membership!;
    await sql.begin(async (tx) => {
      const [a] = await tx`SELECT id, state FROM assets WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!a) throw notFound("asset");
      if (a.state === "UPLOADING") throw conflict("asset.uploading", "This upload is still in progress; cancel the upload instead.");
      await tx`UPDATE assets SET state = 'DELETED', deleted_at = now(), deletion_reason = 'user', updated_at = now()
               WHERE organization_id = ${orgId} AND id = ${a.id}`;
      await tx`SELECT settle_after_source_deleted(${orgId}, ${a.id}, 'user')`;
      await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id) VALUES (${orgId}, ${req.user!.id}, 'asset.delete', 'asset', ${a.id})`;
    });
    return reply.status(204).send();
  });

  app.post<{ Body: ProjectBody }>(
    "/v1/projects",
    {
      preHandler: requireOrg(sql, "editor"),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["asset_id", "recipe"],
          properties: {
            asset_id: uuid,
            title: { type: "string", maxLength: 200 },
            source_start_us: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            source_end_us: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            recipe: RECIPE_SCHEMA,
          },
        },
      },
    },
    async (req, reply) => {
      const { orgId } = req.membership!;
      const b = req.body;
      if (b.recipe.clip_min_s > b.recipe.clip_max_s) throw invalid("recipe.duration_range", "Minimum clip length must not exceed maximum.");
      const r = await withIdempotency(
        sql,
        { orgId, actorId: req.user!.id, operation: "project.create", key: idempotencyKey(req), body: b, status: 201 },
        async (tx) => {
          const [a] = await tx`
            SELECT id, state, duration_us, original_filename FROM assets
            WHERE organization_id = ${orgId} AND id = ${b.asset_id} AND deleted_at IS NULL FOR SHARE`;
          if (!a) throw notFound("asset");
          if (a.state !== "READY") throw conflict("asset.not_ready", `The video is ${a.state.toLowerCase()} and cannot be processed yet.`);
          const start = b.source_start_us ?? 0;
          const end = b.source_end_us ?? a.duration_us;
          if (end <= start || end > a.duration_us)
            throw invalid("project.interval", "Selected range must be inside the video and have positive length.", { duration_us: a.duration_us });
          if (end - start > cfg.limits.maxSourceDurationUs) throw invalid("project.too_long", "Selected range exceeds the maximum processing duration.");
          const recipe = { version: 1, max_clips: 10, ...b.recipe };
          const title = b.title?.trim() || a.original_filename.replace(/\.[^.]+$/, "");
          const [p] = await tx`
            INSERT INTO projects (organization_id, asset_id, title, state, source_start_us, source_end_us, recipe_snapshot, created_by)
            VALUES (${orgId}, ${a.id}, ${title}, 'QUEUED', ${start}, ${end}, ${tx.json(recipe)}, ${req.user!.id})
            RETURNING id, title, state, source_start_us, source_end_us, recipe_snapshot, created_at`;
          const job = await enqueueJob(tx, {
            orgId,
            operationId: `project.analyze:${p!.id}`,
            type: "project.analyze",
            resourceId: p!.id,
            input: { project_id: p!.id, asset_id: a.id, source_start_us: start, source_end_us: end },
          });
          await tx`UPDATE projects SET workflow_id = ${job.id} WHERE organization_id = ${orgId} AND id = ${p!.id}`;
          await emit(tx, { orgId, topic: "project.queued", resourceType: "project", resourceId: p!.id, payload: { state: "QUEUED", job_id: job.id } });
          return { ...p!, asset_id: a.id, job_id: job.id };
        },
      );
      return reply.status(r.status).send(r.body);
    },
  );

  app.get<{ Querystring: { cursor?: string; limit?: string; q?: string } }>("/v1/projects", { preHandler: requireOrg(sql) }, async (req) => {
    const { orgId } = req.membership!;
    const limit = pageLimit(req.query.limit);
    const cur = decodeCursor(req.query.cursor);
    const q = req.query.q?.trim().slice(0, 100);
    const rows = await sql`
      SELECT p.id, p.title, p.state, p.source_start_us, p.source_end_us, p.created_at, p.created_at::text AS cursor_t,
             a.id AS asset_id, a.state AS asset_state, a.artifacts, a.duration_us
      FROM projects p JOIN assets a ON a.organization_id = p.organization_id AND a.id = p.asset_id
      WHERE p.organization_id = ${orgId} AND p.deleted_at IS NULL
        ${q ? sql`AND p.title ILIKE ${"%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%"}` : sql``}
        ${cur ? sql`AND (p.created_at, p.id) < (${cur.t}::timestamptz, ${cur.id}::uuid)` : sql``}
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(({ artifacts, cursor_t, asset_state, ...p }) => ({
        ...p,
        thumbnail_url: asset_state === "READY" && artifacts?.thumbnail ? storage.downloadUrl(artifacts.thumbnail, ttl).url : null,
      })),
      next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null,
    };
  });

  app.get<{ Params: { id: string } }>("/v1/projects/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [p] = await sql`
      SELECT id, asset_id, title, state, stage_detail, failure, source_start_us, source_end_us, recipe_snapshot, workflow_id, created_at, updated_at
      FROM projects WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL`;
    if (!p) throw notFound("project");
    const a = await loadAsset(sql, orgId, p.asset_id);
    const jobs = await sql`
      SELECT id, type, state, stage, progress_done, progress_total, attempt, error, created_at, updated_at, finished_at
      FROM jobs WHERE organization_id = ${orgId} AND resource_id IN (${p.id}, ${p.asset_id}) ORDER BY created_at`;
    const [ev] = await sql`SELECT coalesce(max(id), 0)::int AS max_event FROM outbox_events WHERE organization_id = ${orgId} AND resource_id IN (${p.id}, ${p.asset_id})`;
    const max_event = ev?.max_event ?? 0;
    const { artifacts, ...asset } = a ?? {};
    const [gone] = a ? [] : await sql`SELECT deleted_at, deletion_reason FROM assets WHERE organization_id = ${orgId} AND id = ${p.asset_id}`;
    return {
      project: p,
      asset: a ? { ...asset, media: assetMedia(storage, ttl, a as never) } : null,
      source_deleted: gone ? { at: gone.deleted_at, reason: gone.deletion_reason } : null,
      jobs,
      event_cursor: max_event,
    };
  });

  /** Documented polling alternative to SSE: events after a cursor for this project and its asset. */
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(
    "/v1/projects/:id/events",
    { preHandler: requireOrg(sql), schema: { params: idParams } },
    async (req) => {
      const { orgId } = req.membership!;
      const [p] = await sql`SELECT id, asset_id FROM projects WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL`;
      if (!p) throw notFound("project");
      const after = Number(req.query.after ?? 0);
      const events = await sql`
        SELECT id AS cursor, event_id, topic, resource_type, resource_id, schema_version, payload, occurred_at
        FROM outbox_events WHERE organization_id = ${orgId} AND resource_id IN (${p.id}, ${p.asset_id}) AND id > ${Number.isSafeInteger(after) ? after : 0}
        ORDER BY id LIMIT 200`;
      return { events, next_cursor: events.at(-1)?.cursor ?? after };
    },
  );

  app.post<{ Params: { id: string } }>("/v1/projects/:id/cancel", { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    return sql.begin(async (tx) => {
      const [p] = await tx`SELECT id, state FROM projects WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!p) throw notFound("project");
      if (TERMINAL.includes(p.state) || p.state === "CANCEL_REQUESTED") return { id: p.id, state: p.state };
      await cancelPendingJobs(tx, orgId, p.id);
      await cancelPendingClipJobs(tx, orgId, p.id);
      const [running] = await tx`SELECT 1 FROM jobs WHERE organization_id = ${orgId} AND resource_id = ${p.id} AND state = 'RUNNING'`;
      const state = running ? "CANCEL_REQUESTED" : "CANCELED";
      await tx`UPDATE projects SET state = ${state}, updated_at = now() WHERE organization_id = ${orgId} AND id = ${p.id}`;
      await emit(tx, { orgId, topic: `project.${state.toLowerCase()}`, resourceType: "project", resourceId: p.id, payload: { state } });
      return { id: p.id, state };
    });
  });

  app.delete<{ Params: { id: string } }>("/v1/projects/:id", { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } }, async (req, reply) => {
    const { orgId } = req.membership!;
    await sql.begin(async (tx) => {
      const [p] = await tx`SELECT id FROM projects WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL FOR UPDATE`;
      if (!p) throw notFound("project");
      await cancelPendingJobs(tx, orgId, p.id);
      await cancelPendingClipJobs(tx, orgId, p.id);
      await tx`UPDATE projects SET state = 'DELETED', deleted_at = now(), updated_at = now() WHERE organization_id = ${orgId} AND id = ${p.id}`;
      await tx`UPDATE exports e SET deleted_at = now() FROM clips c
               WHERE c.organization_id = ${orgId} AND c.project_id = ${p.id} AND e.organization_id = c.organization_id AND e.clip_id = c.id AND e.deleted_at IS NULL`;
      await tx`UPDATE clips SET deleted_at = now() WHERE organization_id = ${orgId} AND project_id = ${p.id} AND deleted_at IS NULL`;
      await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id) VALUES (${orgId}, ${req.user!.id}, 'project.delete', 'project', ${p.id})`;
      await emit(tx, { orgId, topic: "project.deleted", resourceType: "project", resourceId: p.id, payload: {} });
    });
    return reply.status(204).send();
  });

  app.get<{ Params: { id: string } }>("/v1/jobs/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const [j] = await sql`
      SELECT id, type, resource_id, state, stage, progress_done, progress_total, attempt, max_attempts, result, error, created_at, updated_at, finished_at
      FROM jobs WHERE organization_id = ${req.membership!.orgId} AND id = ${req.params.id}`;
    if (!j) throw notFound("job");
    return j;
  });
}
