// Orden del plan de cuentas por columna SIN romper la jerarquía — PURA.
//
// Cómo se ordena una jerarquía:
//  · los hermanos (misma madre) se ordenan entre sí por la columna pedida;
//    cada cuenta va seguida de toda su descendencia, ya ordenada igual;
//  · una cuenta cuya madre NO está en la lista (huérfana: la madre se
//    borró, viene filtrada o el plan importado la omitió) se trata como una
//    raíz más y se ordena junto a las raíces;
//  · si los datos traen un ciclo (A madre de B y B de A), lo que no se
//    alcanzó desde una raíz se agrega al final en su orden, sin repetir.
// Garantía: la salida tiene exactamente las mismas cuentas que la entrada.
import { stableSortRows, type SortOptions, type TableSort } from "@/lib/tableSort";

export const CHART_SORT_COLUMNS = ["code", "name", "type"] as const;
export type ChartSortColumn = (typeof CHART_SORT_COLUMNS)[number];

export type ChartAccountRow = {
  code: string;
  name: string;
  type: string;
  parentCode: string | null;
  level: number;
};

/** Orden por código (jerarquía PUC: «11» antes que «1105» y que «2»). */
export function defaultChartOrder(a: ChartAccountRow, b: ChartAccountRow): number {
  return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
}

export type ChartSortOptions = SortOptions & {
  /** Etiqueta visible del tipo («Activo», «Gasto»…): se ordena por lo que se lee. */
  typeLabel?: (type: string) => string;
};

export function sortChartHierarchy<T extends ChartAccountRow>(
  accounts: readonly T[],
  sort: TableSort<ChartSortColumn>,
  options: ChartSortOptions = {},
): T[] {
  if (!sort) return [...accounts].sort(defaultChartOrder);
  const label = options.typeLabel ?? ((x: string) => x);
  const codes = new Set(accounts.map((a) => a.code));
  const ROOT = "\u0000root";
  const byParent = new Map<string, T[]>();
  for (const a of accounts) {
    const parent = a.parentCode && codes.has(a.parentCode) && a.parentCode !== a.code ? a.parentCode : ROOT;
    const bucket = byParent.get(parent) ?? [];
    bucket.push(a);
    byParent.set(parent, bucket);
  }
  const factor = sort.dir === "desc" ? -1 : 1;
  const sortSiblings = (rows: readonly T[]) =>
    sort.column === "code"
      ? // El código no es texto del idioma: comparación por caracteres, como el PUC.
        [...rows].sort((a, b) => factor * defaultChartOrder(a, b))
      : stableSortRows(
          rows,
          sort,
          (row, col) => (col === "name" ? row.name : label(row.type)),
          defaultChartOrder,
          defaultChartOrder,
          options,
        );
  for (const [parent, siblings] of byParent) byParent.set(parent, sortSiblings(siblings));

  const out: T[] = [];
  const seen = new Set<T>();
  const visit = (node: T) => {
    if (seen.has(node)) return;
    seen.add(node);
    out.push(node);
    for (const child of byParent.get(node.code) ?? []) visit(child);
  };
  for (const root of byParent.get(ROOT) ?? []) visit(root);
  // Ciclos u otras rarezas: nada se pierde, va al final ordenado igual.
  if (out.length < accounts.length) {
    const rest = accounts.filter((a) => !seen.has(a));
    for (const a of sortSiblings(rest)) visit(a);
  }
  return out;
}
