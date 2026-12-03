"use client";

import { DEFAULT_RECIPE, describeRecipe, PresetLibrary, type RecipeParams } from "@/lib/presets";
import { RecipeFields, recipeProblem } from "@/lib/recipeFields";

export default function RecipesPage() {
  return (
    <PresetLibrary<RecipeParams>
      path="/v1/recipes"
      field="params"
      title="Recipes"
      noun="recipe"
      intro="Saved processing settings to reuse when creating projects. Editing a recipe saves a new version; existing projects keep the version they used."
      initial={DEFAULT_RECIPE}
      describe={describeRecipe}
      Editor={RecipeFields}
      validate={recipeProblem}
    />
  );
}
