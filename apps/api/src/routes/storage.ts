/**
 * Signed-URL endpoints for every storage driver: the API streams bytes to and from the backend (local files or S3).
 * Authorization happened when the URL was issued (tenant + role checked); these routes only verify the HMAC
 * signature and expiry.
 * Already-issued URLs stay valid until expiry (documented spec behaviour); revocation of
 * deleted media is enforced here by re-checking the asset's deleted_at before serving.
 */
import type { FastifyInstance } from "fastify";
import type { Deps } from "../app.js";
import { AppError, notFound } from "../errors.js";
import { ObjectMissingError, PartSizeError, PENDING_UPLOAD, type UploadRef } from "../storage.js";
import { partSize } from "./uploads.js";

const MIME_BY_SUFFIX: Record<string, string> = { ".mp4": "video/mp4", ".jpg": "image/jpeg", ".json": "application/json", ".srt": "application/x-subrip", ".vtt": "text/vtt" };

export async function storageRoutes(app: FastifyInstance, { sql, storage }: Deps) {
  // Raw request bodies for part uploads (no JSON parsing, no buffering).
  app.addContentTypeParser("*", (_req, payload, done) => done(null, payload));

  const read = async (key: string, range?: { start: number; end: number }) => {
    try {
      return await storage.readStream(key, range);
    } catch (e) {
      if (e instanceof ObjectMissingError) throw notFound("object");
      throw e;
    }
  };
  const denied = () => new AppError(403, "storage.signature_invalid", "This link is invalid or has expired.");

  app.put<{ Params: { session: string; n: string }; Querystring: { exp?: string; sig?: string } }>(
    "/storage/parts/:session/:n",
    { bodyLimit: 1024 ** 3 },
    async (req, reply) => {
      const path = `/storage/parts/${req.params.session}/${req.params.n}`;
      if (!storage.verify("PUT", path, req.query.exp, req.query.sig)) throw denied();
      const n = Number(req.params.n);
      const [s] = await sql`
        SELECT u.organization_id, u.id, u.status, u.expected_size, u.part_size, u.part_count, u.storage_upload_id, a.object_key, a.deleted_at
        FROM upload_sessions u JOIN assets a ON a.organization_id = u.organization_id AND a.id = u.asset_id
        WHERE u.id = ${req.params.session}`;
      if (!s || s.deleted_at) throw notFound("upload");
      if (s.status !== "OPEN") throw new AppError(409, "upload.not_open", `Upload is ${s.status}.`);
      if (!Number.isInteger(n) || n < 1 || n > s.part_count) throw new AppError(422, "upload.part_out_of_range", "Part number out of range.");
      // The backend's multipart upload is created by the first part that arrives. Parts can arrive in parallel:
      // exactly one creation is recorded and any other is aborted.
      let uploadId: string = s.storage_upload_id;
      if (uploadId === PENDING_UPLOAD) {
        const mine = await storage.beginMultipart(s.object_key);
        const [won] = await sql`UPDATE upload_sessions SET storage_upload_id = ${mine}, updated_at = now()
                                WHERE id = ${s.id} AND storage_upload_id = ${PENDING_UPLOAD} RETURNING storage_upload_id`;
        if (won) uploadId = mine;
        else {
          await storage.discardMultipart({ sessionId: s.id, key: s.object_key, uploadId: mine });
          const [cur] = await sql`SELECT storage_upload_id FROM upload_sessions WHERE id = ${s.id}`;
          uploadId = cur!.storage_upload_id;
        }
      }
      const ref: UploadRef = { sessionId: s.id, key: s.object_key, uploadId };
      let info;
      try {
        info = await storage.writePart(ref, n, req.raw, partSize(s as never, n));
      } catch (e) {
        if (e instanceof PartSizeError) throw new AppError(422, "upload.part_size", e.message);
        throw new AppError(503, "upload.part_interrupted", "The part transfer was interrupted. Retry this part.", {}, true);
      }
      // Record the verified part (replacing an earlier attempt of the same part number).
      await sql`
        UPDATE upload_sessions
        SET parts = (SELECT coalesce(jsonb_agg(p), '[]'::jsonb) FROM jsonb_array_elements(parts) p WHERE (p->>'n')::int <> ${n})
                    || ${sql.json([{ n: info.n, size: info.size, sha256: info.sha256 }])}, updated_at = now()
        WHERE id = ${s.id} AND status = 'OPEN'`;
      reply.header("etag", `"${info.sha256}"`);
      return { n: info.n, size: info.size, sha256: info.sha256 };
    },
  );

  app.get<{ Params: { "*": string }; Querystring: { exp?: string; sig?: string; name?: string } }>("/storage/objects/*", async (req, reply) => {
    const key = req.params["*"];
    if (!storage.verify("GET", `/storage/objects/${key}`, req.query.exp, req.query.sig)) throw denied();
    // keys look like orgs/<org>/{assets|clips|exports}/<id>/...; refuse media whose owner was deleted
    const m = /^orgs\/([0-9a-f-]{36})\/(assets|clips|exports)\/([0-9a-f-]{36})\//.exec(key);
    if (!m) throw notFound("object");
    const [org, kind, id] = [m[1]!, m[2]!, m[3]!];
    const [live] =
      kind === "assets"
        ? await sql`SELECT 1 FROM assets WHERE organization_id = ${org} AND id = ${id} AND deleted_at IS NULL`
        : kind === "clips"
          ? await sql`SELECT 1 FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
                      WHERE c.organization_id = ${org} AND c.id = ${id} AND c.deleted_at IS NULL AND p.deleted_at IS NULL`
          : await sql`SELECT 1 FROM exports e JOIN clips c ON c.organization_id = e.organization_id AND c.id = e.clip_id
                      JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
                      WHERE e.organization_id = ${org} AND e.id = ${id} AND e.deleted_at IS NULL AND e.state = 'READY'
                        AND c.deleted_at IS NULL AND p.deleted_at IS NULL`;
    if (!live) throw notFound("object");
    const st = await storage.statObject(key);
    if (!st) throw notFound("object");

    const suffix = key.slice(key.lastIndexOf("."));
    reply.header("content-type", MIME_BY_SUFFIX[suffix] ?? "application/octet-stream");
    reply.header("accept-ranges", "bytes");
    reply.header("cache-control", "private, max-age=300");
    reply.header("x-content-type-options", "nosniff");
    if (req.query.name) reply.header("content-disposition", `attachment; filename="${req.query.name.replace(/[^\w.\- ]/g, "_")}"`);

    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
      start = Math.max(0, start);
      end = Math.min(end, st.size - 1);
      if (start > end) return reply.status(416).header("content-range", `bytes */${st.size}`).send();
      reply.status(206).header("content-range", `bytes ${start}-${end}/${st.size}`).header("content-length", end - start + 1);
      return reply.send(await read(key, { start, end }));
    }
    reply.header("content-length", st.size);
    return reply.send(await read(key));
  });
}
