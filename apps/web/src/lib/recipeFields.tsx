"use client";

import type { RecipeParams } from "./presets";

export function RecipeFields({ value, onChange, disabled }: { value: RecipeParams; onChange: (r: RecipeParams) => void; disabled: boolean }) {
  const set = (p: Partial<RecipeParams>) => onChange({ ...value, ...p });
  return (
    <>
      <div className="grid2">
        <label>
          Spoken language
          <select value={value.language} disabled={disabled} onChange={(e) => set({ language: e.target.value as RecipeParams["language"] })}>
            <option value="en">English</option>
            <option value="hi">Hindi / Hinglish (experimental)</option>
            <option value="auto">Detect automatically</option>
          </select>
        </label>
        <label>
          Aspect ratio
          <select value={value.aspect} disabled={disabled} onChange={(e) => set({ aspect: e.target.value as RecipeParams["aspect"] })}>
            <option value="9:16">9:16 vertical</option>
            <option value="1:1">1:1 square</option>
            <option value="16:9">16:9 landscape</option>
          </select>
        </label>
        <label>
          Shortest clip (seconds)
          <input type="number" min={15} max={180} value={value.clip_min_s} disabled={disabled} onChange={(e) => set({ clip_min_s: Math.round(Number(e.target.value)) })} />
        </label>
        <label>
          Longest clip (seconds)
          <input type="number" min={15} max={180} value={value.clip_max_s} disabled={disabled} onChange={(e) => set({ clip_max_s: Math.round(Number(e.target.value)) })} />
        </label>
        <label>
          Clips to suggest (max)
          <input type="number" min={1} max={10} value={value.max_clips ?? 10} disabled={disabled} onChange={(e) => set({ max_clips: Math.round(Number(e.target.value)) })} />
        </label>
      </div>
      <label>
        Topic focus <span className="hint">Optional: what should the clips be about?</span>
        <textarea
          maxLength={500}
          value={value.prompt ?? ""}
          disabled={disabled}
          onChange={(e) => {
            const { prompt: _drop, ...rest } = value;
            onChange(e.target.value ? { ...rest, prompt: e.target.value } : rest);
          }}
        />
      </label>
    </>
  );
}

export const recipeProblem = (r: RecipeParams): string | null =>
  [r.clip_min_s, r.clip_max_s].some((n) => !Number.isInteger(n) || n < 15 || n > 180)
    ? "Clip lengths must be between 15 and 180 seconds."
    : r.clip_min_s > r.clip_max_s
      ? "Shortest clip must not be longer than the longest clip."
      : r.max_clips !== undefined && (r.max_clips < 1 || r.max_clips > 10)
        ? "Suggest between 1 and 10 clips."
        : null;

