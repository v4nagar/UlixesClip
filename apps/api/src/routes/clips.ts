import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { TransactionSql } from "postgres";
import type { Composition, EditOperation } from "@ulixes/contracts";
import { validateEditOperationSchema, schemaIssues } from "@ulixes/contracts";
import { applyOperation, replayHistory, restoreRevision, TimelineError } from "@ulixes/timeline";
import type { Deps } from "../app.js";
import { requireOrg, type Role } from "../auth.js";
import { conflict, invalid, notFound } from "../errors.js";
import { emit, enqueueJob } from "../events.js";
import { canonicalJson, idempotencyKey, withIdempotency } from "../idempotency.js";
import { decodeCursor, encodeCursor, pageLimit } from "../pagination.js";
import type { LocalStorage } from "../storage.js";
import { orgSettings } from "./orgs.js";

const uuid = { type: "string", pattern: "^[0-9a-f-]{36}$" } as const;
const idParams = { type: "object", properties: { id: uuid } } as const;
const ACTIVE_EXPORT = ["QUEUED", "RENDERING", "VALIDATING"];

type ClipRow = Record<string, unknown> & {
  id: string;
  score: string | null;
  current_revision: number;
  preview_state: string;
  preview: { revision?: number; object_key?: string; width?: number; height?: number; duration_us?: number; error?: { message: string; revision?: number } } | null;
};
type ExportRow = Record<string, unknown> & {
  id: string;
  state: string;
  object_key: string | null;
  sidecars: { srt?: string; vtt?: string };
};

/**
 * Public clip shape. `preview` is the latest verified render and always states its revision; `stale` is true when the
 * clip has been edited since, so a client can never present an old render as the current edit.
 */
function clipView(storage: LocalStorage, ttl: number, c: ClipRow) {
  const { preview, ...rest } = c;
  return {
    ...rest,
    score: c.score === null ? null : Number(c.score),
    preview: preview?.object_key
      ? {
          ...storage.downloadUrl(preview.object_key, ttl),
          revision: preview.revision,
          width: preview.width,
          height: preview.height,
          duration_us: preview.duration_us,
          stale: preview.revision !== c.current_revision,
        }
      : null,
    preview_error: c.preview_state === "FAILED" ? (preview?.error?.message ?? "Preview rendering failed.") : null,
  };
}

type RevisionRow = { revision: number; operation_type: string | null; restored_from: number | null };
const historyOf = (revs: RevisionRow[]) => {
  try {
    const h = replayHistory(revs);
    return { undo_to: h.undo, redo_to: h.redo };
  } catch {
    return { undo_to: null, redo_to: null };
  }
};
const contentHash = (c: Composition) => createHash("sha256").update(canonicalJson(c)).digest("hex");
const EDITABLE_PROJECT = ["PREVIEWING", "READY"];

/** `allowDownload` false (a viewer in a workspace that disabled viewer downloads) omits the signed links. */
function exportView(storage: LocalStorage, ttl: number, e: ExportRow, allowDownload = true) {
  const { object_key, sidecars, cache_key: _c, ...rest } = e;
  const name = object_key?.split("/").pop();
  const ready = e.state === "READY" && !!object_key;
  return {
    ...rest,
    download_restricted: ready && !allowDownload,
    downloads:
      ready && allowDownload && object_key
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
  /** Download policy (spec §11): editors and above always; viewers unless the workspace turned viewer downloads off. */
  const mayDownload = async (orgId: string, role: Role) => {
    if (role !== "viewer") return true;
    const [o] = await sql`SELECT settings FROM organizations WHERE id = ${orgId}`;
    return orgSettings(o?.settings).viewer_downloads;
  };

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
  app.get<{ Params: { id: string } }>("/v1/clips/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) =>
    loadClip(req.membership!.orgId, req.params.id),
  );

  async function loadClip(orgId: string, clipId: string) {
    const [c] = await sql.unsafe<ClipRow[]>(
      `SELECT ${CLIP_COLS} FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
       WHERE c.organization_id = $1 AND c.id = $2 AND c.deleted_at IS NULL AND p.deleted_at IS NULL`,
      [orgId, clipId],
    );
    if (!c) throw notFound("clip");
    const revisions = await sql`
      SELECT r.revision, r.composition, r.content_hash, r.operation_type, r.operation, r.base_revision, r.restored_from, r.created_at,
             u.email AS created_by_email
      FROM clip_revisions r LEFT JOIN users u ON u.id = r.created_by
      WHERE r.organization_id = ${orgId} AND r.clip_id = ${c.id} ORDER BY r.revision DESC`;
    const current = revisions.find((r) => r.revision === c.current_revision);
    const [src] = await sql`
      SELECT a.width, a.height, a.duration_us, a.artifacts, a.deleted_at, a.deletion_reason
      FROM projects p JOIN assets a ON a.organization_id = p.organization_id AND a.id = p.asset_id
      WHERE p.organization_id = ${orgId} AND p.id = ${c.project_id as string}`;
    return {
      ...clipView(storage, ttl, c),
      composition: current?.composition ?? null,
      history: historyOf(revisions as unknown as RevisionRow[]),
      source:
        src && !src.deleted_at
          ? { width: src.width, height: src.height, duration_us: Number(src.duration_us), proxy: src.artifacts?.proxy ? storage.downloadUrl(src.artifacts.proxy, ttl) : null }
          : null,
      source_deleted: src?.deleted_at ? { at: src.deleted_at, reason: src.deletion_reason } : null,
      revisions: revisions.map(({ composition: _, ...r }) => r),
    };
  }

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

  // ---------------------------------------------------------------- edits

  /**
   * Compare-and-swap edit. The clip row is locked, `base_revision` must equal the current revision, and the new
   * composition is validated before it becomes revision N+1. Two edits on the same base: exactly one wins, the
   * other gets 409 with the current revision. Replaying the same operation_id returns the revision it produced.
   */
  async function applyEdit(orgId: string, userId: string, clipId: string, op: EditOperation) {
    return sql.begin(async (tx) => {
      const [c] = await tx`
        SELECT c.id, c.project_id, c.current_revision, c.transcript_version_id, p.state AS project_state, a.duration_us AS asset_duration_us,
               a.deleted_at AS asset_deleted_at
        FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
        JOIN assets a ON a.organization_id = p.organization_id AND a.id = p.asset_id
        WHERE c.organization_id = ${orgId} AND c.id = ${clipId} AND c.deleted_at IS NULL AND p.deleted_at IS NULL
        FOR UPDATE OF c`;
      if (!c) throw notFound("clip");
      const opDoc = { type: op.type, payload: op.payload };

      const [prior] = await tx`
        SELECT revision, operation, base_revision FROM clip_revisions
        WHERE organization_id = ${orgId} AND clip_id = ${c.id} AND operation_id = ${op.operation_id}`;
      if (prior) {
        if (canonicalJson(prior.operation) !== canonicalJson(opDoc) || prior.base_revision !== op.base_revision)
          throw conflict("operation.id_reused", "This operation ID was already used for a different edit.");
        return { revision: prior.revision as number, replayed: true };
      }
      if (!EDITABLE_PROJECT.includes(c.project_state)) throw conflict("clip.not_editable", "This project is not in a state that allows editing.");
      if (c.asset_deleted_at) throw sourceDeleted();
      if (op.base_revision !== c.current_revision) {
        const [cur] = await tx`
          SELECT r.revision, r.operation_type, r.created_at, u.email AS created_by_email FROM clip_revisions r LEFT JOIN users u ON u.id = r.created_by
          WHERE r.organization_id = ${orgId} AND r.clip_id = ${c.id} AND r.revision = ${c.current_revision}`;
        throw conflict("revision.conflict", "This clip changed since you loaded it. Reload to see the latest version, then reapply your edit.", {
          current_revision: c.current_revision,
          base_revision: op.base_revision,
          current_operation_type: cur?.operation_type ?? null,
          current_created_by: cur?.created_by_email ?? null,
          current_created_at: cur?.created_at ?? null,
        });
      }

      const [currentRow] = await tx`
        SELECT composition FROM clip_revisions WHERE organization_id = ${orgId} AND clip_id = ${c.id} AND revision = ${c.current_revision}`;
      const current = currentRow!.composition as Composition;
      let next: Composition;
      let restoredFrom: number | null = null;
      try {
        if (op.type === "revision.restore" || op.type === "revision.undo" || op.type === "revision.redo") {
          if (op.type === "revision.restore") restoredFrom = (op.payload as { revision: number }).revision;
          else {
            const steps = await tx<RevisionRow[]>`
              SELECT revision, operation_type, restored_from FROM clip_revisions WHERE organization_id = ${orgId} AND clip_id = ${c.id}`;
            const h = replayHistory(steps);
            restoredFrom = op.type === "revision.undo" ? h.undo : h.redo;
            if (restoredFrom === null)
              throw conflict(op.type === "revision.undo" ? "history.nothing_to_undo" : "history.nothing_to_redo", `Nothing to ${op.type.slice(9)}.`);
          }
          const [old] = await tx`
            SELECT composition FROM clip_revisions WHERE organization_id = ${orgId} AND clip_id = ${c.id} AND revision = ${restoredFrom}`;
          if (!old) throw invalid("revision.not_found", `Revision ${restoredFrom} does not exist.`);
          if (restoredFrom >= c.current_revision) throw invalid("revision.not_found", "Only an earlier revision can be restored.");
          next = restoreRevision(current, old.composition as Composition);
        } else {
          let knownWordIds: Set<string> | undefined;
          if (op.type === "caption.replace_text") {
            const [t] = await tx`SELECT words_object_key FROM transcript_versions WHERE organization_id = ${orgId} AND id = ${c.transcript_version_id}`;
            const words = t ? JSON.parse(await readFile(storage.objectPath(t.words_object_key), "utf8")).words : [];
            knownWordIds = new Set(words.map((w: { id: string }) => w.id));
          }
          next = applyOperation(current, op, { assetDurationUs: Number(c.asset_duration_us), knownWordIds });
        }
      } catch (e) {
        if (e instanceof TimelineError) throw invalid(e.code, editMessage(e), e.details);
        throw e;
      }

      await tx`
        INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_id, operation_type, operation,
                                    base_revision, restored_from, created_by)
        VALUES (${orgId}, ${c.id}, ${next.revision}, ${tx.json(next as never)}, ${contentHash(next)}, ${op.operation_id}, ${op.type},
                ${tx.json(opDoc as never)}, ${op.base_revision}, ${restoredFrom}, ${userId})`;
      await tx`UPDATE clips SET current_revision = ${next.revision}, preview_state = 'PENDING', updated_at = now()
               WHERE organization_id = ${orgId} AND id = ${c.id}`;
      await enqueuePreview(tx, orgId, c.id, next.revision);
      await emit(tx, { orgId, topic: "clip.revised", resourceType: "project", resourceId: c.project_id,
                       payload: { clip_id: c.id, revision: next.revision, operation_type: op.type } });
      return { revision: next.revision, replayed: false };
    });
  }

  async function enqueuePreview(tx: TransactionSql, orgId: string, clipId: string, revision: number) {
    await enqueueJob(tx, { orgId, operationId: `clip.preview:${clipId}:${revision}`, type: "clip.preview", resourceId: clipId, input: { revision } });
  }

  const opBody = {
    type: "object",
    required: ["operation_id", "base_revision", "type", "payload"],
    properties: { operation_id: { type: "string" }, base_revision: { type: "integer" }, type: { type: "string" }, payload: { type: "object" } },
  } as const;

  app.post<{ Params: { id: string }; Body: EditOperation }>(
    "/v1/clips/:id/operations",
    { preHandler: requireOrg(sql, "editor"), schema: { params: idParams, body: opBody } },
    async (req) => {
      const { orgId } = req.membership!;
      if (!validateEditOperationSchema(req.body))
        throw invalid("operation.invalid", "The edit is not a valid operation.", { issues: schemaIssues(validateEditOperationSchema.errors) });
      const r = await applyEdit(orgId, req.user!.id, req.params.id, req.body);
      return { ...(await loadClip(orgId, req.params.id)), applied_revision: r.revision, replayed: r.replayed };
    },
  );

  // Restore a prior composition as a new revision (spec: POST /v1/clips/:id/restore).
  app.post<{ Params: { id: string }; Body: { operation_id: string; base_revision: number; revision: number } }>(
    "/v1/clips/:id/restore",
    {
      preHandler: requireOrg(sql, "editor"),
      schema: {
        params: idParams,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["operation_id", "base_revision", "revision"],
          properties: { operation_id: { type: "string" }, base_revision: { type: "integer", minimum: 1 }, revision: { type: "integer", minimum: 1 } },
        },
      },
    },
    async (req) => {
      const { orgId } = req.membership!;
      const op = { operation_id: req.body.operation_id, base_revision: req.body.base_revision, type: "revision.restore", payload: { revision: req.body.revision } } as EditOperation;
      if (!validateEditOperationSchema(op)) throw invalid("operation.invalid", "The restore request is not valid.", { issues: schemaIssues(validateEditOperationSchema.errors) });
      const r = await applyEdit(orgId, req.user!.id, req.params.id, op);
      return { ...(await loadClip(orgId, req.params.id)), applied_revision: r.revision, replayed: r.replayed };
    },
  );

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
            SELECT c.id, c.current_revision, a.deleted_at AS asset_deleted_at
            FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
            JOIN assets a ON a.organization_id = p.organization_id AND a.id = p.asset_id
            WHERE c.organization_id = ${orgId} AND c.id = ${req.params.id} AND c.deleted_at IS NULL AND p.deleted_at IS NULL FOR SHARE OF c`;
          if (!c) throw notFound("clip");
          if (c.asset_deleted_at) throw sourceDeleted();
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
    const allow = await mayDownload(orgId, req.membership!.role);
    return { items: rows.map((e) => exportView(storage, ttl, e, allow)) };
  });

  // Workspace export history (/app/exports): newest first, keyset cursor, live projects/clips only.
  app.get<{ Querystring: { cursor?: string; limit?: string } }>("/v1/exports", { preHandler: requireOrg(sql) }, async (req) => {
    const { orgId } = req.membership!;
    const limit = pageLimit(req.query.limit);
    const cur = decodeCursor(req.query.cursor);
    const rows = await sql.unsafe<(ExportRow & { clip_title: string; project_id: string; project_title: string; cursor_t: string })[]>(
      `SELECT ${EXPORT_COLS.split(",").map((c) => "e." + c.trim()).join(", ")}, c.title AS clip_title, p.id AS project_id, p.title AS project_title,
              e.created_at::text AS cursor_t
       FROM exports e JOIN clips c ON c.organization_id = e.organization_id AND c.id = e.clip_id
       JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
       WHERE e.organization_id = $1 AND e.deleted_at IS NULL AND c.deleted_at IS NULL AND p.deleted_at IS NULL
         AND ($2::timestamptz IS NULL OR (e.created_at, e.id) < ($2::timestamptz, $3::uuid))
       ORDER BY e.created_at DESC, e.id DESC LIMIT $4`,
      [orgId, cur?.t ?? null, cur?.id ?? null, limit + 1],
    );
    const allow = await mayDownload(orgId, req.membership!.role);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(({ clip_title, project_id, project_title, cursor_t: _t, ...e }) => ({
        ...exportView(storage, ttl, e as ExportRow, allow),
        clip_title,
        project_id,
        project_title,
      })),
      next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null,
    };
  });

  app.get<{ Params: { id: string } }>("/v1/exports/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [e] = await sql.unsafe<ExportRow[]>(`SELECT ${EXPORT_COLS} FROM exports WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`, [
      orgId,
      req.params.id,
    ]);
    if (!e) throw notFound("export");
    return exportView(storage, ttl, e, await mayDownload(orgId, req.membership!.role));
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

/** User-facing wording for edit validation failures (codes stay machine-readable). */
function editMessage(e: TimelineError): string {
  const m: Record<string, string> = {
    "timeline.empty": "That edit would remove everything from the clip. Keep at least one part.",
    "span.invalid_interval": "The end of a segment must come after its start.",
    "span.out_of_bounds": "That goes past the end of the source video.",
    "span.not_found": "That segment no longer exists. Reload the clip.",
    "reorder.not_permutation": "The new order must contain every current segment exactly once.",
    "crop.keyframe_outside_span": "The crop position must be inside its segment.",
    "caption.unknown_word": "That word is not part of this clip's transcript.",
    "interval.empty": "Select a range to remove.",
    "operation.produces_invalid": "That edit would make the clip invalid.",
  };
  return m[e.code] ?? e.message;
}

const sourceDeleted = () =>
  conflict("source.deleted", "The source video for this clip was deleted, so it can no longer be edited or exported. Existing exports stay downloadable.");
