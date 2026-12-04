/**
 * Object storage. Browsers never talk to the storage service directly: the API issues short-lived HMAC-signed URLs
 * (routes/storage.ts) and streams bytes to and from the backend, so authorization, size checks, checksums and
 * immediate revocation of deleted media work the same for every driver (D-002, D-042).
 *
 * - STORAGE_DRIVER=local keeps objects under STORAGE_LOCAL_DIR.
 * - STORAGE_DRIVER=s3 uses an S3-compatible service, e.g. a RunPod network volume (no pre-signed URLs, no
 *   DeleteObjects, parts up to 500 MB: all compatible with this design).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, open as openFile, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { PassThrough, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
  type Part,
} from "@aws-sdk/client-s3";

export interface PartInfo {
  n: number;
  size: number;
  sha256: string;
}

/** One multipart upload: the API's session id, the destination key and the backend's upload id. */
export interface UploadRef {
  sessionId: string;
  key: string;
  uploadId: string;
}

/** Random-access reader for an object (YouTube uploads send it in chunks). */
export interface ObjectReader {
  size: number;
  read(offset: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

export interface S3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export class PartSizeError extends Error {}
/** The backend no longer has the multipart upload (and no completed object): the parts must be sent again. */
export class UploadLostError extends PartSizeError {}
export class ObjectMissingError extends Error {}

const KEY_RE = /^[a-z0-9][a-z0-9/_.-]{0,255}$/;
/** Upload id stored on a session before its multipart upload exists in the backend (S3 creates it on the first part). */
export const PENDING_UPLOAD = "pending";

/** Signed URLs and key validation shared by every driver. */
abstract class SignedUrls {
  constructor(
    protected readonly secret: string,
    protected readonly publicBase: string,
  ) {}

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

  assertKey(key: string): void {
    if (!KEY_RE.test(key) || key.split("/").some((s) => s === "" || s === "." || s === "..")) throw new Error(`invalid object key ${key}`);
  }
}

export interface ObjectStorage {
  readonly driver: "local" | "s3";
  sign(method: string, path: string, exp: number): string;
  verify(method: string, path: string, exp: string | undefined, sig: string | undefined): boolean;
  partUploadUrl(sessionId: string, n: number, ttlSeconds: number): { url: string; expires_at: string };
  downloadUrl(key: string, ttlSeconds: number, filename?: string): { url: string; expires_at: string };
  /** Starts the backend's multipart upload for `key`; returns its id (the local driver needs none). */
  beginMultipart(key: string): Promise<string>;
  /** Streams one part, enforcing an exact expected size; returns its SHA-256. */
  writePart(ref: UploadRef, n: number, body: Readable, expectedSize: number): Promise<PartInfo>;
  /** Assembles parts 1..count (each must have `partSize(n)` bytes) into the object and hashes the stored bytes. */
  completeMultipart(ref: UploadRef, count: number, partSize: (n: number) => number): Promise<{ size: number; sha256: string }>;
  /** Removes staged parts: after completion (no-op for S3) or when the upload is abandoned. Idempotent. */
  discardMultipart(ref: UploadRef): Promise<void>;
  statObject(key: string): Promise<{ size: number } | null>;
  /** Object bytes, optionally an inclusive byte range. */
  readStream(key: string, range?: { start: number; end: number }): Promise<Readable>;
  readText(key: string): Promise<string>;
  openReader(key: string): Promise<ObjectReader>;
  /** Readiness: the storage can be reached and written. Throws with a reason when not. */
  check(): Promise<void>;
}

// ---------------------------------------------------------------- local filesystem

export class LocalStorage extends SignedUrls implements ObjectStorage {
  readonly driver = "local" as const;

  constructor(
    private readonly root: string,
    secret: string,
    publicBase: string,
  ) {
    super(secret, publicBase);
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

  async beginMultipart(): Promise<string> {
    return "local";
  }

  async writePart(ref: UploadRef, n: number, body: Readable, expectedSize: number): Promise<PartInfo> {
    const dir = this.partsDir(ref.sessionId);
    await mkdir(dir, { recursive: true });
    const final = join(dir, `${String(n).padStart(5, "0")}.part`);
    const tmp = `${final}.${process.pid}.${Date.now()}.tmp`;
    const meter = sizeMeter(n, expectedSize);
    try {
      await pipeline(body, meter.stream, createWriteStream(tmp));
      meter.assertComplete();
      await rename(tmp, final);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    return { n, size: meter.size(), sha256: meter.sha256() };
  }

  async listParts(sessionId: string): Promise<number[]> {
    try {
      return (await readdir(this.partsDir(sessionId))).filter((f) => /^\d{5}\.part$/.test(f)).map((f) => Number(f.slice(0, 5)));
    } catch {
      return [];
    }
  }

  async completeMultipart(ref: UploadRef, count: number): Promise<{ size: number; sha256: string }> {
    const dir = this.partsDir(ref.sessionId);
    const dest = this.objectPath(ref.key);
    const hash = createHash("sha256");
    let size = 0;
    if (!(await stat(dir).catch(() => null)) && (await this.statObject(ref.key))) {
      // Completed earlier (the API stopped before recording it): the parts are gone, the object is whole.
      for await (const c of createReadStream(dest)) {
        hash.update(c as Buffer);
        size += (c as Buffer).length;
      }
      return { size, sha256: hash.digest("hex") };
    }
    await mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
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

  async discardMultipart(ref: UploadRef): Promise<void> {
    await rm(this.partsDir(ref.sessionId), { recursive: true, force: true });
  }

  async statObject(key: string): Promise<{ size: number } | null> {
    try {
      const s = await stat(this.objectPath(key));
      return s.isFile() ? { size: s.size } : null;
    } catch {
      return null;
    }
  }

  async readStream(key: string, range?: { start: number; end: number }): Promise<Readable> {
    return createReadStream(this.objectPath(key), range ? { start: range.start, end: range.end } : {});
  }

  async readText(key: string): Promise<string> {
    return readFile(this.objectPath(key), "utf8");
  }

  async openReader(key: string): Promise<ObjectReader> {
    const fh = await openFile(this.objectPath(key), "r");
    const size = (await fh.stat()).size;
    return {
      size,
      read: async (offset, length) => {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh.read(buf, 0, length, offset);
        return buf.subarray(0, bytesRead);
      },
      close: () => fh.close(),
    };
  }

  async deletePrefix(prefix: string): Promise<void> {
    await rm(this.objectPath(prefix), { recursive: true, force: true });
  }

  async check(): Promise<void> {
    await access(this.root, constants.W_OK);
  }
}

// ---------------------------------------------------------------- S3-compatible (RunPod network volume, AWS S3, R2, MinIO)

export class S3Storage extends SignedUrls implements ObjectStorage {
  readonly driver = "s3" as const;
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor(settings: S3Settings, secret: string, publicBase: string, client?: S3Client) {
    super(secret, publicBase);
    this.bucket = settings.bucket;
    this.s3 =
      client ??
      new S3Client({
        endpoint: settings.endpoint,
        region: settings.region,
        forcePathStyle: true,
        credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
        // S3-compatible services do not all accept the SDK's default streaming checksums (aws-chunked).
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
        maxAttempts: 4,
      });
  }

  async beginMultipart(key: string): Promise<string> {
    this.assertKey(key);
    const r = await this.s3.send(new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: "application/octet-stream" }));
    if (!r.UploadId) throw new Error("storage did not return an upload id");
    return r.UploadId;
  }

  async writePart(ref: UploadRef, n: number, body: Readable, expectedSize: number): Promise<PartInfo> {
    const meter = sizeMeter(n, expectedSize);
    // Hash and count the bytes as they stream to the backend; the request declares the exact expected length,
    // so a short body fails instead of storing a truncated part.
    const pass = new PassThrough();
    // If the incoming body ends short (or breaks), the request to the backend would wait forever for the declared
    // remaining bytes: cancel it.
    const ac = new AbortController();
    const piping = pipeline(body, meter.stream, pass).then(
      () => {
        if (meter.size() !== expectedSize) ac.abort();
      },
      (e: unknown) => {
        ac.abort();
        throw e;
      },
    );
    try {
      await Promise.all([
        piping,
        this.s3.send(new UploadPartCommand({ Bucket: this.bucket, Key: ref.key, UploadId: ref.uploadId, PartNumber: n, Body: pass, ContentLength: expectedSize }), {
          abortSignal: ac.signal,
        }),
      ]);
    } catch (e) {
      pass.destroy();
      if (e instanceof PartSizeError) throw e;
      if (meter.size() !== expectedSize && meter.ended()) throw new PartSizeError(`part ${n} has ${meter.size()} bytes, expected ${expectedSize}`);
      throw e;
    }
    meter.assertComplete();
    return { n, size: meter.size(), sha256: meter.sha256() };
  }

  async completeMultipart(ref: UploadRef, count: number, partSize: (n: number) => number): Promise<{ size: number; sha256: string }> {
    let parts: Part[] | null = [];
    try {
      let marker: string | undefined;
      do {
        const r = await this.s3.send(new ListPartsCommand({ Bucket: this.bucket, Key: ref.key, UploadId: ref.uploadId, PartNumberMarker: marker }));
        parts.push(...(r.Parts ?? []));
        marker = r.IsTruncated ? r.NextPartNumberMarker : undefined;
      } while (marker);
    } catch (e) {
      // A completion that succeeded earlier (the API died before recording it) leaves no upload to list.
      if (!isNoSuchUpload(e)) throw e;
      if (!(await this.statObject(ref.key))) throw new UploadLostError("the upload no longer exists in storage");
      parts = null;
    }
    if (parts) {
      const byNumber = new Map(parts.map((p) => [p.PartNumber!, p]));
      for (let n = 1; n <= count; n++) {
        const p = byNumber.get(n);
        if (!p) throw new PartSizeError(`part ${n} is missing in storage`);
        if (p.Size !== partSize(n)) throw new PartSizeError(`part ${n} has ${p.Size} bytes in storage, expected ${partSize(n)}`);
      }
      try {
        await this.s3.send(
          new CompleteMultipartUploadCommand({
            Bucket: this.bucket,
            Key: ref.key,
            UploadId: ref.uploadId,
            MultipartUpload: { Parts: Array.from({ length: count }, (_, i) => ({ PartNumber: i + 1, ETag: byNumber.get(i + 1)!.ETag })) },
          }),
        );
      } catch (e) {
        if (!isNoSuchUpload(e)) throw e;
      }
    }
    // Hash what is actually stored, not what we believe we sent.
    const hash = createHash("sha256");
    let size = 0;
    const src = await this.readStream(ref.key);
    for await (const chunk of src) {
      hash.update(chunk as Buffer);
      size += (chunk as Buffer).length;
    }
    return { size, sha256: hash.digest("hex") };
  }

  async discardMultipart(ref: UploadRef): Promise<void> {
    if (!ref.uploadId || ref.uploadId === PENDING_UPLOAD || ref.uploadId === "local") return;
    try {
      await this.s3.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: ref.key, UploadId: ref.uploadId }));
    } catch (e) {
      if (!isNoSuchUpload(e)) throw e; // already completed or aborted
    }
  }

  async statObject(key: string): Promise<{ size: number } | null> {
    this.assertKey(key);
    try {
      const r = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: Number(r.ContentLength ?? 0) };
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async readStream(key: string, range?: { start: number; end: number }): Promise<Readable> {
    this.assertKey(key);
    try {
      const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: range ? `bytes=${range.start}-${range.end}` : undefined }));
      return r.Body as Readable;
    } catch (e) {
      if (isNotFound(e)) throw new ObjectMissingError(key);
      throw e;
    }
  }

  async readText(key: string): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of await this.readStream(key)) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  async openReader(key: string): Promise<ObjectReader> {
    const st = await this.statObject(key);
    if (!st) throw new ObjectMissingError(key);
    return {
      size: st.size,
      read: async (offset, length) => {
        if (length <= 0) return Buffer.alloc(0);
        const chunks: Buffer[] = [];
        for await (const c of await this.readStream(key, { start: offset, end: Math.min(offset + length, st.size) - 1 })) chunks.push(c as Buffer);
        return Buffer.concat(chunks);
      },
      close: async () => {},
    };
  }

  async check(): Promise<void> {
    await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }
}

// ---------------------------------------------------------------- helpers

function sizeMeter(n: number, expectedSize: number) {
  const hash = createHash("sha256");
  let size = 0;
  let ended = false;
  const stream = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > expectedSize) return cb(new PartSizeError(`part ${n} exceeds expected ${expectedSize} bytes`));
      hash.update(chunk);
      cb(null, chunk);
    },
    flush(cb) {
      ended = true;
      cb();
    },
  });
  return {
    stream,
    size: () => size,
    ended: () => ended,
    sha256: () => hash.digest("hex"),
    assertComplete() {
      if (size !== expectedSize) throw new PartSizeError(`part ${n} has ${size} bytes, expected ${expectedSize}`);
    },
  };
}

function errName(e: unknown): string {
  return (e as { name?: string; Code?: string })?.name ?? (e as { Code?: string })?.Code ?? "";
}
function isNoSuchUpload(e: unknown): boolean {
  return errName(e) === "NoSuchUpload" || (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404;
}
function isNotFound(e: unknown): boolean {
  return ["NotFound", "NoSuchKey"].includes(errName(e)) || (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404;
}

export function createStorage(cfg: { storageDriver: "local" | "s3"; storageDir: string; s3: S3Settings | null; authSecret: string; publicApiBase: string }): ObjectStorage {
  if (cfg.storageDriver === "s3") return new S3Storage(cfg.s3!, cfg.authSecret, cfg.publicApiBase);
  return new LocalStorage(cfg.storageDir, cfg.authSecret, cfg.publicApiBase);
}
