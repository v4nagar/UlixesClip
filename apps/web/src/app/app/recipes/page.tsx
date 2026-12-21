"use client";

import { useState } from "react";
import { DEFAULT_RECIPE, describeRecipe, PresetLibrary, type RecipeParams } from "@/lib/presets";
import { RecipeFields, recipeProblem } from "@/lib/recipeFields";

function RecipeEditor(props: Parameters<typeof RecipeFields>[0]) {
  const [minutes, setMinutes] = useState("10");
  const { clip_min_s: min, clip_max_s: max, max_clips: limit = 10 } = props.value;
  const seconds = Number(minutes) * 60;
  const count = Math.min(limit, Math.floor(seconds / min));
  return (
    <>
      <RecipeFields {...props} />
      <details className="card">
        <summary style={{ cursor: "pointer" }}>Plan clip lengths</summary>
        <div className="row" style={{ marginTop: 12 }}>
          <label>
            Example source (minutes)
            <input
              type="number"
              value={minutes}
              min={0}
              step="any"
              disabled={props.disabled}
              onChange={(e) => setMinutes(e.target.value)}
            />
          </label>
          <div style={{ flex: "1 1 200px" }} aria-live="polite">
            {recipeProblem(props.value) || !(seconds > 0) ? (
              "Enter a valid length and recipe."
            ) : count === 0 ? (
              "This source is shorter than one clip."
            ) : (
              <>
                <strong>
                  Up to {count} non-overlapping clip{count === 1 ? "" : "s"}
                </strong>
                <div className="sub">
                  At that count, {min * count}–{Math.floor(Math.min(seconds, max * count))} seconds of footage could
                  fit. Actual suggestions depend on the content.
                </div>
              </>
            )}
          </div>
        </div>
      </details>
    </>
  );
}
export default function RecipesPage() {
  return (
    <PresetLibrary<RecipeParams>
      path="/v1/recipes"
      field="params"
      title="Recipes"
      noun="recipe"
      intro="Saved processing settings to reuse when creating projects. Existing projects keep their original version when you edit a recipe."
      initial={DEFAULT_RECIPE}
      describe={describeRecipe}
      starters={[
        {
          name: "Quick highlights",
          description: "9:16 · 15–30s · up to 8 clips",
          body: { ...DEFAULT_RECIPE, clip_min_s: 15, clip_max_s: 30, max_clips: 8 },
        },
        {
          name: "Square interviews",
          description: "1:1 · 30–60s · up to 5 clips",
          body: { ...DEFAULT_RECIPE, aspect: "1:1", max_clips: 5 },
        },
        {
          name: "Lesson excerpts",
          description: "16:9 · 60–120s · up to 4 clips",
          body: { ...DEFAULT_RECIPE, aspect: "16:9", clip_min_s: 60, clip_max_s: 120, max_clips: 4 },
        },
      ]}
      Editor={RecipeEditor}
      validate={recipeProblem}
    />
  );
}
