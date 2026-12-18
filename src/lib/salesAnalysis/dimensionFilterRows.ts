import { matchesSearch } from "./filterSearch";

export type DimensionChoice = {
  value: string;
  label: string;
  parentId: string | null;
  /** Seleccionado que ya no corresponde al resto de filtros (p. ej. un
   * producto fuera de la categoría elegida): se muestra para poder quitarlo. */
  outside?: boolean;
};

export type FilterRow =
  | { kind: "all" | "option"; choice: DimensionChoice; inherited: boolean; contextOnly: boolean }
  | { kind: "selected-hidden"; choice: DimensionChoice }
  | { kind: "separator" };

/** Opciones visibles de una sección jerárquica (orden = el de `choices`). */
function hierarchicalOptions(choices: DimensionChoice[], draft: string[], allowed: Set<string>): FilterRow[] {
  const result: FilterRow[] = [];
  const byId = new Map(choices.map((c) => [c.value, c]));
  const shownParents = new Set<string>();
  for (const choice of choices) {
    if (!allowed.has(choice.value)) continue;
    if (choice.parentId !== null && !allowed.has(choice.parentId)) {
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

function pinnedIds(applied: string[], choices: DimensionChoice[], hierarchical: boolean): Set<string> {
  const appliedSet = new Set(applied);
  const pinned = new Set<string>();
  if (!hierarchical) {
    for (const id of applied) pinned.add(id);
    return pinned;
  }
  for (const choice of choices) {
    if (appliedSet.has(choice.value)) pinned.add(choice.value);
    if (choice.parentId && appliedSet.has(choice.parentId)) pinned.add(choice.value);
  }
  return pinned;
}

/** Sección superior sin búsqueda: sólo aplicadas (sin padres de contexto). */
function flatPinnedOptions(choices: DimensionChoice[], draft: string[], pinned: Set<string>): FilterRow[] {
  const result: FilterRow[] = [];
  for (const choice of choices) {
    if (!pinned.has(choice.value)) continue;
    const inherited = choice.parentId !== null && draft.includes(choice.parentId);
    result.push({ kind: "option", choice, inherited, contextOnly: false });
  }
  return result;
}

export function buildDimensionFilterRows({
  choices,
  draft,
  applied,
  query,
  hierarchical,
  allLabel,
}: {
  choices: DimensionChoice[];
  draft: string[];
  /** Selección aplicada al abrir el panel: fija el orden hasta cerrar. */
  applied?: string[];
  query: string;
  hierarchical: boolean;
  allLabel: string;
}): FilterRow[] {
  const q = query.trim();
  const byValue = new Map(choices.map((c) => [c.value, c]));
  const result: FilterRow[] = [];

  // Padres que la búsqueda mostrará como contexto de una subcategoría: no se
  // repiten además como «seleccionado oculto».
  const contextParents = new Set<string>();
  if (q && hierarchical) {
    for (const choice of choices) {
      if (choice.parentId !== null && matchesSearch(q, choice.label)) {
        const parent = byValue.get(choice.parentId);
        if (parent && !matchesSearch(q, parent.label)) contextParents.add(parent.value);
      }
    }
  }
  if (q) {
    for (const id of draft) {
      const choice = byValue.get(id);
      if (choice && !matchesSearch(q, choice.label) && !contextParents.has(choice.value)) {
        result.push({ kind: "selected-hidden", choice });
      }
    }
  }

  if (!q) {
    result.push({ kind: "all", choice: { value: "", label: allLabel, parentId: null }, inherited: false, contextOnly: false });
    const pinned = pinnedIds(applied ?? [], choices, hierarchical);
    if (!hierarchical) {
      const pinnedChoices = choices.filter((c) => pinned.has(c.value));
      const restChoices = choices.filter((c) => !pinned.has(c.value));
      for (const choice of pinnedChoices) {
        result.push({ kind: "option", choice, inherited: false, contextOnly: false });
      }
      if (pinnedChoices.length > 0 && restChoices.length > 0) result.push({ kind: "separator" });
      for (const choice of restChoices) {
        result.push({ kind: "option", choice, inherited: false, contextOnly: false });
      }
      return result;
    }
    const unpinned = new Set(choices.map((c) => c.value));
    for (const id of pinned) unpinned.delete(id);
    // Los padres de contexto en la zona superior siguen siendo opciones normales abajo.
    const pinnedRows = flatPinnedOptions(choices, draft, pinned);
    const restRows = hierarchicalOptions(choices, draft, unpinned);
    result.push(...pinnedRows);
    if (pinnedRows.length > 0 && restRows.length > 0) result.push({ kind: "separator" });
    result.push(...restRows);
    return result;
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

/** Coincidencias de la búsqueda (sin contar los padres que sólo dan contexto). */
export function countFilterResults(rows: FilterRow[]): number {
  return rows.filter((r) => r.kind === "option" && !r.contextOnly).length;
}

/**
 * Texto del botón. Nunca «Todos» con algo seleccionado: si un id no está
 * entre las opciones (no debería, ver `outside`), se cuenta igual.
 */
export function selectionSummary(
  choices: DimensionChoice[],
  selected: string[],
  labels: { all: string; count: (n: number) => string },
): string {
  if (!selected.length) return labels.all;
  if (selected.length > 1) return labels.count(selected.length);
  return choices.find((c) => c.value === selected[0])?.label ?? labels.count(1);
}

/**
 * Marca o desmarca una opción. Marcar una categoría padre quita sus hijas
 * (ya incluidas). Con `max` opciones marcadas no se añaden más: la URL sólo
 * admite ese número (`MAX_DIMENSION_FILTER_IDS`) y las demás se perderían
 * en silencio.
 */
export function toggleDraft(
  draft: string[],
  choice: DimensionChoice,
  choices: DimensionChoice[],
  { hierarchical, max }: { hierarchical: boolean; max: number },
): { draft: string[]; limited: boolean } {
  if (draft.includes(choice.value)) return { draft: draft.filter((id) => id !== choice.value), limited: false };
  const base = hierarchical
    ? draft.filter((id) => !choices.some((c) => c.value === id && c.parentId === choice.value))
    : draft;
  if (base.length >= max) return { draft, limited: true };
  return { draft: [...base, choice.value], limited: false };
}

/**
 * Fila que tiene el foco: la propia fila o cualquier elemento dentro de ella
 * (un clic con el ratón puede dejar el foco en la casilla interior).
 */
export function focusedRowIndex<T extends { contains(other: unknown): boolean }>(rows: T[], active: unknown): number {
  if (!active) return -1;
  return rows.findIndex((row) => row === active || row.contains(active));
}
