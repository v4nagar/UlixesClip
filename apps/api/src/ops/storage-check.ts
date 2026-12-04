/**
 * Live storage check: `pnpm storage:check`. Exercises the configured storage backend through the API's own driver,
 * exactly as uploads and downloads use it, then removes what it wrote. Prints no secrets.
 *
 * multipart upload of 3 parts (two in parallel, as browsers send them) -> completion -> SHA-256 of the stored bytes
 * -> size -> full and ranged reads -> random-access reader (YouTube path) -> abandoned upload is discarded -> cleanup.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { loadConfig } from "../config.js";
import { createStorage } from "../storage.js";

const cfg = loadConfig();
const storage = createStorage(cfg);
const MB = 1024 * 1024;
const partSize = 6 * MB;
const sizes = [partSize, partSize, 1234567];
const data = randomBytes(sizes.reduce((a, b) => a + b, 0));
const want = createHash("sha256").update(data).digest("hex");
const dir = `storage-check/${randomUUID()}`;
const key = `${dir}/source`;
let failures = 0;
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${msg}`);
  if (!ok) failures++;
};
const t0 = Date.now();
const secs = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;

console.log(`storage: ${storage.driver}${cfg.s3 ? ` bucket ${cfg.s3.bucket} at ${cfg.s3.endpoint}` : ` dir ${cfg.storageDir}`}`);
try {
  await storage.check();
  check(true, "storage reachable");

  const sessionId = randomUUID();
  const uploadId = await storage.beginMultipart(key);
  const ref = { sessionId, key, uploadId };
  const offset = (n: number) => sizes.slice(0, n - 1).reduce((a, b) => a + b, 0);
  const part = (n: number) => storage.writePart(ref, n, Readable.from([data.subarray(offset(n), offset(n) + sizes[n - 1]!)]), sizes[n - 1]!);
  const [p2, p1] = await Promise.all([part(2), part(1)]);
  const p3 = await part(3);
  check([p1, p2, p3].every((p, i) => p.size === sizes[i]), `3 parts stored (${(data.length / MB).toFixed(1)} MB) in ${secs()}`);

  // A part shorter than declared must be refused, not stored truncated.
  let shortRefused = false;
  try {
    await storage.writePart(ref, 3, Readable.from([data.subarray(0, 1000)]), sizes[2]!);
  } catch {
    shortRefused = true;
  }
  check(shortRefused, "a part shorter than its declared size is refused");
  if (shortRefused) await part(3); // put the good part back

  const done = await storage.completeMultipart(ref, 3, (n) => sizes[n - 1]!);
  check(done.size === data.length && done.sha256 === want, `completed; stored bytes hash to the uploaded SHA-256 (${secs()})`);
  await storage.discardMultipart(ref);
  const again = await storage.completeMultipart(ref, 3, (n) => sizes[n - 1]!);
  check(again.sha256 === want, "completing again after a lost reply is safe (same object)");

  check((await storage.statObject(key))?.size === data.length, "size reported correctly");
  const range = { start: partSize - 10, end: partSize + 9 };
  const chunks: Buffer[] = [];
  for await (const c of await storage.readStream(key, range)) chunks.push(c as Buffer);
  check(Buffer.concat(chunks).equals(data.subarray(range.start, range.end + 1)), "ranged read across a part boundary returns the right bytes (video seeking)");
  const reader = await storage.openReader(key);
  const mid = await reader.read(5 * MB, 3 * MB);
  await reader.close();
  check(reader.size === data.length && mid.equals(data.subarray(5 * MB, 8 * MB)), "random-access reads match (YouTube upload path)");
  check((await storage.statObject(`${key}-missing`)) === null, "missing objects report as missing");

  const abandoned = { sessionId: randomUUID(), key: `${key}-abandoned`, uploadId: await storage.beginMultipart(`${key}-abandoned`) };
  await storage.writePart(abandoned, 1, Readable.from([data.subarray(0, MB)]), MB);
  await storage.discardMultipart(abandoned);
  await storage.discardMultipart(abandoned);
  check((await storage.statObject(abandoned.key)) === null, "an abandoned upload is discarded and leaves no object (twice is harmless)");
} catch (e) {
  const m = e as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  check(false, `${m.name ?? "error"}${m.$metadata?.httpStatusCode ? ` (HTTP ${m.$metadata.httpStatusCode})` : ""}: ${m.message}`);
} finally {
  if (cfg.s3) {
    const c = new S3Client({ endpoint: cfg.s3.endpoint, region: cfg.s3.region, forcePathStyle: true, credentials: { accessKeyId: cfg.s3.accessKeyId, secretAccessKey: cfg.s3.secretAccessKey }, requestChecksumCalculation: "WHEN_REQUIRED" });
    for (const k of [key, `${key}-abandoned`, `${dir}/`, "storage-check/"]) await c.send(new DeleteObjectCommand({ Bucket: cfg.s3.bucket, Key: k })).catch(() => {});
    c.destroy();
  } else if ("deletePrefix" in storage) {
    await (storage as unknown as { deletePrefix(p: string): Promise<void> }).deletePrefix("storage-check");
  }
}
console.log(failures ? `${failures} check(s) FAILED (${secs()})` : `all storage checks passed (${secs()})`);
process.exit(failures ? 1 : 0);
