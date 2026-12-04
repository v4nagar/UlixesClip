/**
 * Object storage. STORAGE_DRIVER=local keeps private objects under STORAGE_LOCAL_DIR and serves them
 * only through short-lived HMAC-signed URLs handled by routes/storage.ts. The interface mirrors S3
 * multipart semantics so an S3 driver can replace it (docs/DECISIONS.md D-002).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

export interface PartInfo {
  n: number;
  size: number;
  sha256: string;
}

const KEY_RE = /^[a-z0-9][a-z0-9/_.-]{0,255}$/;

export class LocalStorage {
  constructor(
    private readonly root: string,
    private readonly secret: string,
    private readonly publicBase: string,
  ) {}

  // ---------------------------------------------------------------- signing
  sign(method: string, path: string, exp: number): string {
    return createHmac("sha256", this.secret).update(`${method}\n${path}\n${exp}`).digest("base64url");
  }

  verify(method: string, path: string, exp: string | undefined, sig: string | undefined): boolean {
    const e = Number(exp);
    if (!Number.isInteger(e) || e < Math.floor(Date.now() / 1000) || typeof sig !== "string") return false;
    const want = Buffer.from(this.sign(method, path, e));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  private signedUrl(method: string, path: string, ttlSeconds: number, extra = ""): { url: string; expires_at: string } {
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    return { url: `${this.publicBase}${path}?exp=${exp}&sig=${this.sign(method, path, exp)}${extra}`, expires_at: new Date(exp * 1000).toISOString() };
  }

  partUploadUrl(sessionId: string, n: number, ttlSeconds: number) {
    return this.signedUrl("PUT", `/storage/parts/${sessionId}/${n}`, ttlSeconds);
  }

  downloadUrl(key: string, ttlSeconds: number, filename?: string) {
    this.assertKey(key);
    const extra = filename ? `&name=${encodeURIComponent(filename)}` : "";
    return this.signedUrl("GET", `/storage/objects/${key}`, ttlSeconds, extra);
  }

  // ---------------------------------------------------------------- paths
  assertKey(key: string): void {
    if (!KEY_RE.test(key) || key.split("/").some((s) => s === "" || s === "." || s === "..")) throw new Error(`invalid object key ${key}`);
  }

  objectPath(key: string): string {
    this.assertKey(key);
    const p = resolve(this.root, "objects", ...key.split("/"));
    if (!p.startsWith(resolve(this.root, "objects") + sep)) throw new Error("object key escapes storage root");
    return p;
  }

  private partsDir(sessionId: string): string {
    if (!/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error("invalid session id");
    return join(this.root, "multipart", sessionId);
  }

  // ---------------------------------------------------------------- multipart
  /** Streams one part to disk atomically, enforcing an exact expected size. */
  async writePart(sessionId: string, n: number, body: Readable, expectedSize: number): Promise<PartInfo> {
    const dir = this.partsDir(sessionId);
    await mkdir(dir, { recursive: true });
    const final = join(dir, `${String(n).padStart(5, "0")}.part`);
    const tmp = `${final}.${process.pid}.${Date.now()}.tmp`;
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        if (size > expectedSize) return cb(new PartSizeError(`part ${n} exceeds expected ${expectedSize} bytes`));
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(body, meter, createWriteStream(tmp));
      if (size !== expectedSize) throw new PartSizeError(`part ${n} has ${size} bytes, expected ${expectedSize}`);
      await rename(tmp, final);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    return { n, size, sha256: hash.digest("hex") };
  }

  async listParts(sessionId: string): Promise<number[]> {
    try {
      return (await readdir(this.partsDir(sessionId))).filter((f) => /^\d{5}\.part$/.test(f)).map((f) => Number(f.slice(0, 5)));
    } catch {
      return [];
    }
  }

  /** Concatenates parts 1..count into the object key, computing the whole-object SHA-256. */
  async completeMultipart(sessionId: string, count: number, key: string): Promise<{ size: number; sha256: string }> {
    const dir = this.partsDir(sessionId);
    const dest = this.objectPath(key);
    await mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    const hash = createHash("sha256");
    let size = 0;
    const out = createWriteStream(tmp);
    try {
      for (let n = 1; n <= count; n++) {
        const src = createReadStream(join(dir, `${String(n).padStart(5, "0")}.part`));
        src.on("data", (c) => {
          hash.update(c as Buffer);
          size += (c as Buffer).length;
        });
        await pipeline(src, out, { end: n === count });
      }
      await rename(tmp, dest);
    } catch (e) {
      out.destroy();
      await rm(tmp, { force: true });
      throw e;
    }
    await rm(dir, { recursive: true, force: true });
    return { size, sha256: hash.digest("hex") };
  }

  async abortMultipart(sessionId: string): Promise<void> {
    await rm(this.partsDir(sessionId), { recursive: true, force: true });
  }

  async statObject(key: string): Promise<{ size: number } | null> {
    try {
      const s = await stat(this.objectPath(key));
      return s.isFile() ? { size: s.size } : null;
    } catch {
      return null;
    }
  }

  async deletePrefix(prefix: string): Promise<void> {
    await rm(this.objectPath(prefix), { recursive: true, force: true });
  }
}

export class PartSizeError extends Error {}
