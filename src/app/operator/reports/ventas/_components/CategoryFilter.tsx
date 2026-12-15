"use client";

import { SearchableDimensionFilter } from "./SearchableDimensionFilter";

import type { DimensionChoice } from "@/lib/salesAnalysis/dimensionFilterRows";

export function CategoryFilter({ choices, selected, onApply }: {
  choices: DimensionChoice[];
  selected: string[];
  onApply: (ids: string[]) => void;
}) {
  return (
    <SearchableDimensionFilter
      mode="category"
      choices={choices}
      selected={selected}
      onApply={onApply}
      labelKey="dim.categoria"
      allLabelKey="allCategories"
      countLabelKey="categoryCount"
      clearLabelKey="clearCategories"
    />
  );
}