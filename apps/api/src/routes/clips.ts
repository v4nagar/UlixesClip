import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { requireOrg } from "../auth.js";
import { notFound } from "../errors.js";

const uuid = { type: "string", pattern: "^[0-9a-f-]{36}$" } as const;
const idParams = { type: "object", properties: { id: uuid } } as const;

type ClipRow = Record<string, unknown> & { id: string; score: string | null; current_revision: number };
const clipView = (c: ClipRow) => ({ ...c, score: c.score === null ? null : Number(c.score) });

export async function clipRoutes(app: FastifyInstance, { sql, storage }: Deps) {
  // Suggestions for a project, best first.
  app.get<{ Params: { id: string } }>("/v1/projects/:id/clips", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [p] = await sql`SELECT id FROM projects WHERE organization_id = ${orgId} AND id = ${req.params.id} AND deleted_at IS NULL`;
    if (!p) throw notFound("project");
    const rows = await sql<ClipRow[]>`
      SELECT id, title, rank, score, score_method, explanation, source_start_us, source_end_us, score_details,
             current_revision, preview_state, transcript_version_id, created_at, updated_at
      FROM clips WHERE organization_id = ${orgId} AND project_id = ${p.id} AND deleted_at IS NULL
      ORDER BY rank`;
    return { items: rows.map(clipView) };
  });

  // One clip with its current composition and revision history (newest first).
  app.get<{ Params: { id: string } }>("/v1/clips/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    const [c] = await sql<ClipRow[]>`
      SELECT c.id, c.project_id, c.title, c.rank, c.score, c.score_method, c.explanation, c.source_start_us, c.source_end_us,
             c.score_details, c.current_revision, c.preview_state, c.transcript_version_id, c.created_at, c.updated_at
      FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
      WHERE c.organization_id = ${orgId} AND c.id = ${req.params.id} AND c.deleted_at IS NULL AND p.deleted_at IS NULL`;
    if (!c) throw notFound("clip");
    const revisions = await sql`
      SELECT revision, composition, content_hash, operation_type, created_by, created_at
      FROM clip_revisions WHERE organization_id = ${orgId} AND clip_id = ${c.id} ORDER BY revision DESC`;
    const current = revisions.find((r) => r.revision === c.current_revision);
    return { ...clipView(c), composition: current?.composition ?? null, revisions: revisions.map(({ composition: _, ...r }) => r) };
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
}
