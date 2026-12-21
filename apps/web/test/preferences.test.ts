import { expect, it, vi, afterEach } from "vitest";
import { contrast, csvRow, readPreferences, savePreferences, pickVersion, defaults } from "../src/lib/preferences";

afterEach(() => {
  vi.unstubAllGlobals();
});
it("stores independent workspace preferences and keeps unrelated choices", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k),
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  savePreferences("a:b", { params: "r", ratio: "1:1" });
  savePreferences("a:b", { style: "k", snapping: false });
  expect(readPreferences("a:b")).toMatchObject({ params: "r", style: "k", ratio: "1:1", snapping: false });
  expect(readPreferences("a:c")).toEqual(defaults);
  expect(readPreferences("d:b")).toEqual(defaults);
});
it("rejects invalid resolution and aspect ratio without dropping the selected recipe", () => {
  vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ resolution: 1, ratio: "bad", params: "abc" }) });
  expect(readPreferences("u:w")).toEqual({ ...defaults, params: "abc" });
});
it("uses the live version of a series and ignores missing presets", () => {
  const items = [{ series_id: "a", id: "v2" }];
  expect(pickVersion(items, "a")).toBe("v2");
  expect(pickVersion(items, "archived")).toBe("");
});
it("quotes CSV fields and treats formulas as plain text", () => {
  expect(csvRow(["  =1+1", 'a,"b"', 4])).toBe('"\'  =1+1","a,""b""","4"');
});
it("computes caption contrast for opposite and matching colors", () => {
  expect(contrast("#000000", "#FFFFFF")).toBeCloseTo(21);
  expect(contrast("#777777", "#777777")).toBe(1);
});
