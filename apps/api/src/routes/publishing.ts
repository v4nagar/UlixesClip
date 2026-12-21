import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { TransactionSql } from "postgres";
import type { Deps } from "../app.js";
import { requireOrg } from "../auth.js";
import { AppError, conflict, forbidden, invalid, notFound } from "../errors.js";
import { cancelPendingJobs, enqueueJob } from "../events.js";
import { idempotencyKey, withIdempotency } from "../idempotency.js";
import { decodeCursor, encodeCursor, pageLimit } from "../pagination.js";
import { openTokens, sealTokens } from "../integrations/accounts.js";
import { ProviderError } from "../integrations/stripe.js";
import { localToUtc } from "../integrations/time.js";
import { GoogleClient, pkcePair, YOUTUBE_SCOPES } from "../integrations/youtube.js";

/**
 * Social publishing (spec §12): one provider, YouTube. Real OAuth consent with PKCE, sealed tokens, explicit approval,
 * scheduled UTC instant + original IANA zone, and a state machine executed by the integrations worker
 * (src/integrations/publisher.ts). Deleting projects or exports here never deletes a published YouTube video.
 *
 * DRAFT → APPROVED → SCHEDULED → UPLOADING → PLATFORM_PROCESSING → PUBLISHED
 * exceptions: NEEDS_REAUTH, RETRY_WAIT, FAILED, CANCELED, UNKNOWN_EXTERNAL_RESULT
 */
const uuid = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } as const;
const idParams = { type: "object", required: ["id"], properties: { id: uuid } } as const;
const PRIVACY = ["private", "unlisted", "public"] as const;

const TASK_COLS = `t.id, t.asset_id, t.export_id, t.clip_id, t.revision, t.account_id, t.metadata, t.state, t.approved_by, t.approved_at, t.scheduled_at,
  t.timezone, t.scheduled_local, t.upload_bytes, t.upload_acked, t.external_id, t.external_url, t.last_error, t.published_at, t.created_by,
  t.created_at, t.updated_at, a.display_name AS account_name, a.status AS account_status, COALESCE(c.title, m.original_filename) AS clip_title`;

function requirePublisher(req: FastifyRequest) {
  if (!req.membership!.canPublish) throw forbidden("Publishing needs an owner or admin, or an editor with publishing permission.");
}

async function lockTask(tx: TransactionSql, orgId: string, id: string) {
  const [t] = await tx`SELECT * FROM publish_tasks WHERE organization_id = ${orgId} AND id = ${id} FOR UPDATE`;
  if (!t) throw notFound("publish task");
  return t as { asset_id: string | null; id: string; state: string; account_id: string; external_id: string | null; scheduled_at: Date | null; final_chunk_sent: boolean };
}

async function audit(tx: TransactionSql, orgId: string, actor: string, action: string, id: string, context: object = {}) {
  await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
           VALUES (${orgId}, ${actor}, ${action}, 'publish_task', ${id}, ${tx.json(context as never)})`;
}

export async function publishingRoutes(app: FastifyInstance, { sql, cfg }: Deps) {
  const google = new GoogleClient(cfg.google);
  const configured = () => google.configured && !!cfg.tokenKey;

  app.get("/v1/publishing", { preHandler: requireOrg(sql) }, async (req) => {
    const accounts = await sql`
      SELECT id, provider, external_account_id, display_name, scopes, status, created_at, updated_at, disconnected_at
      FROM social_accounts WHERE organization_id = ${req.membership!.orgId} ORDER BY created_at`;
    // Due publish jobs nobody has claimed for over a minute: the integrations worker (`pnpm dev:integrations`) is not running.
    const [q] = await sql<{ overdue: number; oldest: Date | null }[]>`
      SELECT count(*)::int AS overdue, min(run_after) AS oldest FROM jobs
      WHERE organization_id = ${req.membership!.orgId} AND type = 'publish.upload' AND state IN ('QUEUED','RETRY_WAIT')
        AND run_after < now() - interval '60 seconds'`;
    return {
      worker: { overdue_posts: q?.overdue ?? 0, oldest_due_at: q?.oldest ?? null },
      configured: configured(),
      missing: [!cfg.google.clientId && "GOOGLE_CLIENT_ID", !cfg.google.clientSecret && "GOOGLE_CLIENT_SECRET", !cfg.tokenKey && "TOKEN_ENCRYPTION_KEY"].filter(Boolean),
      provider: "youtube",
      scopes: YOUTUBE_SCOPES,
      can_publish: req.membership!.canPublish,
      accounts,
    };
  });

  // ---------------------------------------------------------------- OAuth connection
  app.post("/v1/social/youtube/connect", { preHandler: requireOrg(sql, "editor") }, async (req) => {
    requirePublisher(req);
    if (!configured()) throw new AppError(503, "publishing.not_configured", "YouTube publishing is not configured for this deployment.");
    const state = randomBytes(24).toString("base64url");
    const { verifier, challenge } = pkcePair();
    await sql`DELETE FROM oauth_states WHERE expires_at < now() - interval '1 day'`;
    await sql`INSERT INTO oauth_states (state, organization_id, user_id, provider, code_verifier, expires_at)
              VALUES (${state}, ${req.membership!.orgId}, ${req.user!.id}, 'youtube', ${verifier}, now() + interval '10 minutes')`;
    return { url: google.authorizationUrl(state, challenge) };
  });

  // Browser navigation back from Google. Authenticated by the session cookie AND the single-use state bound to that user.
  app.get<{ Querystring: { state?: string; code?: string; error?: string } }>("/v1/social/youtube/callback", async (req, reply) => {
    const back = (q: string) => reply.redirect(`${cfg.appOrigin}/app/publishing?${q}`, 303);
    const { state, code, error } = req.query;
    if (!req.user) return back("connect=signed_out");
    if (!state) return back("connect=invalid");
    const [s] = await sql<{ organization_id: string; user_id: string; code_verifier: string }[]>`
      UPDATE oauth_states SET used_at = now()
      WHERE state = ${state} AND provider = 'youtube' AND used_at IS NULL AND expires_at > now()
      RETURNING organization_id, user_id, code_verifier`;
    if (!s || s.user_id !== req.user.id) return back("connect=invalid");
    if (error || !code) return back(`connect=${error === "access_denied" ? "denied" : "failed"}`);
    const [m] = await sql<{ role: string; can_publish: boolean }[]>`
      SELECT role, can_publish FROM memberships WHERE organization_id = ${s.organization_id} AND user_id = ${req.user.id}`;
    if (!m || !(m.role === "owner" || m.role === "admin" || (m.role === "editor" && m.can_publish))) return back("connect=forbidden");
    try {
      const tokens = await google.exchangeCode(code, s.code_verifier);
      const granted = tokens.scope.split(" ");
      if (!YOUTUBE_SCOPES.every((x) => granted.includes(x))) return back("connect=missing_scopes");
      const ch = await google.myChannel(tokens.access_token);
      await sql.begin(async (tx) => {
        const [acct] = await tx<{ id: string }[]>`
          INSERT INTO social_accounts (organization_id, provider, external_account_id, display_name, scopes, token_ciphertext, token_key_id, access_expires_at, status, connected_by)
          VALUES (${s.organization_id}, 'youtube', ${ch.id}, ${ch.title}, ${granted}, 'pending', ${cfg.tokenKey!.id}, ${new Date(tokens.expires_at)}, 'connected', ${req.user!.id})
          ON CONFLICT (organization_id, provider, external_account_id) DO UPDATE SET display_name = EXCLUDED.display_name, scopes = EXCLUDED.scopes,
            status = 'connected', access_expires_at = EXCLUDED.access_expires_at, connected_by = EXCLUDED.connected_by, disconnected_at = NULL, updated_at = now()
          RETURNING id`;
        // The AAD binds the sealed tokens to this row, so seal after the id is known.
        await tx`UPDATE social_accounts SET token_ciphertext = ${sealTokens(cfg.tokenKey!, s.organization_id, acct!.id, tokens)}
                 WHERE organization_id = ${s.organization_id} AND id = ${acct!.id}`;
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
                 VALUES (${s.organization_id}, ${req.user!.id}, 'social.connect', 'social_account', ${acct!.id}, ${tx.json({ provider: "youtube", channel: ch.id })})`;
      });
      return back("connect=ok");
    } catch (e) {
      req.log.warn({ code: e instanceof ProviderError ? e.code : "error" }, "youtube connect failed");
      return back(`connect=${e instanceof ProviderError && e.code === "youtube.no_channel" ? "no_channel" : "failed"}`);
    }
  });

  app.post<{ Params: { id: string } }>(
    "/v1/social/accounts/:id/disconnect",
    { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } },
    async (req) => {
      requirePublisher(req);
      const { orgId } = req.membership!;
      const [a] = await sql<{ id: string; token_ciphertext: string | null; status: string }[]>`
        SELECT id, token_ciphertext, status FROM social_accounts WHERE organization_id = ${orgId} AND id = ${req.params.id}`;
      if (!a) throw notFound("account");
      let revoked: "revoked" | "not_needed" | "failed" = "not_needed";
      if (a.token_ciphertext && cfg.tokenKey) {
        try {
          await google.revoke(openTokens(cfg.tokenKey, orgId, a.id, a.token_ciphertext).refresh_token);
          revoked = "revoked";
        } catch {
          revoked = "failed"; // still delete our copy; the user can also revoke at myaccount.google.com/permissions
        }
      }
      await sql.begin(async (tx) => {
        await tx`UPDATE social_accounts SET status = 'disconnected', token_ciphertext = NULL, token_key_id = NULL, access_expires_at = NULL,
                   disconnected_at = now(), updated_at = now() WHERE organization_id = ${orgId} AND id = ${a.id}`;
        // Work not yet uploading cannot run without the account.
        const moved = await tx<{ id: string }[]>`
          UPDATE publish_tasks SET state = 'NEEDS_REAUTH', updated_at = now()
          WHERE organization_id = ${orgId} AND account_id = ${a.id} AND state IN ('SCHEDULED','RETRY_WAIT') RETURNING id`;
        for (const t of moved) await cancelPendingJobs(tx, orgId, t.id);
        await tx`INSERT INTO audit_events (organization_id, actor_id, action, resource_type, resource_id, context)
                 VALUES (${orgId}, ${req.user!.id}, 'social.disconnect', 'social_account', ${a.id}, ${tx.json({ revoked })})`;
      });
      return { ok: true, revoked };
    },
  );

  // ---------------------------------------------------------------- publish tasks
  app.get<{ Querystring: { cursor?: string; limit?: string } }>("/v1/publish-tasks", { preHandler: requireOrg(sql) }, async (req) => {
    const { orgId } = req.membership!;
    const limit = pageLimit(req.query.limit);
    const cur = decodeCursor(req.query.cursor);
    const rows = await sql.unsafe(
      `SELECT ${TASK_COLS}, t.created_at::text AS cursor_t FROM publish_tasks t
       JOIN social_accounts a ON a.organization_id = t.organization_id AND a.id = t.account_id
       LEFT JOIN assets m ON m.organization_id = t.organization_id AND m.id = t.asset_id
       LEFT JOIN clips c ON c.organization_id = t.organization_id AND c.id = t.clip_id
       WHERE t.organization_id = $1 AND ($2::timestamptz IS NULL OR (t.created_at, t.id) < ($2::timestamptz, $3::uuid))
       ORDER BY t.created_at DESC, t.id DESC LIMIT $4`,
      [orgId, cur?.t ?? null, cur?.id ?? null, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(({ cursor_t: _c, ...t }) => t),
      next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null,
    };
  });

  app.get<{ Params: { id: string } }>("/v1/publish-tasks/:id", { preHandler: requireOrg(sql), schema: { params: idParams } }, async (req) => {
    const [t] = await sql.unsafe(
      `SELECT ${TASK_COLS} FROM publish_tasks t
       JOIN social_accounts a ON a.organization_id = t.organization_id AND a.id = t.account_id
       LEFT JOIN assets m ON m.organization_id = t.organization_id AND m.id = t.asset_id
       LEFT JOIN clips c ON c.organization_id = t.organization_id AND c.id = t.clip_id
       WHERE t.organization_id = $1 AND t.id = $2`,
      [req.membership!.orgId, req.params.id],
    );
    if (!t) throw notFound("publish task");
    return t;
  });

  app.post<{ Body: { asset_id?: string; export_id?: string; account_id: string; title: string; description?: string; privacy: (typeof PRIVACY)[number] } }>(
    "/v1/publish-tasks",
    {
      preHandler: requireOrg(sql, "editor"),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["account_id", "title", "privacy"],
          properties: {
            asset_id: uuid,
            export_id: uuid,
            account_id: uuid,
            // YouTube limits (videos resource): title ≤ 100 chars, description ≤ 5000; angle brackets are not allowed.
            title: { type: "string", minLength: 1, maxLength: 100, pattern: "^[^<>]*$" },
            description: { type: "string", maxLength: 5000, pattern: "^[^<>]*$" },
            privacy: { enum: PRIVACY },
          },
        },
      },
    },
    async (req, reply) => {
      const { orgId } = req.membership!;
      const b = req.body;
      if (!!b.asset_id === !!b.export_id) throw invalid("publish.source", "Choose exactly one export or Studio video.");
      if (!b.title.trim()) throw invalid("publish.title", "Give the video a title.");
      const r = await withIdempotency(
        sql,
        { orgId, actorId: req.user!.id, operation: "publish_task.create", key: idempotencyKey(req), body: b, status: 201 },
        async (tx) => {
          const [e] = b.asset_id ? await tx`
            SELECT NULL::uuid AS id, NULL::uuid AS clip_id, NULL::int AS revision, state FROM assets
            WHERE organization_id = ${orgId} AND id = ${b.asset_id} AND deleted_at IS NULL
              AND created_by = ${req.user!.id} AND mime_type = 'video/mp4' FOR SHARE` : await tx`
            SELECT e.id, e.clip_id, e.revision, e.state FROM exports e
            JOIN clips c ON c.organization_id = e.organization_id AND c.id = e.clip_id AND c.deleted_at IS NULL
            WHERE e.organization_id = ${orgId} AND e.id = ${b.export_id!} AND e.deleted_at IS NULL`;
          if (!e) throw notFound(b.asset_id ? "video" : "export");
          if (e.state !== "READY") throw conflict("publish.export_not_ready", "Only a finished export or validated video can be published.");
          const [a] = await tx`SELECT status FROM social_accounts WHERE organization_id = ${orgId} AND id = ${b.account_id}`;
          if (!a) throw notFound("account");
          if (a.status !== "connected") throw conflict("publish.account_not_connected", "Reconnect this account first.");
          const [t] = await tx`
            INSERT INTO publish_tasks (organization_id, asset_id, export_id, clip_id, revision, account_id, metadata, state, created_by)
            VALUES (${orgId}, ${b.asset_id ?? null}, ${e.id}, ${e.clip_id}, ${e.revision}, ${b.account_id},
                    ${tx.json({ title: b.title.trim(), description: (b.description ?? "").trim(), privacy: b.privacy })}, 'DRAFT', ${req.user!.id})
            RETURNING id, state, asset_id, export_id, revision, metadata`;
          await audit(tx, orgId, req.user!.id, "publish.create", t!.id, { asset_id: b.asset_id ?? null, export_id: e.id, revision: e.revision });
          return t!;
        },
      );
      return reply.status(r.status).send(r.body);
    },
  );

  app.post<{ Params: { id: string } }>("/v1/publish-tasks/:id/approve", { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } }, async (req) => {
    requirePublisher(req);
    const { orgId } = req.membership!;
    return sql.begin(async (tx) => {
      const t = await lockTask(tx, orgId, req.params.id);
      if (t.state !== "DRAFT") throw conflict("publish.state", `Only a draft can be approved (this one is ${t.state}).`, { state: t.state });
      await tx`UPDATE publish_tasks SET state = 'APPROVED', approved_by = ${req.user!.id}, approved_at = now(), updated_at = now()
               WHERE organization_id = ${orgId} AND id = ${t.id}`;
      await audit(tx, orgId, req.user!.id, "publish.approve", t.id);
      return { id: t.id, state: "APPROVED" };
    });
  });

  app.post<{ Params: { id: string }; Body: { when: "now" } | { local: string; timezone: string; fold?: "earlier" | "later" } }>(
    "/v1/publish-tasks/:id/schedule",
    {
      preHandler: requireOrg(sql, "editor"),
      schema: {
        params: idParams,
        body: {
          oneOf: [
            { type: "object", additionalProperties: false, required: ["when"], properties: { when: { const: "now" } } },
            {
              type: "object",
              additionalProperties: false,
              required: ["local", "timezone"],
              properties: { local: { type: "string", maxLength: 16 }, timezone: { type: "string", maxLength: 64 }, fold: { enum: ["earlier", "later"] } },
            },
          ],
        },
      },
    },
    async (req) => {
      requirePublisher(req);
      const { orgId } = req.membership!;
      const b = req.body;
      let at = new Date();
      let tz: string | null = null;
      let local: string | null = null;
      if (!("when" in b)) {
        const r = localToUtc(b.local, b.timezone, b.fold);
        if (!r.ok) {
          if (r.reason === "ambiguous")
            throw invalid("schedule.ambiguous_time", "That time happens twice on this date because the clocks go back. Choose the earlier or later one.", {
              candidates: r.candidates.map((d) => d.toISOString()),
            });
          if (r.reason === "nonexistent") throw invalid("schedule.nonexistent_time", "That time does not exist on this date because the clocks go forward. Pick another time.");
          if (r.reason === "zone") throw invalid("schedule.timezone", "Unknown time zone.");
          throw invalid("schedule.format", "Use a date and time like 2026-12-24T18:30.");
        }
        if (r.utc.getTime() < Date.now() - 60_000) throw invalid("schedule.past", "Pick a time in the future.");
        if (r.utc.getTime() > Date.now() + 366 * 86_400_000) throw invalid("schedule.too_far", "Schedule at most a year ahead.");
        at = r.utc;
        tz = b.timezone;
        local = b.local;
      }
      return sql.begin(async (tx) => {
        const t = await lockTask(tx, orgId, req.params.id);
        if (t.asset_id) {
          const [video] = await tx`SELECT retention_until FROM assets WHERE organization_id = ${orgId}
            AND id = ${t.asset_id} AND deleted_at IS NULL AND state = 'READY' FOR SHARE`;
          if (!video) throw notFound("video");
          if (video.retention_until && new Date(video.retention_until) <= at)
            throw invalid("schedule.expired", "Choose a time before the Studio video expires.");
        }
        if (t.state !== "APPROVED") throw conflict("publish.state", `Approve the task before scheduling it (it is ${t.state}).`, { state: t.state });
        const [a] = await tx`SELECT status FROM social_accounts WHERE organization_id = ${orgId} AND id = ${t.account_id}`;
        if (a?.status !== "connected") throw conflict("publish.account_not_connected", "Reconnect this account first.");
        await tx`UPDATE publish_tasks SET state = 'SCHEDULED', scheduled_at = ${at}, timezone = ${tz}, scheduled_local = ${local}, updated_at = now()
                 WHERE organization_id = ${orgId} AND id = ${t.id}`;
        const job = await enqueueJob(tx, { orgId, operationId: `publish:${t.id}:${randomBytes(6).toString("hex")}`, type: "publish.upload", resourceId: t.id, input: { task_id: t.id }, maxAttempts: 5 });
        await tx`UPDATE jobs SET run_after = ${at} WHERE organization_id = ${orgId} AND id = ${job.id}`;
        await audit(tx, orgId, req.user!.id, "publish.schedule", t.id, { at: at.toISOString(), timezone: tz, local });
        return { id: t.id, state: "SCHEDULED", scheduled_at: at.toISOString(), timezone: tz, scheduled_local: local };
      });
    },
  );

  app.post<{ Params: { id: string } }>("/v1/publish-tasks/:id/cancel", { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } }, async (req) => {
    const { orgId } = req.membership!;
    return sql.begin(async (tx) => {
      const t = await lockTask(tx, orgId, req.params.id);
      if (!["DRAFT", "APPROVED", "SCHEDULED", "NEEDS_REAUTH", "RETRY_WAIT", "FAILED"].includes(t.state))
        throw conflict("publish.state", t.state === "PUBLISHED" ? "This video is already on YouTube; remove it there if needed." : `A task that is ${t.state} cannot be canceled here.`, {
          state: t.state,
        });
      if (t.state !== "DRAFT") requirePublisher(req);
      if (t.final_chunk_sent)
        throw conflict("publish.may_exist", "The whole video was already sent to YouTube, so it may exist there; let the retry finish or check the channel.", { state: t.state });
      await tx`UPDATE publish_tasks SET state = 'CANCELED', updated_at = now() WHERE organization_id = ${orgId} AND id = ${t.id}`;
      await cancelPendingJobs(tx, orgId, t.id);
      await audit(tx, orgId, req.user!.id, "publish.cancel", t.id, { from: t.state });
      return { id: t.id, state: "CANCELED" };
    });
  });

  // Retry after reconnecting or a failure, or check again on a video that is still processing on YouTube.
  app.post<{ Params: { id: string } }>("/v1/publish-tasks/:id/retry", { preHandler: requireOrg(sql, "editor"), schema: { params: idParams } }, async (req) => {
    requirePublisher(req);
    const { orgId } = req.membership!;
    return sql.begin(async (tx) => {
      const t = await lockTask(tx, orgId, req.params.id);
      if (!["NEEDS_REAUTH", "FAILED", "RETRY_WAIT", "PLATFORM_PROCESSING"].includes(t.state)) throw conflict("publish.state", `A task that is ${t.state} cannot be retried.`, { state: t.state });
      const [a] = await tx`SELECT status FROM social_accounts WHERE organization_id = ${orgId} AND id = ${t.account_id}`;
      if (a?.status !== "connected") throw conflict("publish.account_not_connected", "Reconnect this account first.");
      await cancelPendingJobs(tx, orgId, t.id);
      const next = t.state === "PLATFORM_PROCESSING" ? "PLATFORM_PROCESSING" : "SCHEDULED";
      await tx`UPDATE publish_tasks SET state = ${next}, poll_count = 0, last_error = NULL, updated_at = now() WHERE organization_id = ${orgId} AND id = ${t.id}`;
      await enqueueJob(tx, { orgId, operationId: `publish:${t.id}:${randomBytes(6).toString("hex")}`, type: "publish.upload", resourceId: t.id, input: { task_id: t.id }, maxAttempts: 5 });
      await audit(tx, orgId, req.user!.id, "publish.retry", t.id, { from: t.state });
      return { id: t.id, state: next };
    });
  });

  /**
   * Human resolution of UNKNOWN_EXTERNAL_RESULT (the upload may or may not have created a video and YouTube can no
   * longer tell us). "published" records the video the user found (the worker then verifies it with videos.list);
   * "not_published" returns the task to APPROVED so it can be scheduled again.
   */
  app.post<{ Params: { id: string }; Body: { outcome: "published"; video_id: string } | { outcome: "not_published" } }>(
    "/v1/publish-tasks/:id/resolve",
    {
      preHandler: requireOrg(sql, "editor"),
      schema: {
        params: idParams,
        body: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              required: ["outcome", "video_id"],
              properties: { outcome: { const: "published" }, video_id: { type: "string", pattern: "^[A-Za-z0-9_-]{6,20}$" } },
            },
            { type: "object", additionalProperties: false, required: ["outcome"], properties: { outcome: { const: "not_published" } } },
          ],
        },
      },
    },
    async (req) => {
      requirePublisher(req);
      const { orgId } = req.membership!;
      const b = req.body;
      return sql.begin(async (tx) => {
        const t = await lockTask(tx, orgId, req.params.id);
        if (t.state !== "UNKNOWN_EXTERNAL_RESULT") throw conflict("publish.state", "Only a task with an unknown result needs resolving.", { state: t.state });
        if (b.outcome === "not_published") {
          await tx`UPDATE publish_tasks SET state = 'APPROVED', upload_session = NULL, upload_acked = 0, final_chunk_sent = false, last_error = NULL, updated_at = now()
                   WHERE organization_id = ${orgId} AND id = ${t.id}`;
        } else {
          await tx`UPDATE publish_tasks SET state = 'PLATFORM_PROCESSING', external_id = ${b.video_id}, external_url = ${`https://www.youtube.com/watch?v=${b.video_id}`},
                     upload_session = NULL, poll_count = 0, last_error = NULL, updated_at = now() WHERE organization_id = ${orgId} AND id = ${t.id}`;
          await enqueueJob(tx, { orgId, operationId: `publish:${t.id}:${randomBytes(6).toString("hex")}`, type: "publish.upload", resourceId: t.id, input: { task_id: t.id }, maxAttempts: 5 });
        }
        await audit(tx, orgId, req.user!.id, "publish.resolve", t.id, b);
        return { id: t.id, state: b.outcome === "not_published" ? "APPROVED" : "PLATFORM_PROCESSING" };
      });
    },
  );
}
