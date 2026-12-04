import { describe, expect, it, vi } from "vitest";
import { publicIPv4, resolveDestination, verifyWebhook, webhookSignature, webhookUrl } from "../../src/integrations/webhook-http.js";
import { retrySeconds } from "../../src/integrations/webhooks.js";

describe("outbound webhook security", () => {
  it("signs exact raw bytes and rejects alteration, stale/future signatures and malformed headers", () => {
    const body = '{"id":"event-1","text":"हिन्दी"}';
    const header = webhookSignature("test-secret", body, 1000);
    expect(verifyWebhook("test-secret", body, header, 1001)).toBe(true);
    expect(verifyWebhook("test-secret", body + " ", header, 1001)).toBe(false);
    expect(verifyWebhook("wrong", body, header, 1001)).toBe(false);
    expect(verifyWebhook("test-secret", body, header, 1301)).toBe(false);
    expect(verifyWebhook("test-secret", body, header, 699)).toBe(false);
    for (const h of ["", "t=NaN,v1=x", header + ",v1=abc", "t=1000,v1=ff"]) expect(verifyWebhook("test-secret", body, h, 1001)).toBe(false);
  });
  it("blocks local, private, reserved, mapped and alternative address forms", () => {
    for (const ip of ["0.0.0.0", "127.0.0.1", "10.1.2.3", "172.16.1.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "192.0.0.9", "192.0.2.1", "198.18.1.1", "198.51.100.2", "203.0.113.1", "224.1.1.1", "255.255.255.255", "::1", "::ffff:127.0.0.1"]) expect(publicIPv4(ip), ip).toBe(false);
    for (const url of ["http://example.com", "https://example.com:8443", "https://x:y@example.com", "https://example.com/?key=x", "https://example.com/#x", "https://localhost", "https://foo.local", "https://2130706433", "https://0x7f000001", "https://[::1]", "https://[::ffff:127.0.0.1]"]) expect(() => webhookUrl(url), url).toThrow();
    expect(publicIPv4("8.8.8.8")).toBe(true);
    expect(webhookUrl("https://example.com/hook").pathname).toBe("/hook");
  });
  it("revalidates all DNS answers on each attempt (rebinding and mixed answers)", async () => {
    const dns = vi.fn().mockResolvedValueOnce(["8.8.8.8"]).mockResolvedValueOnce(["127.0.0.1"]);
    const url = webhookUrl("https://example.com/hook");
    await expect(resolveDestination(url, dns)).resolves.toBe("8.8.8.8");
    await expect(resolveDestination(url, dns)).rejects.toThrow();
    await expect(resolveDestination(url, async () => ["8.8.8.8", "10.0.0.1"])).rejects.toThrow();
    await expect(resolveDestination(url, async () => [])).rejects.toThrow();
  });
  it("uses bounded exponential backoff", () => {
    expect(Array.from({ length: 8 }, (_, i) => retrySeconds(i + 1))).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600]);
  });
});
