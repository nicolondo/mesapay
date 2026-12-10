// La tabla de Insumos — LÓGICA PURA de ordenar y exportar, sin React ni BD.
//
// La lista densa de «Configuración › Insumos» es una tabla con encabezados
// que ordenan. Acá vive el criterio de cada columna y el CSV de la selección;
// la pantalla solo pinta.
//
// Dos reglas que valen para TODAS las columnas:
//  · lo que NO tiene valor (sin categoría, sin costo, sin impuesto) va al
//    final, suba o baje el orden: «no se sabe» no es ni el mayor ni el menor;
//  · los empates se desempatan por nombre, para que el orden sea estable y
//    la selección por rango con Shift signifique siempre lo mismo.

import { encodeLineTax } from "./purchaseLineTax";
import { REFERENCE_PRICE_QTY_BASE } from "./ingredientPrice";
import type { EffectiveIngredientTax } from "./ingredientTax";
import type { MeasureKind } from "./units";
import { buildReportCsv, type CsvValue } from "./reports/csv";

/** Lo que la tabla necesita de un insumo para ordenar y exportar. */
export type IngredientTableRow = {
  id: string;
  name: string;
  category: string | null;
  measureKind: MeasureKind;
  active: boolean;
  trackInventory: boolean;
  sku: string | null;
  barcode: string | null;
  /** Costo usado en recetas por unidad BASE (g/ml/milésima de unidad). */
  costPerBase: number | null;
  suppliers: number;
  /** Impuesto efectivo (definido en el insumo o el de su última compra). */
  tax: EffectiveIngredientTax | null;
};

export const INGREDIENT_SORT_COLUMNS = [
  "name",
  "category",
  "measure",
  "tax",
  "cost",
  "suppliers",
  "status",
] as const;

export type IngredientSortColumn = (typeof INGREDIENT_SORT_COLUMNS)[number];
export type IngredientSort = { column: IngredientSortColumn; dir: "asc" | "desc" };

export const DEFAULT_INGREDIENT_SORT: IngredientSort = { column: "name", dir: "asc" };

/** Clic en un encabezado: columna nueva ⇒ ascendente; la misma ⇒ alterna. */
export function nextIngredientSort(current: IngredientSort, column: IngredientSortColumn): IngredientSort {
  return column === current.column
    ? { column, dir: current.dir === "asc" ? "desc" : "asc" }
    : { column, dir: "asc" };
}

const MEASURE_ORDER: Record<MeasureKind, number> = { mass: 0, volume: 1, count: 2 };

/**
 * Valor comparable de una columna. `null` = «no se sabe» y va al final.
 * El impuesto se ordena como el selector de la compra: sin impuesto, cada
 * tarifa, y después las que además llevan consumo.
 */
function sortKey(row: IngredientTableRow, column: IngredientSortColumn): string | number | null {
  switch (column) {
    case "name":
      return row.name;
    case "category":
      return row.category;
    case "measure":
      return MEASURE_ORDER[row.measureKind];
    case "tax":
      return row.tax ? Number(row.tax.choice.inc) * 1000 + row.tax.choice.ivaPct : null;
    case "cost":
      return row.costPerBase;
    case "suppliers":
      return row.suppliers;
    case "status":
      // Activo e inventariable primero; archivado al final.
      return (row.active ? 0 : 2) + (row.trackInventory ? 0 : 1);
  }
}

/** Ordena una COPIA por la columna pedida. No toca la lista que recibe. */
export function sortIngredientRows(
  rows: readonly IngredientTableRow[],
  sort: IngredientSort,
): IngredientTableRow[] {
  const factor = sort.dir === "desc" ? -1 : 1;
  return [...rows].sort((a, b) => {
    const ka = sortKey(a, sort.column);
    const kb = sortKey(b, sort.column);
    // Sin valor: siempre al final, no importa la dirección.
    if (ka == null || kb == null) {
      if (ka == null && kb == null) return a.name.localeCompare(b.name);
      return ka == null ? 1 : -1;
    }
    const cmp = typeof ka === "number" && typeof kb === "number" ? ka - kb : String(ka).localeCompare(String(kb));
    return cmp !== 0 ? cmp * factor : a.name.localeCompare(b.name);
  });
}

/** Textos que el CSV necesita y que dependen del idioma. */
export type IngredientCsvLabels = {
  /** Encabezados, en el orden de las columnas de la tabla. */
  headers: string[];
  tax: (row: IngredientTableRow) => string;
  measure: (row: IngredientTableRow) => string;
  status: (row: IngredientTableRow) => string;
};

/**
 * CSV de los insumos seleccionados, con las columnas de la tabla y en el
 * orden que se está viendo. Usa el dialecto de los reportes del proyecto
 * (separador `;`, coma decimal, BOM y guardia contra fórmulas), así el
 * contador lo abre en Excel sin asistente.
 */
export function ingredientsCsv(
  rows: readonly IngredientTableRow[],
  labels: IngredientCsvLabels,
): string {
  return buildReportCsv({
    headers: labels.headers,
    rows: rows.map((row): CsvValue[] => [
      row.name,
      row.sku ?? row.barcode ?? "",
      row.category ?? "",
      labels.measure(row),
      labels.tax(row),
      // Un `number` del dialecto son CENTAVOS: el costo por kg/L/un.
      row.costPerBase == null ? null : Math.round(row.costPerBase * REFERENCE_PRICE_QTY_BASE),
      String(row.suppliers),
      labels.status(row),
    ]),
  });
}
