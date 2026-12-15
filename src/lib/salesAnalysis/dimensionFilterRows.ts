import { matchesSearch } from "./filterSearch";

export type DimensionChoice = { value: string; label: string; parentId: string | null };

export type FilterRow =
  | { kind: "all" | "option"; choice: DimensionChoice; inherited: boolean; contextOnly: boolean }
  | { kind: "selected-hidden"; choice: DimensionChoice };

export function buildDimensionFilterRows({
  choices,
  draft,
  query,
  hierarchical,
  allLabel,
}: {
  choices: DimensionChoice[];
  draft: string[];
  query: string;
  hierarchical: boolean;
  allLabel: string;
}): FilterRow[] {
  const q = query.trim();
  const byValue = new Map(choices.map((c) => [c.value, c]));
  const result: FilterRow[] = [];

  if (q) {
    for (const id of draft) {
      const choice = byValue.get(id);
      if (choice && !matchesSearch(q, choice.label)) {
        result.push({ kind: "selected-hidden", choice });
      }
    }
  }

  if (!q) {
    result.push({ kind: "all", choice: { value: "", label: allLabel, parentId: null }, inherited: false, contextOnly: false });
  }

  if (!hierarchical) {
    for (const choice of choices) {
      if (!matchesSearch(q, choice.label)) continue;
      result.push({ kind: "option", choice, inherited: false, contextOnly: false });
    }
    return result;
  }

  const matched = new Set<string>();
  for (const choice of choices) {
    if (matchesSearch(q, choice.label)) matched.add(choice.value);
  }
  const byId = new Map(choices.map((c) => [c.value, c]));
  const shownParents = new Set<string>();
  for (const choice of choices) {
    if (!matched.has(choice.value)) continue;
    if (choice.parentId !== null && !matched.has(choice.parentId)) {
      const parent = byId.get(choice.parentId);
      if (parent && !shownParents.has(parent.value)) {
        shownParents.add(parent.value);
        result.push({
          kind: "option",
          choice: parent,
          inherited: draft.includes(parent.value),
          contextOnly: true,
        });
      }
    }
    const inherited = choice.parentId !== null && draft.includes(choice.parentId);
    result.push({ kind: "option", choice, inherited, contextOnly: false });
  }
  return result;
}

export function countFilterResults(rows: FilterRow[]): number {
  return rows.filter((r) => r.kind === "option").length;
}