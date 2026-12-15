import { compareText, stableSortRows, type TableSort } from "@/lib/tableSort";

export const CHART_SORT_COLUMNS = ["code", "name", "type"] as const;
export type ChartSortColumn = (typeof CHART_SORT_COLUMNS)[number];

export type ChartAccountRow = {
  code: string;
  name: string;
  type: string;
  parentCode: string | null;
  level: number;
};

/** Orden por código (jerarquía PUC) — default de la lista. */
export function defaultChartOrder(a: ChartAccountRow, b: ChartAccountRow): number {
  return a.code.localeCompare(b.code);
}

/**
 * Aplica el orden pedido entre hermanos (mismo `parentCode`) y mantiene el
 * árbol: primero la raíz ordenada, luego sus hijos en profundidad.
 */
export function sortChartHierarchy<T extends ChartAccountRow>(
  accounts: readonly T[],
  sort: TableSort<ChartSortColumn>,
): T[] {
  if (!sort) return [...accounts].sort(defaultChartOrder);
  const byParent = new Map<string | null, T[]>();
  for (const a of accounts) {
    const p = a.parentCode;
    const bucket = byParent.get(p) ?? [];
    bucket.push(a);
    byParent.set(p, bucket);
  }
  const tie = (a: ChartAccountRow, b: ChartAccountRow) => defaultChartOrder(a, b);
  const keyOf = (row: ChartAccountRow, col: string) => {
    switch (col as ChartSortColumn) {
      case "code":
        return row.code;
      case "name":
        return row.name;
      case "type":
        return row.type;
      default:
        return null;
    }
  };
  for (const [parent, siblings] of byParent) {
    byParent.set(parent, stableSortRows(siblings, sort, keyOf, tie, tie));
  }
  const out: T[] = [];
  const visit = (parent: string | null) => {
    const kids = byParent.get(parent) ?? [];
    for (const k of kids) {
      out.push(k);
      visit(k.code);
    }
  };
  visit(null);
  return out;
}