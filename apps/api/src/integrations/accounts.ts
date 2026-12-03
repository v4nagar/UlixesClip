import type { Sql, TransactionSql } from "postgres";
import type { Config } from "../config.js";
import { open, seal, type SealKey } from "./seal.js";
import { ProviderError } from "./stripe.js";
import type { GoogleClient, TokenSet } from "./youtube.js";

/** Sealed-token storage for social accounts. Tokens never leave this module in plaintext except to call the provider. */
const aad = (orgId: string, accountId: string) => `social_account:${orgId}:${accountId}`;

export function sealTokens(key: SealKey, orgId: string, accountId: string, t: TokenSet): string {
  return seal(key, JSON.stringify(t), aad(orgId, accountId));
}

export function openTokens(key: SealKey, orgId: string, accountId: string, sealed: string): TokenSet {
  return JSON.parse(open(key, sealed, aad(orgId, accountId))) as TokenSet;
}

export class NeedsReauth extends Error {}

/**
 * A usable access token for the account: refreshes when it expires within 2 minutes and stores the new sealed set.
 * A revoked/expired grant marks the account needs_reauth and throws NeedsReauth.
 */
export async function accessToken(sql: Sql | TransactionSql, cfg: Config, google: GoogleClient, orgId: string, accountId: string, force = false): Promise<string> {
  if (!cfg.tokenKey) throw new NeedsReauth("token key not configured");
  const [a] = await sql<{ status: string; token_ciphertext: string | null }[]>`
    SELECT status, token_ciphertext FROM social_accounts WHERE organization_id = ${orgId} AND id = ${accountId}`;
  if (!a || a.status !== "connected" || !a.token_ciphertext) throw new NeedsReauth("account not connected");
  const t = openTokens(cfg.tokenKey, orgId, accountId, a.token_ciphertext);
  if (!force && t.expires_at - Date.now() > 120_000) return t.access_token;
  try {
    const n = await google.refresh(t);
    await sql`UPDATE social_accounts SET token_ciphertext = ${sealTokens(cfg.tokenKey, orgId, accountId, n)}, access_expires_at = ${new Date(n.expires_at)}, updated_at = now()
              WHERE organization_id = ${orgId} AND id = ${accountId} AND status = 'connected'`;
    return n.access_token;
  } catch (e) {
    if (e instanceof ProviderError && (e.code === "youtube.invalid_grant" || e.status === 401)) {
      await markNeedsReauth(sql, orgId, accountId);
      throw new NeedsReauth(e.message);
    }
    throw e;
  }
}

export async function markNeedsReauth(sql: Sql | TransactionSql, orgId: string, accountId: string) {
  await sql`UPDATE social_accounts SET status = 'needs_reauth', updated_at = now() WHERE organization_id = ${orgId} AND id = ${accountId} AND status = 'connected'`;
  await sql`INSERT INTO audit_events (organization_id, action, resource_type, resource_id) VALUES (${orgId}, 'social.needs_reauth', 'social_account', ${accountId})`;
}
