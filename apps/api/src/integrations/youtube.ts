import { createHash, randomBytes } from "node:crypto";
import type { GoogleConfig } from "../config.js";
import { ProviderError } from "./stripe.js";

/**
 * Google OAuth 2.0 (authorization code + PKCE S256, offline access) and the YouTube Data API v3 calls this app uses:
 * channels.list(mine), resumable videos.insert, and videos.list(status, processingDetails).
 * Contracts checked against developers.google.com on 2026-12-03 (docs/DECISIONS.md D-033).
 */
export const YOUTUBE_SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"];

export interface TokenSet {
  access_token: string;
  refresh_token: string;
  /** Epoch ms. */
  expires_at: number;
  scope: string;
}

export const pkcePair = () => {
  const verifier = randomBytes(48).toString("base64url"); // 64 chars, within 43–128
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

/** Network failure or timeout: the provider may or may not have acted. */
const uncertain = (what: string) => new ProviderError("youtube", 503, "youtube.unreachable", `YouTube could not be reached (${what}).`, true);

async function send(url: string, init: RequestInit & { timeoutMs?: number }, what: string): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000) });
  } catch {
    throw uncertain(what);
  }
}

/** Plain-language hints for the Google/YouTube error reasons people actually hit. */
const HINTS: Record<string, string> = {
  accessNotConfigured: "The YouTube Data API v3 is not enabled in the Google Cloud project. Enable it, then retry.",
  SERVICE_DISABLED: "The YouTube Data API v3 is not enabled in the Google Cloud project. Enable it, then retry.",
  quotaExceeded: "The Google Cloud project used up its daily YouTube API quota. It resets at midnight Pacific time; retry then.",
  rateLimitExceeded: "YouTube is rate-limiting this project; retry in a few minutes.",
  uploadLimitExceeded: "This channel reached YouTube's upload limit for now; retry later.",
  youtubeSignupRequired: "This Google account has no YouTube channel. Create one, then reconnect.",
  insufficientPermissions: "The connection lacks upload permission. Reconnect the channel and allow uploading.",
  ACCESS_TOKEN_SCOPE_INSUFFICIENT: "The connection lacks upload permission. Reconnect the channel and allow uploading.",
  forbidden: "YouTube refused the request for this channel (the account may be restricted or unverified).",
  invalidTitle: "YouTube rejected the title (empty, too long, or contains < or >).",
  invalidDescription: "YouTube rejected the description (too long, or contains < or >).",
  mediaBodyRequired: "YouTube did not receive the video file.",
};

async function failure(res: Response, what: string): Promise<ProviderError> {
  type GErr = { message?: string; status?: string; errors?: Array<{ reason?: string; message?: string }> };
  const data = (await res.json().catch(() => null)) as { error?: string | GErr; error_description?: string } | null;
  const ge = typeof data?.error === "object" ? data.error : null;
  const reason = typeof data?.error === "string" ? data.error : (ge?.errors?.[0]?.reason ?? ge?.status ?? String(res.status));
  // Google's own wording, kept so a failure can be diagnosed without server access (no tokens are ever in it).
  const detail = (ge?.message ?? ge?.errors?.[0]?.message ?? data?.error_description ?? "").replace(/\s+/g, " ").slice(0, 300);
  const hint = HINTS[reason] ?? HINTS[ge?.status ?? ""];
  const msg = (base: string) => [base, hint, detail && `Google said: "${detail}"`].filter(Boolean).join(" ");
  if (reason === "invalid_grant") return new ProviderError("youtube", 401, "youtube.invalid_grant", "The YouTube connection was revoked or expired; reconnect the account.");
  if (res.status === 401) return new ProviderError("youtube", 401, "youtube.unauthorized", msg(`YouTube rejected the credentials (${what}).`));
  return new ProviderError("youtube", res.status >= 500 ? 503 : 502, `youtube.${reason}`, msg(`YouTube rejected ${what} (${reason}, HTTP ${res.status}).`), res.status >= 500);
}

export class GoogleClient {
  constructor(private readonly cfg: GoogleConfig) {}

  get configured(): boolean {
    return !!(this.cfg.clientId && this.cfg.clientSecret);
  }

  authorizationUrl(state: string, challenge: string): string {
    const q = new URLSearchParams({
      client_id: this.cfg.clientId!,
      redirect_uri: this.cfg.redirectUri,
      response_type: "code",
      scope: YOUTUBE_SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent", // always return a refresh token, even on reconnect
      include_granted_scopes: "false",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return `${this.cfg.authUrl}?${q}`;
  }

  private async token(params: Record<string, string>, what: string): Promise<{ access_token: string; refresh_token?: string; expires_in: number; scope?: string }> {
    const res = await send(
      this.cfg.tokenUrl,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: this.cfg.clientId!, client_secret: this.cfg.clientSecret!, ...params }).toString(),
      },
      what,
    );
    if (!res.ok) throw await failure(res, what);
    return res.json() as never;
  }

  async exchangeCode(code: string, verifier: string): Promise<TokenSet> {
    const t = await this.token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: this.cfg.redirectUri }, "the authorization code");
    if (!t.refresh_token) throw new ProviderError("youtube", 502, "youtube.no_refresh_token", "Google did not return a refresh token; try connecting again.");
    return { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + t.expires_in * 1000, scope: t.scope ?? "" };
  }

  async refresh(t: TokenSet): Promise<TokenSet> {
    const r = await this.token({ grant_type: "refresh_token", refresh_token: t.refresh_token }, "the token refresh");
    return { access_token: r.access_token, refresh_token: r.refresh_token ?? t.refresh_token, expires_at: Date.now() + r.expires_in * 1000, scope: r.scope ?? t.scope };
  }

  /** Revoking the refresh token also revokes its access tokens. 400 for an already-invalid token counts as revoked. */
  async revoke(token: string): Promise<void> {
    const res = await send(`${this.cfg.revokeUrl}?token=${encodeURIComponent(token)}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } }, "revocation");
    if (!res.ok && res.status !== 400) throw await failure(res, "revocation");
  }

  async myChannel(accessToken: string): Promise<{ id: string; title: string }> {
    const res = await send(`${this.cfg.youtubeApiBase}/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${accessToken}` } }, "the channel lookup");
    if (!res.ok) throw await failure(res, "the channel lookup");
    const d = (await res.json()) as { items?: Array<{ id: string; snippet?: { title?: string } }> };
    const c = d.items?.[0];
    if (!c) throw new ProviderError("youtube", 422, "youtube.no_channel", "This Google account has no YouTube channel. Create one, then connect again.");
    return { id: c.id, title: c.snippet?.title ?? c.id };
  }

  /** Starts a resumable upload; returns the session URI (store it before sending any bytes). */
  async startUpload(accessToken: string, size: number, meta: { title: string; description: string; privacy: string }): Promise<string> {
    const res = await send(
      `${this.cfg.youtubeUploadBase}/videos?uploadType=resumable&part=snippet,status`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json; charset=UTF-8",
          "x-upload-content-length": String(size),
          "x-upload-content-type": "video/mp4",
        },
        body: JSON.stringify({ snippet: { title: meta.title, description: meta.description }, status: { privacyStatus: meta.privacy } }),
      },
      "the upload start",
    );
    if (!res.ok) throw await failure(res, "the upload start");
    const loc = res.headers.get("location");
    if (!loc) throw new ProviderError("youtube", 502, "youtube.no_session", "YouTube did not return an upload session.");
    return loc;
  }

  /**
   * Status of a resumable session (PUT, Content-Length 0, Content-Range bytes * /SIZE):
   * done → the original final response (the video id); 308 → bytes stored so far; 404 → the session expired.
   */
  async uploadStatus(accessToken: string, session: string, size: number): Promise<{ done: true; videoId: string } | { done: false; stored: number } | { expired: true }> {
    const res = await send(session, { method: "PUT", headers: { authorization: `Bearer ${accessToken}`, "content-length": "0", "content-range": `bytes */${size}` } }, "the upload status check");
    return this.uploadResult(res, "the upload status check");
  }

  /** Sends one chunk (multiple of 256 KiB except the last). */
  async uploadChunk(accessToken: string, session: string, chunk: Buffer, offset: number, size: number) {
    const res = await send(
      session,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "video/mp4", "content-range": `bytes ${offset}-${offset + chunk.length - 1}/${size}` },
        body: chunk as unknown as BodyInit, // Buffer is a valid fetch body at runtime; the DOM typings want ArrayBuffer-backed views
        timeoutMs: 120_000,
      },
      "the upload",
    );
    return this.uploadResult(res, "the upload");
  }

  private async uploadResult(res: Response, what: string): Promise<{ done: true; videoId: string } | { done: false; stored: number } | { expired: true }> {
    if (res.status === 200 || res.status === 201) {
      const v = (await res.json()) as { id?: string };
      if (!v.id) throw new ProviderError("youtube", 502, "youtube.no_video_id", "YouTube finished the upload without a video id.");
      return { done: true, videoId: v.id };
    }
    if (res.status === 308) {
      const range = res.headers.get("range"); // "bytes=0-999999"; absent = nothing stored
      const m = range && /bytes=0-(\d+)/.exec(range);
      return { done: false, stored: m ? Number(m[1]) + 1 : 0 };
    }
    if (res.status === 404 || res.status === 410) return { expired: true };
    throw await failure(res, what);
  }

  async videoStatus(accessToken: string, videoId: string): Promise<{ uploadStatus: string; failure?: string; processingStatus?: string } | null> {
    const res = await send(`${this.cfg.youtubeApiBase}/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`, { headers: { authorization: `Bearer ${accessToken}` } }, "the video status");
    if (!res.ok) throw await failure(res, "the video status");
    const d = (await res.json()) as {
      items?: Array<{ status?: { uploadStatus?: string; failureReason?: string; rejectionReason?: string }; processingDetails?: { processingStatus?: string } }>;
    };
    const v = d.items?.[0];
    if (!v) return null;
    return {
      uploadStatus: v.status?.uploadStatus ?? "uploaded",
      failure: v.status?.failureReason ?? v.status?.rejectionReason,
      processingStatus: v.processingDetails?.processingStatus,
    };
  }
}
