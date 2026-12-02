import { describe, expect, it } from "vitest";
import { loadMigrations } from "../../src/migrate.js";

describe("migration files", () => {
  it("are ordered, uniquely versioned and checksummed", () => {
    const ms = loadMigrations();
    expect(ms.length).toBeGreaterThan(0);
    const versions = ms.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    expect([...versions].sort()).toEqual(versions);
    for (const m of ms) expect(m.checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});
