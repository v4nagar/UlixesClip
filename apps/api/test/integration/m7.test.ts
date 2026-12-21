/**
 * M7 against real PostgreSQL with local fake providers (test/integration/fakes.ts):
 * PAY-01 (signed, duplicated, reordered and failed billing webhooks; grants once per invoice; entitlements from provider
 * state only), OAuth with PKCE and sealed tokens, the publishing state machine, DST validation, and PUB-01 (a reply lost
 * after the upload completed is reconciled through the session status, never re-uploaded; an unanswerable outcome
 * becomes UNKNOWN_EXTERNAL_RESULT).
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, migrate } from "@ulixes/db";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { runOnce } from "../../src/integrations/worker.js";
import { uploadTuning } from "../../src/integrations/publisher.js";
import { signStripePayload } from "../../src/integrations/stripe.js";
import { GoogleClient } from "../../src/integrations/youtube.js";
import { LocalStorage } from "../../src/storage.js";
import { FakeGoogle, FakeStripe } from "./fakes.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL is required (integration tests are a failure, not a skip, without it)");
if (!/test/i.test(url)) throw new Error("refusing to reset a non-test database");

const storageDir = mkdtempSync(join(tmpdir(), "ulixes-m7-"));
const stripe = new FakeStripe();
const google = new FakeGoogle();
const WHSEC = "whsec_" + randomBytes(16).toString("hex");
const sql = connect(url, { max: 5 });
let app: FastifyInstance;
let cfg: ReturnType<typeof loadConfig>;
let worker: Parameters<typeof runOnce>[0];

beforeAll(async () => {
  await Promise.all([stripe.start(), google.start()]);
  cfg = loadConfig({
    DATABASE_URL: url,
    STORAGE_LOCAL_DIR: storageDir,
    APP_ORIGIN: "http://localhost:3000",
    NODE_ENV: "test",
    STRIPE_SECRET_KEY: stripe.key,
    STRIPE_WEBHOOK_SECRET: WHSEC,
    STRIPE_API_BASE: stripe.base,
    STRIPE_PRICE_CREATOR: "price_creator_test",
    GOOGLE_CLIENT_ID: google.clientId,
    GOOGLE_CLIENT_SECRET: google.clientSecret,
    GOOGLE_AUTH_URL: `${google.base}/auth`,
    GOOGLE_TOKEN_URL: `${google.base}/token`,
    GOOGLE_REVOKE_URL: `${google.base}/revoke`,
    YOUTUBE_API_BASE: `${google.base}/youtube/v3`,
    YOUTUBE_UPLOAD_BASE: `${google.base}/upload/youtube/v3`,
    TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  });
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(sql, undefined, () => {});
  app = await buildApp(cfg, sql, { logger: false });
  worker = { sql, cfg, storage: new LocalStorage(cfg.storageDir, cfg.authSecret, cfg.publicApiBase), google: new GoogleClient(cfg.google) };
});
afterAll(async () => {
  await app.close();
  await sql.end();
  stripe.server.close();
  google.server.close();
  rmSync(storageDir, { recursive: true, force: true });
});

interface Client {
  cookie: string;
  orgId: string;
  email: string;
  userId: string;
  req: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
}
let seq = 0;
async function signup(name = `m7u${++seq}`): Promise<Client> {
  const email = `${name}-${Date.now()}@example.test`;
  const r = await app.inject({ method: "POST", url: "/v1/auth/signup", headers: { "x-ulixes-csrf": "1" }, payload: { email, password: "correct horse battery" } });
  expect(r.statusCode, r.body).toBe(201);
  const cookie = String(r.headers["set-cookie"]).split(";")[0]!;
  const me = (await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } })).json();
  const c: Client = {
    cookie,
    email,
    userId: me.user.id,
    orgId: me.workspaces[0].id,
    req: (method, path, body, headers = {}) =>
      app.inject({ method: method as never, url: path, headers: { cookie, "x-ulixes-csrf": "1", "x-ulixes-org": c.orgId, ...headers }, ...(body === undefined ? {} : { payload: body as never }) }),
  };
  return c;
}
const key = () => `k-${randomBytes(8).toString("hex")}`;

function webhook(event: object, opts: { secret?: string; t?: number; extraSig?: string } = {}) {
  const raw = JSON.stringify(event);
  let sig = signStripePayload(raw, opts.secret ?? WHSEC, opts.t);
  if (opts.extraSig) sig = `${sig},v1=${opts.extraSig},v0=deadbeef`;
  return app.inject({ method: "POST", url: "/v1/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": sig }, payload: raw });
}
const ev = (type: string, object: object, id = `evt_${randomBytes(6).toString("hex")}`) => ({ id, type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object } });
const balance = async (c: Client) => (await c.req("GET", "/v1/usage")).json().available as number;

async function longAsset(c: Client, minutes: number) {
  const [a] = await sql`
    INSERT INTO assets (organization_id, state, original_filename, mime_type, size_bytes, object_key, duration_us, width, height, fps_num, fps_den, has_audio, sha256)
    VALUES (${c.orgId}, 'READY', 'long.mp4', 'video/mp4', 1000, ${`orgs/${c.orgId}/assets/${randomBytes(4).toString("hex")}/original.mp4`}, ${minutes * 60_000_000}, 1920, 1080, 30, 1, true, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    RETURNING id`;
  return a!.id as string;
}

describe("M7 billing (Stripe test mode, fake provider)", () => {
  it("rejects unsigned, wrongly signed and stale webhooks; accepts any valid v1 among several", async () => {
    const e = ev("customer.subscription.updated", { id: "sub_x", object: "subscription", customer: "cus_unknown" });
    expect((await app.inject({ method: "POST", url: "/v1/webhooks/stripe", headers: { "content-type": "application/json" }, payload: JSON.stringify(e) })).statusCode).toBe(400);
    expect((await webhook(e, { secret: "whsec_wrong" })).json().code).toBe("webhook.signature_mismatch");
    expect((await webhook(e, { t: Math.floor(Date.now() / 1000) - 600 })).json().code).toBe("webhook.signature_stale");
    const ok = await webhook(e, { extraSig: "0".repeat(64) }); // rolled secret: one valid v1 is enough; v0 ignored
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().status).toBe("ignored"); // customer not created by this deployment
  });

  it("checkout grants nothing; reconciled provider state grants entitlements and units exactly once per invoice", async () => {
    const owner = await signup("bill-owner");
    const editor = await signup("bill-editor");
    await owner.req("POST", "/v1/orgs/current/members", { email: editor.email, role: "editor" });
    editor.orgId = owner.orgId;
    const start = await balance(owner);

    expect((await editor.req("POST", "/v1/billing/checkout", { plan_id: "creator" })).statusCode).toBe(403); // owner only
    const co = await owner.req("POST", "/v1/billing/checkout", { plan_id: "creator" });
    expect(co.statusCode, co.body).toBe(200);
    expect(co.json().url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const again = await owner.req("POST", "/v1/billing/checkout", { plan_id: "creator" });
    expect(again.statusCode).toBe(200);
    expect(stripe.customers.size).toBe(1); // one customer per workspace, reused
    const [acct] = await sql`SELECT customer_id FROM billing_accounts WHERE organization_id = ${owner.orgId}`;
    const customer = acct!.customer_id as string;
    expect(stripe.checkoutSessions.at(-1)).toMatchObject({ mode: "subscription", customer, client_reference_id: owner.orgId, "line_items[0][price]": "price_creator_test" });

    // The browser coming back from Checkout changes nothing.
    let b = (await owner.req("GET", "/v1/billing")).json();
    expect(b.entitlements.plan).toBe("free");
    expect(await balance(owner)).toBe(start);

    // Free plan: 30 min per project.
    const long = await longAsset(owner, 45);
    const recipe = { language: "en", clip_min_s: 30, clip_max_s: 60, aspect: "9:16" };
    const denied = await owner.req("POST", "/v1/projects", { asset_id: long, recipe }, { "idempotency-key": key() });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("entitlement.source_too_long");

    // Provider state: subscription active → creator entitlements.
    const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
    stripe.subs.push({ id: "sub_1", customer, status: "active", price: "price_creator_test", period_end: periodEnd });
    expect((await webhook(ev("customer.subscription.created", { id: "sub_1", object: "subscription", customer }))).json().status).toBe("processed");
    b = (await owner.req("GET", "/v1/billing")).json();
    expect(b.entitlements).toMatchObject({ plan: "creator", max_source_minutes: 120, analyze_concurrency: 4 });
    const [org] = await sql`SELECT entitlements FROM organizations WHERE id = ${owner.orgId}`;
    expect(org!.entitlements.analyze_concurrency).toBe(4); // read by the media worker's job claim

    // invoice.paid: units granted once, even if delivered twice or under two event ids.
    stripe.invoices.set("in_1", { id: "in_1", customer, status: "paid" });
    const paid = ev("invoice.paid", { id: "in_1", object: "invoice", customer });
    expect((await webhook(paid)).json().status).toBe("processed");
    expect(await balance(owner)).toBe(start + 300);
    expect((await webhook(paid)).json().duplicate).toBe(true);
    expect((await webhook(ev("invoice.paid", { id: "in_1", object: "invoice", customer }))).statusCode).toBe(200);
    expect(await balance(owner)).toBe(start + 300);
    const [g] = await sql`SELECT count(*)::int AS n, max(expires_at) AS exp FROM credit_grants WHERE organization_id = ${owner.orgId} AND policy_version = 'stripe-creator'`;
    expect(g!.n).toBe(1);
    expect(new Date(g!.exp).getTime()).toBe((periodEnd + 3 * 86400) * 1000); // period end + grace

    // An unpaid invoice grants nothing even if an event claims it was paid.
    stripe.invoices.set("in_2", { id: "in_2", customer, status: "open" });
    expect((await webhook(ev("invoice.paid", { id: "in_2", object: "invoice", customer }))).json().status).toBe("processed");
    expect(await balance(owner)).toBe(start + 300);

    // Paid plan: the 45-minute interval is now allowed.
    expect((await owner.req("POST", "/v1/projects", { asset_id: long, recipe }, { "idempotency-key": key() })).statusCode).toBe(201);

    const held = await balance(owner);
    // Reordered events: the provider now says canceled; a late "updated" event that still shows active cannot revive it.
    stripe.subs[stripe.subs.length - 1]!.status = "canceled";
    await webhook(ev("customer.subscription.deleted", { id: "sub_1", object: "subscription", customer, status: "canceled" }));
    await webhook(ev("customer.subscription.updated", { id: "sub_1", object: "subscription", customer, status: "active" }));
    b = (await owner.req("GET", "/v1/billing")).json();
    expect(b.entitlements.plan).toBe("free");
    expect(b.subscriptions[0].status).toBe("canceled");
    const [o2] = await sql`SELECT entitlement_version FROM organizations WHERE id = ${owner.orgId}`;
    expect(o2!.entitlement_version).toBe(2); // free → creator → free, nothing in between
    // Units already granted stay usable until they expire.
    expect(await balance(owner)).toBe(held);
  });

  it("a provider failure leaves the receipt failed and the same event id is processed on redelivery", async () => {
    const owner = await signup("bill-retry");
    await owner.req("POST", "/v1/billing/checkout", { plan_id: "creator" });
    const [acct] = await sql`SELECT customer_id FROM billing_accounts WHERE organization_id = ${owner.orgId}`;
    const customer = acct!.customer_id as string;
    stripe.subs.push({ id: "sub_r", customer, status: "active", price: "price_creator_test", period_end: Math.floor(Date.now() / 1000) + 86400 * 30 });
    const e = ev("customer.subscription.created", { id: "sub_r", object: "subscription", customer });
    stripe.failNext = "/v1/subscriptions";
    const first = await webhook(e);
    expect(first.statusCode).toBe(500); // Stripe will redeliver
    const [r] = await sql`SELECT status, attempts FROM webhook_receipts WHERE event_id = ${e.id}`;
    expect(r).toMatchObject({ status: "failed", attempts: 1 });
    expect((await owner.req("GET", "/v1/billing")).json().entitlements.plan).toBe("free");
    const second = await webhook(e);
    expect(second.json().status).toBe("processed");
    expect((await owner.req("GET", "/v1/billing")).json().entitlements.plan).toBe("creator");
  });
});

// ---------------------------------------------------------------- publishing
async function readyExport(c: Client, bytes: number) {
  const [asset] = await sql`
    INSERT INTO assets (organization_id, state, original_filename, mime_type, size_bytes, object_key, duration_us, width, height, fps_num, fps_den, has_audio, sha256)
    VALUES (${c.orgId}, 'READY', 's.mp4', 'video/mp4', 1000, ${`orgs/${c.orgId}/assets/${randomBytes(4).toString("hex")}/original.mp4`}, 60000000, 1920, 1080, 30, 1, true, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') RETURNING id`;
  const [p] = await sql`INSERT INTO projects (organization_id, asset_id, title, state, source_start_us, source_end_us, recipe_snapshot)
                        VALUES (${c.orgId}, ${asset!.id}, 'P', 'READY', 0, 60000000, ${sql.json({ version: 1 })}) RETURNING id`;
  const [clip] = await sql`INSERT INTO clips (organization_id, project_id, title, rank, score, score_method, explanation, source_start_us, source_end_us)
                           VALUES (${c.orgId}, ${p!.id}, 'My clip', 0, 50, 'baseline-v1', 'e', 0, 30000000) RETURNING id`;
  const { fixturesDir } = await import("@ulixes/contracts");
  const { readFileSync } = await import("node:fs");
  const comp = { ...JSON.parse(readFileSync(join(fixturesDir, "compositions/two-span.json"), "utf8")), revision: 1, source_asset_id: asset!.id };
  await sql`INSERT INTO clip_revisions (organization_id, clip_id, revision, composition, content_hash, operation_type) VALUES (${c.orgId}, ${clip!.id}, 1, ${sql.json(comp)}, 'h', 'initial')`;
  const objectKey = `orgs/${c.orgId}/exports/${randomBytes(4).toString("hex")}/clip.mp4`;
  const path = join(storageDir, "objects", ...objectKey.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, randomBytes(bytes));
  const [e] = await sql`INSERT INTO exports (organization_id, clip_id, revision, preset, state, object_key, sha256)
                        VALUES (${c.orgId}, ${clip!.id}, 1, ${sql.json({ width: 1080, height: 1920 })}, 'READY', ${objectKey}, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') RETURNING id`;
  return e!.id as string;
}

async function connectYouTube(c: Client) {
  const r = await c.req("POST", "/v1/social/youtube/connect");
  expect(r.statusCode, r.body).toBe(200);
  const authUrl = r.json().url as string;
  const u = new URL(authUrl);
  expect(u.searchParams.get("code_challenge_method")).toBe("S256");
  expect(u.searchParams.get("access_type")).toBe("offline");
  expect(u.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly");
  const { code, state } = google.authorize(authUrl);
  const cb = await app.inject({ method: "GET", url: `/v1/social/youtube/callback?state=${state}&code=${code}`, headers: { cookie: c.cookie } });
  return { cb, state, code };
}

/** Runs this workspace's due-or-waiting publish jobs (other tests' deferred jobs stay deferred). */
async function drain(orgId: string, max = 10) {
  for (let i = 0; i < max; i++) {
    await sql`UPDATE jobs SET run_after = now() WHERE organization_id = ${orgId} AND type = 'publish.upload' AND state IN ('QUEUED','RETRY_WAIT')`;
    if (!(await runOnce(worker))) return;
  }
}
const task = async (c: Client, id: string) => (await c.req("GET", `/v1/publish-tasks/${id}`)).json();

async function approvedTask(c: Client, accountId: string, bytes = 300_000) {
  const exportId = await readyExport(c, bytes);
  const t = await c.req("POST", "/v1/publish-tasks", { export_id: exportId, account_id: accountId, title: "My first short", description: "Made with UlixesClip", privacy: "private" }, { "idempotency-key": key() });
  expect(t.statusCode, t.body).toBe(201);
  expect((await c.req("POST", `/v1/publish-tasks/${t.json().id}/approve`)).statusCode).toBe(200);
  return t.json().id as string;
}

describe("M7 YouTube connection (OAuth + PKCE, fake provider)", () => {
  it("connects with a single-use state bound to the user, stores sealed tokens, and disconnect revokes", async () => {
    const owner = await signup("yt-owner");
    const intruder = await signup("yt-intruder");
    const { cb, state, code } = await connectYouTube(owner);
    expect(cb.statusCode).toBe(303);
    expect(cb.headers.location).toBe("http://localhost:3000/app/publishing?connect=ok");
    const replay = await app.inject({ method: "GET", url: `/v1/social/youtube/callback?state=${state}&code=${code}`, headers: { cookie: owner.cookie } });
    expect(replay.headers.location).toContain("connect=invalid");
    // Another user's session cannot complete someone else's consent.
    const r2 = await owner.req("POST", "/v1/social/youtube/connect");
    const a2 = google.authorize(r2.json().url);
    const stolen = await app.inject({ method: "GET", url: `/v1/social/youtube/callback?state=${a2.state}&code=${a2.code}`, headers: { cookie: intruder.cookie } });
    expect(stolen.headers.location).toContain("connect=invalid");

    const pub = (await owner.req("GET", "/v1/publishing")).json();
    expect(pub.accounts).toHaveLength(1);
    expect(pub.accounts[0]).toMatchObject({ display_name: "Fake channel", status: "connected" });
    expect(JSON.stringify(pub)).not.toMatch(/ya29|1\/\/fake_refresh|token_ciphertext/);
    const [row] = await sql`SELECT token_ciphertext FROM social_accounts WHERE organization_id = ${owner.orgId}`;
    expect(row!.token_ciphertext).toMatch(/^k1\./);
    expect(row!.token_ciphertext).not.toMatch(/ya29|fake_refresh/);
    // Sealed tokens are bound to their row: copied into another account they do not open.
    const intruderAcct = await sql`INSERT INTO social_accounts (organization_id, provider, external_account_id, display_name, scopes, token_ciphertext, status)
      VALUES (${intruder.orgId}, 'youtube', 'UCother', 'Other', ${["x"]}, ${row!.token_ciphertext}, 'connected') RETURNING id`;
    const { accessToken } = await import("../../src/integrations/accounts.js");
    await expect(accessToken(sql, cfg, worker.google, intruder.orgId, intruderAcct[0]!.id)).rejects.toThrow();

    const dis = await owner.req("POST", `/v1/social/accounts/${pub.accounts[0].id}/disconnect`);
    expect(dis.json()).toMatchObject({ ok: true, revoked: "revoked" });
    expect(google.revoked.at(-1)).toMatch(/^1\/\/fake_refresh/);
    const [after] = await sql`SELECT status, token_ciphertext FROM social_accounts WHERE organization_id = ${owner.orgId}`;
    expect(after).toMatchObject({ status: "disconnected", token_ciphertext: null });
  });
});

describe("M7 publishing state machine (fake provider)", () => {
  it("publishes a validated Studio MP4 only after approval", async () => {
    const owner = await signup("studio");
    await connectYouTube(owner);
    const account_id = (await owner.req("GET", "/v1/publishing")).json().accounts[0].id;
    const objectKey = "orgs/" + owner.orgId + "/assets/studio/original.mp4";
    const path = join(storageDir, "objects", ...objectKey.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, randomBytes(8000));
    const [asset] = await sql`INSERT INTO assets (organization_id, created_by, state, original_filename, mime_type, size_bytes, object_key)
      VALUES (${owner.orgId}, ${owner.userId}, 'VALIDATING', 'Short.mp4', 'video/mp4', 8000, ${objectKey}) RETURNING id`;
    const body = { asset_id: asset!.id, account_id, title: "Edited short", privacy: "private" };
    const create = () => owner.req("POST", "/v1/publish-tasks", body, { "idempotency-key": key() });
    expect((await create()).statusCode).toBe(409);
    await sql`UPDATE assets SET state = 'READY', duration_us = 8000000, sha256 = repeat('a', 64) WHERE id = ${asset!.id}`;
    const draft = await create();
    expect(draft.statusCode, draft.body).toBe(201);
    const id = draft.json().id;
    const url = "/v1/publish-tasks/" + id;
    expect(await task(owner, id)).toMatchObject({ asset_id: asset!.id, clip_title: "Short.mp4", export_id: null });
    expect((await owner.req("POST", url + "/schedule", { when: "now" })).statusCode).toBe(409);
    await owner.req("POST", url + "/approve");
    expect((await owner.req("POST", url + "/schedule", { when: "now" })).statusCode).toBe(200);
    await drain(owner.orgId);
    const post = await task(owner, id);
    expect(post.state).toBe("PUBLISHED");
    expect(google.videos.get(post.external_id)!.bytes).toBe(8000);
  });

  it("draft → approved → scheduled → uploading → processing → published, with approval rights and DST validation", async () => {
    const owner = await signup("pub-owner");
    const editor = await signup("pub-editor");
    await owner.req("POST", "/v1/orgs/current/members", { email: editor.email, role: "editor" });
    editor.orgId = owner.orgId;
    await connectYouTube(owner);
    const acct = (await owner.req("GET", "/v1/publishing")).json().accounts[0].id;
    const exportId = await readyExport(owner, 700_000);

    const t = await editor.req("POST", "/v1/publish-tasks", { export_id: exportId, account_id: acct, title: "Clip <b>", privacy: "private" }, { "idempotency-key": key() });
    expect(t.statusCode).toBe(400); // angle brackets are not allowed by YouTube
    const draft = await editor.req("POST", "/v1/publish-tasks", { export_id: exportId, account_id: acct, title: "Three habits", privacy: "unlisted" }, { "idempotency-key": key() });
    expect(draft.statusCode, draft.body).toBe(201);
    const id = draft.json().id as string;
    expect(draft.json()).toMatchObject({ state: "DRAFT", revision: 1 });
    expect((await editor.req("POST", `/v1/publish-tasks/${id}/approve`)).statusCode).toBe(403); // editor without publishing permission
    await owner.req("PATCH", `/v1/orgs/current/members/${editor.userId}`, { can_publish: true });
    expect((await editor.req("POST", `/v1/publish-tasks/${id}/approve`)).json().state).toBe("APPROVED");

    // Daylight saving: 02:30 on 2027-03-14 does not exist in New York; 01:30 on 2027-11-07 happens twice.
    const gap = await editor.req("POST", `/v1/publish-tasks/${id}/schedule`, { local: "2027-03-14T02:30", timezone: "America/New_York" });
    expect(gap.json().code).toBe("schedule.nonexistent_time");
    const amb = await editor.req("POST", `/v1/publish-tasks/${id}/schedule`, { local: "2027-11-07T01:30", timezone: "America/New_York" });
    expect(amb.json().code).toBe("schedule.ambiguous_time");
    expect(amb.json().details.candidates).toEqual(["2027-11-07T05:30:00.000Z", "2027-11-07T06:30:00.000Z"]);
    expect((await editor.req("POST", `/v1/publish-tasks/${id}/schedule`, { local: "2026-01-01T10:00", timezone: "Asia/Kolkata" })).json().code).toBe("schedule.past");
    const later = await editor.req("POST", `/v1/publish-tasks/${id}/schedule`, { local: "2027-11-07T01:30", timezone: "America/New_York", fold: "later" });
    expect(later.json()).toMatchObject({ state: "SCHEDULED", scheduled_at: "2027-11-07T06:30:00.000Z", timezone: "America/New_York", scheduled_local: "2027-11-07T01:30" });
    await runOnce(worker); // not due yet: nothing happens
    expect((await task(owner, id)).state).toBe("SCHEDULED");
    expect((await owner.req("POST", `/v1/publish-tasks/${id}/cancel`)).json().state).toBe("CANCELED");

    // Publish now, in 256 KiB chunks.
    uploadTuning.chunkBytes = 256 * 1024;
    const id2 = await approvedTask(owner, acct, 700_000);
    expect((await owner.req("POST", `/v1/publish-tasks/${id2}/schedule`, { when: "now" })).json().state).toBe("SCHEDULED");
    const before = google.videos.size;
    await runOnce(worker);
    let t2 = await task(owner, id2);
    expect(t2.state).toBe("PLATFORM_PROCESSING"); // uploaded; YouTube still processing
    expect(t2.upload_acked).toBeGreaterThan(0);
    expect(t2.external_id).toMatch(/^vid/);
    await drain(owner.orgId);
    t2 = await task(owner, id2);
    expect(t2.state).toBe("PUBLISHED");
    expect(t2.external_url).toBe(`https://www.youtube.com/watch?v=${t2.external_id}`);
    expect(google.videos.size).toBe(before + 1);
    expect(google.videos.get(t2.external_id)!.bytes).toBe(700_000);
    expect(google.videos.get(t2.external_id)!.meta).toMatchObject({ snippet: { title: "My first short" }, status: { privacyStatus: "private" } });
    // Published videos are not touched by local deletion and cannot be "canceled".
    expect((await owner.req("POST", `/v1/publish-tasks/${id2}/cancel`)).statusCode).toBe(409);
  });

  it("PUB-01: a reply lost after the upload completed is reconciled through the session status, not re-uploaded", async () => {
    const owner = await signup("pub-lost");
    await connectYouTube(owner);
    const acct = (await owner.req("GET", "/v1/publishing")).json().accounts[0].id;
    const id = await approvedTask(owner, acct, 600_000);
    await owner.req("POST", `/v1/publish-tasks/${id}/schedule`, { when: "now" });
    const before = google.videos.size;
    google.dropFinalReply = true;
    await runOnce(worker);
    const t = await task(owner, id);
    expect(t.state).toBe("PLATFORM_PROCESSING");
    expect(google.videos.size).toBe(before + 1); // exactly one video
    expect(google.videos.has(t.external_id)).toBe(true);
    await drain(owner.orgId);
    expect((await task(owner, id)).state).toBe("PUBLISHED");
    expect(google.videos.size).toBe(before + 1);
  });

  it("PUB-01: when the provider can no longer tell, the task becomes UNKNOWN_EXTERNAL_RESULT for a person to resolve", async () => {
    const owner = await signup("pub-unknown");
    await connectYouTube(owner);
    const acct = (await owner.req("GET", "/v1/publishing")).json().accounts[0].id;
    const id = await approvedTask(owner, acct, 300_000);
    await owner.req("POST", `/v1/publish-tasks/${id}/schedule`, { when: "now" });
    const before = google.videos.size;
    google.dropFinalReply = true;
    google.failStatusChecks = true;
    await runOnce(worker);
    let t = await task(owner, id);
    expect(t.state).toBe("RETRY_WAIT");
    const cancel = await owner.req("POST", `/v1/publish-tasks/${id}/cancel`);
    expect(cancel.statusCode).toBe(409); // the whole file went out: the video may exist, so it cannot be quietly dropped
    expect(cancel.json().code).toBe("publish.may_exist");
    google.failStatusChecks = false;
    google.expireAllSessions(); // e.g. the session expired before anyone could ask
    await drain(owner.orgId, 1);
    t = await task(owner, id);
    expect(t.state).toBe("UNKNOWN_EXTERNAL_RESULT");
    expect(google.videos.size).toBe(before + 1); // it never uploaded a second copy
    // A person checks the channel and records the video they found; the worker verifies it with videos.list.
    const vid = [...google.videos.keys()].at(-1)!;
    expect((await owner.req("POST", `/v1/publish-tasks/${id}/resolve`, { outcome: "published", video_id: vid })).json().state).toBe("PLATFORM_PROCESSING");
    await drain(owner.orgId);
    expect((await task(owner, id)).state).toBe("PUBLISHED");
  });

  it("a revoked grant moves the account to needs_reauth and the task to NEEDS_REAUTH; reconnect + retry resumes", async () => {
    const owner = await signup("pub-reauth");
    await connectYouTube(owner);
    const acct = (await owner.req("GET", "/v1/publishing")).json().accounts[0].id;
    const id = await approvedTask(owner, acct);
    await owner.req("POST", `/v1/publish-tasks/${id}/schedule`, { when: "now" });
    google.refresh.clear(); // user revoked access at Google
    google.rejectAccessOnce = true; // the cached access token is refused
    await runOnce(worker);
    expect((await task(owner, id)).state).toBe("NEEDS_REAUTH");
    expect((await owner.req("GET", "/v1/publishing")).json().accounts[0].status).toBe("needs_reauth");
    expect((await owner.req("POST", `/v1/publish-tasks/${id}/retry`)).statusCode).toBe(409); // reconnect first
    await connectYouTube(owner);
    expect((await owner.req("POST", `/v1/publish-tasks/${id}/retry`)).json().state).toBe("SCHEDULED");
    await drain(owner.orgId);
    expect((await task(owner, id)).state).toBe("PUBLISHED");
  });

  it("posts left due with no worker are reported as overdue, and go out once the worker runs", async () => {
    const owner = await signup("pub-overdue");
    await connectYouTube(owner);
    const acct = (await owner.req("GET", "/v1/publishing")).json().accounts[0].id;
    const id = await approvedTask(owner, acct);
    await owner.req("POST", `/v1/publish-tasks/${id}/schedule`, { when: "now" });
    expect((await owner.req("GET", "/v1/publishing")).json().worker.overdue_posts).toBe(0); // just due: not yet overdue
    await sql`UPDATE jobs SET run_after = now() - interval '5 minutes' WHERE organization_id = ${owner.orgId} AND type = 'publish.upload'`;
    const w = (await owner.req("GET", "/v1/publishing")).json().worker;
    expect(w.overdue_posts).toBe(1);
    expect(w.oldest_due_at).toBeTruthy();
    expect((await task(owner, id)).state).toBe("SCHEDULED");
    await drain(owner.orgId);
    expect((await task(owner, id)).state).toBe("PUBLISHED");
    expect((await owner.req("GET", "/v1/publishing")).json().worker.overdue_posts).toBe(0);
  });

  it("a YouTube refusal fails the task with Google's reason, a hint and Google's own message", async () => {
    const owner = await signup("pub-refused");
    await connectYouTube(owner);
    const acct = (await owner.req("GET", "/v1/publishing")).json().accounts[0].id;
    const id = await approvedTask(owner, acct);
    await owner.req("POST", `/v1/publish-tasks/${id}/schedule`, { when: "now" });
    google.rejectUploadOnce = { status: 403, reason: "accessNotConfigured", message: "YouTube Data API v3 has not been used in project 123 before or it is disabled." };
    await drain(owner.orgId);
    const t = await task(owner, id);
    expect(t.state).toBe("FAILED");
    expect(t.last_error.code).toBe("youtube.accessNotConfigured");
    expect(t.last_error.message).toContain("not enabled in the Google Cloud project");
    expect(t.last_error.message).toContain("has not been used in project 123");
    expect((await sql`SELECT count(*)::int AS n FROM jobs WHERE resource_id = ${id} AND state IN ('QUEUED','RETRY_WAIT','RUNNING')`)[0]!.n).toBe(0);
    // Fixing the cause and retrying uploads it (one video, no duplicate).
    expect((await owner.req("POST", `/v1/publish-tasks/${id}/retry`)).statusCode).toBe(200);
    const before = google.videos.size;
    await drain(owner.orgId);
    expect((await task(owner, id)).state).toBe("PUBLISHED");
    expect(google.videos.size).toBe(before + 1);
  });
});
