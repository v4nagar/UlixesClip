import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM sealing for OAuth tokens and upload-session capability URLs at rest (spec §12, §14).
 * Format: `<key id>.<iv b64url>.<tag b64url>.<ciphertext b64url>`. The key id lets a rotated key coexist with old rows.
 * The associated data binds a ciphertext to its row (e.g. "social_account:<org>:<id>"), so a sealed token copied into
 * another row does not open.
 */
export interface SealKey {
  id: string;
  key: Buffer;
}

export function seal(k: SealKey, plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k.key, iv);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return [k.id, iv.toString("base64url"), c.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

export function open(k: SealKey, sealed: string, aad: string): string {
  const [id, iv, tag, body] = sealed.split(".");
  if (id !== k.id || !iv || !tag || body === undefined) throw new Error("sealed value uses an unknown key or format");
  const d = createDecipheriv("aes-256-gcm", k.key, Buffer.from(iv, "base64url"));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(body, "base64url")), d.final()]).toString("utf8");
}
