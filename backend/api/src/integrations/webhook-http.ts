import { createHmac, timingSafeEqual } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";

export class DestinationError extends Error {}

/** Conservative IPv4-only public egress. IPv6-only receivers are unsupported for now. */
export function publicIPv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number) as [number, number, number, number];
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}

export function webhookUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new DestinationError("Use a public HTTPS URL."); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search || (url.port && url.port !== "443"))
    throw new DestinationError("Use HTTPS port 443 without credentials, query parameters or a fragment.");
  if (url.hostname.startsWith("[") || (isIP(url.hostname) && !publicIPv4(url.hostname)) ||
    !url.hostname.includes(".") || /\.(localhost|local|internal|test|invalid)\.?$/i.test(url.hostname))
    throw new DestinationError("The destination must be a public IPv4 host.");
  return url;
}

export async function resolveDestination(url: URL, resolve?: (host: string) => Promise<string[]>): Promise<string> {
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  const addresses = isIP(url.hostname) ? [url.hostname] : await (resolve ?? ((host) => resolver.resolve4(host)))(url.hostname);
  if (!addresses.length || addresses.some((ip) => !publicIPv4(ip))) throw new DestinationError("Destination resolved to a non-public address.");
  return addresses[0]!;
}

export function webhookSignature(secret: string, body: string, timestamp: number): string {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** Receiver helper: also deduplicate body.id transactionally after this check. */
export function verifyWebhook(secret: string, body: string, header: string, now = Math.floor(Date.now() / 1000)): boolean {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!m || Math.abs(now - Number(m[1])) > 300) return false;
  return timingSafeEqual(Buffer.from(webhookSignature(secret, body, Number(m[1])).split("v1=")[1]!, "hex"), Buffer.from(m[2]!, "hex"));
}

export type WebhookSender = (url: string, body: string, headers: Record<string, string>) => Promise<number>;
export const sendWebhook: WebhookSender = async (raw, body, headers) => {
  const url = webhookUrl(raw);
  // Resolve on EVERY attempt; pin the checked address to the socket (no second DNS lookup).
  const address = await resolveDestination(url);
  return new Promise<number>((resolve, reject) => {
    const req = request(url, {
      method: "POST", agent: false, family: 4,
      lookup: (_host, _options, cb) => cb(null, address, 4),
      headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "UlixesClip-Webhooks/1" },
      maxHeaderSize: 8192,
    }, (res) => {
      // Never follow redirects, buffer response bodies or store receiver-controlled messages.
      const status = res.statusCode ?? 0;
      res.destroy();
      resolve(status);
    });
    const timer = setTimeout(() => req.destroy(new Error("webhook timeout")), 10_000);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end(body);
  });
};
