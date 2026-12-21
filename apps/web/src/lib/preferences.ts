export type Preferences = {
  params: string;
  style: string;
  ratio: "9:16" | "16:9" | "1:1" | "4:5";
  resolution: 720 | 1080 | 1440 | 2160;
  snapping: boolean;
};
export const defaults: Preferences = { params: "", style: "", ratio: "9:16", resolution: 1080, snapping: true };
export function readPreferences(scope: string): Preferences {
  try {
    const p = JSON.parse(localStorage.getItem("studio:preferences:" + scope) ?? "{}");
    return {
      params: typeof p.params === "string" ? p.params : "",
      style: typeof p.style === "string" ? p.style : "",
      ratio: ["9:16", "16:9", "1:1", "4:5"].includes(p.ratio) ? p.ratio : defaults.ratio,
      resolution: [720, 1080, 1440, 2160].includes(p.resolution) ? p.resolution : defaults.resolution,
      snapping: p.snapping !== false,
    };
  } catch {
    return { ...defaults };
  }
}
export function savePreferences(scope: string, value: Partial<Preferences>) {
  const next = { ...readPreferences(scope), ...value };
  localStorage.setItem("studio:preferences:" + scope, JSON.stringify(next));
  return next;
}
export function pickVersion(items: { series_id: string; id: string }[], series: string) {
  return items.find((p) => p.series_id === series)?.id ?? "";
}
export function download(name: string, body: string, type: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function csvRow(fields: (number | string)[]) {
  return fields
    .map((field) => {
      const text = String(field);
      const safe = /^\s*[=+@-]/.test(text) ? "'" + text : text;
      return '"' + safe.replaceAll('"', '""') + '"';
    })
    .join(",");
}
export function contrast(a: string, b: string) {
  function luminance(hex: string) {
    const [r, g, b] = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
