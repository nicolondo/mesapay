// Orden de tablas: comparadores puros, ciclo de tres estados (asc → desc →
// default) y parseo seguro de `sort`/`dir` en query strings.
import { z } from "zod";

export type SortDir = "asc" | "desc";

/** `null` = orden por defecto de la lista (no hay columna activa). */
export type TableSort<C extends string> = { column: C; dir: SortDir } | null;

const DIR = z.enum(["asc", "desc"]);

/** Lista cerrada de columnas → schema Zod; desconocidos caen al default. */
export function sortParamsSchema<C extends string>(columns: readonly C[], defaultSort: TableSort<C>) {
  return z
    .object({
      sort: z.string().optional(),
      dir: DIR.optional(),
    })
    .transform((raw): TableSort<C> => {
      const col = raw.sort as C | undefined;
      if (!col || !(columns as readonly string[]).includes(col)) return defaultSort;
      const dir = raw.dir === "desc" ? "desc" : "asc";
      return { column: col, dir };
    });
}

/** Primer toque asc, segundo desc, tercero vuelve al default (`null`). */
export function cycleTableSort<C extends string>(current: TableSort<C>, column: C): TableSort<C> {
  if (current?.column !== column) return { column, dir: "asc" };
  if (current.dir === "asc") return { column, dir: "desc" };
  return null;
}

export function sortDirection<C extends string>(current: TableSort<C>, column: C): SortDir | null {
  return current?.column === column ? current.dir : null;
}

/** Texto: localeCompare sin distinguir tildes ni mayúsculas. */
export function compareText(a: string, b: string, locale = "es"): number {
  return a.localeCompare(b, locale, { sensitivity: "base" });
}

export function compareNumber(a: number, b: number): number {
  return a - b;
}

export function compareDateIso(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return compareText(a, b);
  return ta - tb;
}

export type SortKey = string | number | null;

/**
 * Orden estable: vacíos al final; empate → `tieBreak` (p. ej. id o nombre).
 * `factor` −1 invierte la comparación de valores no vacíos.
 */
export function compareSortKeys(ka: SortKey, kb: SortKey, factor: number, tieBreak: number): number {
  if (ka == null || kb == null) {
    if (ka == null && kb == null) return tieBreak;
    return ka == null ? 1 : -1;
  }
  const base =
    typeof ka === "number" && typeof kb === "number"
      ? ka - kb
      : compareText(String(ka), String(kb));
  return base !== 0 ? base * factor : tieBreak;
}

export function stableSortRows<T>(
  rows: readonly T[],
  sort: TableSort<string>,
  keyOf: (row: T, column: string) => SortKey,
  tieBreak: (a: T, b: T) => number,
  defaultCompare: (a: T, b: T) => number,
): T[] {
  if (!sort) return [...rows].sort(defaultCompare);
  const factor = sort.dir === "desc" ? -1 : 1;
  return [...rows].sort((a, b) => {
    const ka = keyOf(a, sort.column);
    const kb = keyOf(b, sort.column);
    return compareSortKeys(ka, kb, factor, tieBreak(a, b));
  });
}

/** Escribe `sort`/`dir` en URLSearchParams; default → borra ambos. */
export function writeSortParams<C extends string>(
  params: URLSearchParams,
  sort: TableSort<C>,
  keys: { sort?: string; dir?: string } = {},
): void {
  const sk = keys.sort ?? "sort";
  const dk = keys.dir ?? "dir";
  params.delete(sk);
  params.delete(dk);
  if (sort) {
    params.set(sk, sort.column);
    params.set(dk, sort.dir);
  }
}