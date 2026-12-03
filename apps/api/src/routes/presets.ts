import type { FastifyInstance } from "fastify";
import type { Sql, TransactionSql } from "postgres";
import type { Deps } from "../app.js";
import { requireOrg } from "../auth.js";
import { conflict, invalid, notFound } from "../errors.js";
import { idempotencyKey, withIdempotency } from "../idempotency.js";
import { RECIPE_SCHEMA } from "./projects.js";

/**
 * Recipes (processing presets) and Brand Kits (caption styles) share one model: a named series of immutable versions.
 * "Editing" creates version N+1 (compare-and-swap on the latest version); archiving hides the series from pickers.
 * Projects reference the exact version row and keep a snapshot, so no preset change ever alters an existing project,
 * clip or export (spec §11, M6 gate).
 */

const HEX = { type: "string", pattern: "^#[0-9A-Fa-f]{6}$" } as const;
/** Fonts that the renderer bundles (assets/fonts, workers/media/ulixes_media/fonts.py). Brand fonts beyond these need licensed uploads (not built). */
export const FONT_BUNDLES = ["default-sans"] as const;

export const BRAND_STYLE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["captions_enabled", "caption"],
  properties: {
    captions_enabled: { type: "boolean" },
    caption: {
      type: "object",
      additionalProperties: false,
      required: ["font_asset_id", "font_size_px", "fill", "outline", "safe_margin_x_px", "safe_margin_y_px"],
      properties: {
        font_asset_id: { enum: FONT_BUNDLES },
        font_size_px: { type: "integer", minimum: 12, maximum: 300 },
        fill: HEX,
        outline: HEX,
        safe_margin_x_px: { type: "integer", minimum: 0, maximum: 1000 },
        safe_margin_y_px: { type: "integer", minimum: 0, maximum: 1000 },
      },
    },
  },
} as const;

interface Kind {
  path: string;
  table: "recipes" | "brand_kits";
  field: "params" | "style";
  schema: object;
  noun: string;
  check?: (v: Record<string, unknown>) => void;
}

const KINDS: Kind[] = [
  {
    path: "/v1/recipes",
    table: "recipes",
    field: "params",
    schema: RECIPE_SCHEMA,
    noun: "recipe",
    check: (p) => {
      if ((p.clip_min_s as number) > (p.clip_max_s as number)) throw invalid("recipe.duration_range", "Minimum clip length must not exceed maximum.");
    },
  },
  { path: "/v1/brand-kits", table: "brand_kits", field: "style", schema: BRAND_STYLE_SCHEMA, noun: "brand kit" },
];

const idParams = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } } as const;
const name = { type: "string", minLength: 1, maxLength: 80 } as const;

/** Latest version of a live series, by any version id of it. Used by project creation too. */
export async function loadPresetVersion(sql: Sql | TransactionSql, table: Kind["table"], orgId: string, id: string) {
  const [row] = await sql.unsafe(
    `SELECT id, series_id, name, version, ${table === "recipes" ? "params" : "style"} AS body, created_at, deleted_at
     FROM ${table} WHERE organization_id = $1 AND id = $2`,
    [orgId, id],
  );
  return row as { id: string; series_id: string; name: string; version: number; body: Record<string, unknown>; deleted_at: Date | null } | undefined;
}

export async function presetRoutes(app: FastifyInstance, { sql }: Deps) {
  for (const k of KINDS) {
    const cols = `t.id, t.series_id, t.name, t.version, t.${k.field}, t.created_at, u.email AS created_by_email`;

    app.get<{ Querystring: { archived?: string } }>(k.path, { preHandler: requireOrg(sql) }, async (req) => {
      const archived = req.query.archived === "true";
      const rows = await sql.unsafe(
        `SELECT * FROM (
           SELECT DISTINCT ON (t.series_id) ${cols}, (t.deleted_at IS NOT NULL) AS archived,
                  count(*) OVER (PARTITION BY t.series_id) AS version_count
           FROM ${k.table} t LEFT JOIN users u ON u.id = t.created_by
           WHERE t.organization_id = $1 ORDER BY t.series_id, t.version DESC) latest
         WHERE archived = $2 ORDER BY lower(name), series_id`,
        [req.membership!.orgId, archived],
      );
      return { items: rows.map((r) => ({ ...r, version_count: Number(r.version_count) })) };
    });

    app.get<{ Params: { id: string } }>(`${k.path}/:id`, { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
      const { orgId } = req.membership!;
      const v = await loadPresetVersion(sql, k.table, orgId, req.params.id);
      if (!v) throw notFound(k.noun);
      const versions = await sql.unsafe(
        `SELECT ${cols}, (t.deleted_at IS NOT NULL) AS archived FROM ${k.table} t LEFT JOIN users u ON u.id = t.created_by
         WHERE t.organization_id = $1 AND t.series_id = $2 ORDER BY t.version DESC`,
        [orgId, v.series_id],
      );
      const used = await sql.unsafe(
        `SELECT count(*)::int AS n FROM projects WHERE organization_id = $1 AND deleted_at IS NULL
           AND ${k.table === "recipes" ? "recipe_id" : "brand_kit_id"} IN (SELECT id FROM ${k.table} WHERE organization_id = $1 AND series_id = $2)`,
        [orgId, v.series_id],
      );
      return { ...versions.find((x) => x.id === v.id), latest: versions[0], versions, project_count: used[0]!.n };
    });

    app.post<{ Body: { name: string } & Record<string, unknown> }>(
      k.path,
      {
        preHandler: requireOrg(sql, "editor"),
        schema: { body: { type: "object", additionalProperties: false, required: ["name", k.field], properties: { name, [k.field]: k.schema } } },
      },
      async (req, reply) => {
        const { orgId } = req.membership!;
        const body = req.body[k.field] as Record<string, unknown>;
        k.check?.(body);
        const r = await withIdempotency(
          sql,
          { orgId, actorId: req.user!.id, operation: `${k.table}.create`, key: idempotencyKey(req), body: req.body, status: 201 },
          async (tx) => {
            const [row] = await tx.unsafe(
              `INSERT INTO ${k.table} (organization_id, name, version, ${k.field}, created_by) VALUES ($1, $2, 1, $3::text::jsonb, $4)
               RETURNING id, series_id, name, version, ${k.field}, created_at`,
              [orgId, req.body.name.trim(), JSON.stringify(body), req.user!.id],
            );
            await audit(tx, orgId, req.user!.id, `${k.table}.create`, row!.id, { name: row!.name, version: 1 });
            return row!;
          },
        );
        return reply.status(r.status).send(r.body);
      },
    );

    // New version of a series. base_version must be the latest (compare-and-swap) so two editors cannot silently
    // overwrite each other; a stale base returns 409 with the current version.
    app.post<{ Params: { id: string }; Body: { name?: string; base_version: number } & Record<string, unknown> }>(
      `${k.path}/:id/versions`,
      {
        preHandler: requireOrg(sql, "editor"),
        schema: {
          params: idParams,
          body: {
            type: "object",
            additionalProperties: false,
            required: ["base_version", k.field],
            properties: { name, base_version: { type: "integer", minimum: 1 }, [k.field]: k.schema },
          },
        },
      },
      async (req, reply) => {
        const { orgId } = req.membership!;
        const body = req.body[k.field] as Record<string, unknown>;
        k.check?.(body);
        const r = await withIdempotency(
          sql,
          { orgId, actorId: req.user!.id, operation: `${k.table}.version`, key: idempotencyKey(req), body: { id: req.params.id, ...req.body }, status: 201 },
          async (tx) => {
            const v = await loadPresetVersion(tx, k.table, orgId, req.params.id);
            if (!v) throw notFound(k.noun);
            const [latest] = await tx.unsafe(
              `SELECT id, name, version, deleted_at FROM ${k.table} WHERE organization_id = $1 AND series_id = $2 ORDER BY version DESC LIMIT 1 FOR UPDATE`,
              [orgId, v.series_id],
            );
            if (latest!.deleted_at) throw conflict(`${k.table}.archived`, `This ${k.noun} is archived; restore it before changing it.`);
            if (latest!.version !== req.body.base_version)
              throw conflict(`${k.table}.version_conflict`, `This ${k.noun} was changed meanwhile (now version ${latest!.version}).`, { current_version: latest!.version });
            const [row] = await tx.unsafe(
              `INSERT INTO ${k.table} (organization_id, series_id, name, version, ${k.field}, created_by) VALUES ($1, $2, $3, $4, $5::text::jsonb, $6)
               RETURNING id, series_id, name, version, ${k.field}, created_at`,
              [orgId, v.series_id, req.body.name?.trim() || latest!.name, latest!.version + 1, JSON.stringify(body), req.user!.id],
            );
            await audit(tx, orgId, req.user!.id, `${k.table}.version`, row!.id, { name: row!.name, version: row!.version });
            return row!;
          },
        );
        return reply.status(r.status).send(r.body);
      },
    );

    // Archive / restore the whole series. Projects that used it keep their snapshot and version reference.
    for (const [suffix, archive] of [["archive", true], ["restore", false]] as const) {
      app.post<{ Params: { id: string } }>(
        `${k.path}/:id/${suffix}`,
        { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } },
        async (req) => {
          const { orgId } = req.membership!;
          await sql.begin(async (tx) => {
            const v = await loadPresetVersion(tx, k.table, orgId, req.params.id);
            if (!v) throw notFound(k.noun);
            await tx.unsafe(`UPDATE ${k.table} SET deleted_at = ${archive ? "now()" : "NULL"} WHERE organization_id = $1 AND series_id = $2`, [orgId, v.series_id]);
            await audit(tx, orgId, req.user!.id, `${k.table}.${suffix}`, v.id, { name: v.name });
          });
          return { ok: true, archived: archive };
        },
      );
    }
  }
}

async function audit(tx: TransactionSql, orgId: string, actor: string, action: string, id: string, context: object) {
  await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
           VALUES (${orgId}, ${actor}, ${action}, ${action.split(".")[0]!}, ${id}, ${tx.json(context as never)})`;
}
