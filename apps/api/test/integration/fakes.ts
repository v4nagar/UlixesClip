/**
 * Local stand-ins for Stripe and Google/YouTube used by the M7 integration tests. They implement the documented
 * behaviour our code depends on (auth, PKCE verification, resumable-upload sessions with 308/Range and status checks,
 * processing states) plus fault switches (drop the reply after applying a chunk, fail status checks, expire sessions,
 * revoke grants, 5xx). They prove our protocol handling; they are NOT evidence that the real providers behave this way
 * (that is the sandbox run, docs/evidence/m7).
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}
function json(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(data));
}
async function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    handler(req, res).catch((e) => {
      res.writeHead(500);
      res.end(String(e));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

// ---------------------------------------------------------------- Stripe
export interface FakeSub {
  id: string;
  customer: string;
  status: string;
  price: string;
  period_end: number;
}
export class FakeStripe {
  base = "";
  server!: Server;
  key = "sk_test_fake_" + randomBytes(4).toString("hex");
  customers = new Map<string, { id: string; idem: string | null; name: string }>();
  subs: FakeSub[] = [];
  invoices = new Map<string, { id: string; customer: string; status: string }>();
  checkoutSessions: Array<Record<string, string>> = [];
  failNext: string | null = null; // path prefix that returns 500 once
  calls: string[] = [];

  async start() {
    const { server, base } = await listen(async (req, res) => {
      const url = new URL(req.url!, "http://x");
      this.calls.push(`${req.method} ${url.pathname}`);
      if (req.headers.authorization !== `Bearer ${this.key}`) return json(res, 401, { error: { code: "invalid_api_key" } });
      if (this.failNext && url.pathname.startsWith(this.failNext)) {
        this.failNext = null;
        return json(res, 500, { error: { code: "api_error" } });
      }
      const form = Object.fromEntries(new URLSearchParams((await body(req)).toString()));
      if (req.method === "POST" && url.pathname === "/v1/customers") {
        const idem = (req.headers["idempotency-key"] as string) ?? null;
        const existing = [...this.customers.values()].find((c) => idem && c.idem === idem);
        if (existing) return json(res, 200, { id: existing.id, livemode: false });
        const c = { id: `cus_${randomBytes(6).toString("hex")}`, idem, name: form.name ?? "" };
        this.customers.set(c.id, c);
        return json(res, 200, { id: c.id, livemode: false });
      }
      if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") {
        this.checkoutSessions.push(form);
        const id = `cs_test_${randomBytes(6).toString("hex")}`;
        return json(res, 200, { id, url: `https://checkout.stripe.test/c/pay/${id}` });
      }
      if (req.method === "POST" && url.pathname === "/v1/billing_portal/sessions") return json(res, 200, { id: "bps_1", url: "https://billing.stripe.test/p/session/1" });
      if (req.method === "GET" && url.pathname === "/v1/subscriptions") {
        const data = this.subs
          .filter((s) => s.customer === url.searchParams.get("customer"))
          .map((s) => ({ id: s.id, customer: s.customer, status: s.status, cancel_at_period_end: false, items: { data: [{ price: { id: s.price }, current_period_end: s.period_end }] } }));
        return json(res, 200, { object: "list", data });
      }
      const inv = /^\/v1\/invoices\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && inv) {
        const i = this.invoices.get(inv[1]!);
        return i ? json(res, 200, { ...i, livemode: false }) : json(res, 404, { error: { code: "resource_missing" } });
      }
      return json(res, 404, { error: { code: "unknown_path" } });
    });
    this.server = server;
    this.base = base;
    return this;
  }
}

// ---------------------------------------------------------------- Google OAuth + YouTube
interface Session {
  id: string;
  size: number;
  data: Buffer[];
  stored: number;
  videoId: string | null;
  meta: unknown;
  expired: boolean;
}
export class FakeGoogle {
  base = "";
  server!: Server;
  clientId = "fake-client.apps.googleusercontent.com";
  clientSecret = "fake-secret";
  codes = new Map<string, { challenge: string; redirect: string }>();
  access = new Map<string, number>(); // token -> expires at (ms)
  refresh = new Set<string>();
  revoked: string[] = [];
  sessions = new Map<string, Session>();
  videos = new Map<string, { polls: number; meta: unknown; bytes: number }>();
  /** Apply the next chunk that completes an upload, then destroy the socket (reply lost after success). */
  dropFinalReply = false;
  /** Status checks (PUT bytes * /N) answer 503. */
  failStatusChecks = false;
  /** Upload start answers 401 (forces a token refresh). */
  rejectAccessOnce = false;
  /** Upload start answers with this error once (e.g. 403 accessNotConfigured), in Google's error format. */
  rejectUploadOnce: { status: number; reason: string; message: string } | null = null;
  pollsUntilProcessed = 1;

  authorize(authUrl: string): { code: string; state: string } {
    const u = new URL(authUrl);
    const code = `code_${randomBytes(6).toString("hex")}`;
    this.codes.set(code, { challenge: u.searchParams.get("code_challenge")!, redirect: u.searchParams.get("redirect_uri")! });
    return { code, state: u.searchParams.get("state")! };
  }

  private issue(scope: string) {
    const at = `ya29.fake_${randomBytes(8).toString("hex")}`;
    this.access.set(at, Date.now() + 3600_000);
    return { access_token: at, expires_in: 3599, scope, token_type: "Bearer" };
  }
  private authed(req: IncomingMessage): boolean {
    const t = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    return !!t && (this.access.get(t) ?? 0) > Date.now();
  }

  async start() {
    const { server, base } = await listen(async (req, res) => {
      const url = new URL(req.url!, "http://x");
      const raw = await body(req);
      if (req.method === "POST" && url.pathname === "/token") {
        const f = Object.fromEntries(new URLSearchParams(raw.toString()));
        if (f.client_id !== this.clientId || f.client_secret !== this.clientSecret) return json(res, 401, { error: "invalid_client" });
        if (f.grant_type === "authorization_code") {
          const c = this.codes.get(f.code!);
          this.codes.delete(f.code!);
          const ok = c && c.redirect === f.redirect_uri && createHash("sha256").update(f.code_verifier ?? "").digest("base64url") === c.challenge;
          if (!ok) return json(res, 400, { error: "invalid_grant" });
          const rt = `1//fake_refresh_${randomBytes(8).toString("hex")}`;
          this.refresh.add(rt);
          return json(res, 200, { ...this.issue("https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly"), refresh_token: rt });
        }
        if (f.grant_type === "refresh_token") {
          if (!this.refresh.has(f.refresh_token!)) return json(res, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
          return json(res, 200, this.issue("https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly"));
        }
        return json(res, 400, { error: "unsupported_grant_type" });
      }
      if (req.method === "POST" && url.pathname === "/revoke") {
        const t = url.searchParams.get("token")!;
        this.revoked.push(t);
        this.refresh.delete(t);
        return json(res, 200, {});
      }
      if (url.pathname === "/youtube/v3/channels") {
        if (!this.authed(req)) return json(res, 401, { error: { errors: [{ reason: "authError" }] } });
        return json(res, 200, { items: [{ id: "UCfakechannel", snippet: { title: "Fake channel" } }] });
      }
      if (req.method === "POST" && url.pathname === "/upload/youtube/v3/videos") {
        if (this.rejectAccessOnce) {
          this.rejectAccessOnce = false;
          return json(res, 401, { error: { errors: [{ reason: "authError" }] } });
        }
        if (!this.authed(req)) return json(res, 401, { error: { errors: [{ reason: "authError" }] } });
        if (this.rejectUploadOnce) {
          const r = this.rejectUploadOnce;
          this.rejectUploadOnce = null;
          return json(res, r.status, { error: { code: r.status, message: r.message, errors: [{ reason: r.reason, message: r.message }] } });
        }
        if (url.searchParams.get("uploadType") !== "resumable") return json(res, 400, { error: { errors: [{ reason: "badRequest" }] } });
        const id = randomBytes(8).toString("hex");
        this.sessions.set(id, { id, size: Number(req.headers["x-upload-content-length"]), data: [], stored: 0, videoId: null, meta: JSON.parse(raw.toString()), expired: false });
        res.writeHead(200, { location: `${base}/upload-session/${id}` });
        return void res.end();
      }
      const sm = /^\/upload-session\/([0-9a-f]+)$/.exec(url.pathname);
      if (req.method === "PUT" && sm) {
        const s = this.sessions.get(sm[1]!);
        if (!s || s.expired) return json(res, 404, { error: { errors: [{ reason: "notFound" }] } });
        if (!this.authed(req)) return json(res, 401, { error: { errors: [{ reason: "authError" }] } });
        const range = String(req.headers["content-range"] ?? "");
        const done = () => json(res, s.videoId ? 200 : 201, { id: s.videoId, status: { uploadStatus: "uploaded" } });
        const incomplete = () => {
          res.writeHead(308, s.stored > 0 ? { range: `bytes=0-${s.stored - 1}` } : {});
          res.end();
        };
        if (/^bytes \*\/\d+$/.test(range)) {
          if (this.failStatusChecks) return json(res, 503, { error: { errors: [{ reason: "backendError" }] } });
          return s.videoId ? done() : incomplete();
        }
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
        if (!m || Number(m[1]) !== s.stored || Number(m[2]) - Number(m[1]) + 1 !== raw.length) return json(res, 400, { error: { errors: [{ reason: "badContentRange" }] } });
        s.data.push(raw);
        s.stored += raw.length;
        if (s.stored < s.size) return incomplete();
        s.videoId = `vid${randomBytes(4).toString("hex")}`;
        this.videos.set(s.videoId, { polls: 0, meta: s.meta, bytes: s.stored });
        if (this.dropFinalReply) {
          this.dropFinalReply = false;
          req.socket.destroy(); // the video exists, but the client never hears about it
          return;
        }
        return done();
      }
      if (req.method === "GET" && url.pathname === "/youtube/v3/videos") {
        if (!this.authed(req)) return json(res, 401, { error: { errors: [{ reason: "authError" }] } });
        const v = this.videos.get(url.searchParams.get("id")!);
        if (!v) return json(res, 200, { items: [] });
        v.polls++;
        const processed = v.polls > this.pollsUntilProcessed;
        return json(res, 200, {
          items: [{ id: url.searchParams.get("id"), status: { uploadStatus: processed ? "processed" : "uploaded" }, processingDetails: { processingStatus: processed ? "succeeded" : "processing" } }],
        });
      }
      return json(res, 404, { error: { errors: [{ reason: "notFound" }] } });
    });
    this.server = server;
    this.base = base;
    return this;
  }

  expireAllSessions() {
    for (const s of this.sessions.values()) s.expired = true;
  }
  expireAccessTokens() {
    for (const k of this.access.keys()) this.access.set(k, 0);
  }
}
