import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({ request: vi.fn(), resolve4: vi.fn() }));
vi.mock("node:https", () => ({ request: fakes.request }));
vi.mock("node:dns/promises", () => ({ Resolver: class { resolve4 = fakes.resolve4; } }));
import { sendWebhook } from "../../src/integrations/webhook-http.js";

describe("webhook HTTPS transport", () => {
  it("pins the checked IP while preserving the TLS hostname, posts exact bytes, and does not follow redirects", async () => {
    fakes.resolve4.mockResolvedValue(["8.8.8.8"]);
    let options: Record<string, any>;
    let posted: string;
    const destroy = vi.fn();
    fakes.request.mockImplementation((url, opts, callback) => {
      expect(url.hostname).toBe("example.com");
      options = opts;
      const req = new EventEmitter() as EventEmitter & { end: (body: string) => void };
      req.end = (body) => { posted = body; callback({ statusCode: 302, headers: { location: "https://127.0.0.1/" }, destroy }); req.emit("close"); };
      return req;
    });
    const body = '{"text":"हिन्दी"}';
    await expect(sendWebhook("https://example.com/hook", body, { "x-ulixes-event-id": "e" })).resolves.toBe(302);
    expect(posted!).toBe(body);
    expect(options!.headers["content-length"]).toBe(Buffer.byteLength(body));
    expect(options!.agent).toBe(false);
    const lookup = vi.fn(); options!.lookup("example.com", {}, lookup);
    expect(lookup).toHaveBeenCalledWith(null, "8.8.8.8", 4);
    expect(fakes.request).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledOnce();
  });
  it("opens no socket when DNS resolves to private space", async () => {
    fakes.request.mockClear(); fakes.resolve4.mockResolvedValue(["169.254.169.254"]);
    await expect(sendWebhook("https://example.com/hook", "{}", {})).rejects.toThrow();
    expect(fakes.request).not.toHaveBeenCalled();
  });
});
