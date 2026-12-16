// Orden de tablas: comparadores puros, ciclo de tres estados (asc → desc →
// default) y lectura TOLERANTE de `sort`/`dir` en query strings: un valor
// desconocido, vacío o mal formado nunca es un error, cae al orden por
// defecto (o a «asc» si solo falla la dirección).

export type SortDir = "asc" | "desc";

/** `null` = orden por defecto de la lista (no hay columna activa). */
export type TableSort<C extends string> = { column: C; dir: SortDir } | null;

/**
 * Lee `sort`/`dir` sin lanzar nunca. Columna fuera de la lista cerrada (o
 * ausente, vacía, repetida) → `defaultSort`; `dir` distinto de `desc` → asc.
 */
export function parseSortParams<C extends string>(
  columns: readonly C[],
  defaultSort: TableSort<C>,
  raw: { sort?: unknown; dir?: unknown },
): TableSort<C> {
  const col = typeof raw.sort === "string" ? raw.sort.trim() : "";
  if (!col || !(columns as readonly string[]).includes(col)) return defaultSort;
  const dir = typeof raw.dir === "string" && raw.dir.trim().toLowerCase() === "desc" ? "desc" : "asc";
  return { column: col as C, dir };
}

/** Atajo para `URLSearchParams` (APIs y páginas). */
export function sortFromSearchParams<C extends string>(
  columns: readonly C[],
  defaultSort: TableSort<C>,
  sp: URLSearchParams,
): TableSort<C> {
  return parseSortParams(columns, defaultSort, { sort: sp.get("sort"), dir: sp.get("dir") });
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

const collators = new Map<string, Intl.Collator>();

/** Comparador de texto del idioma activo (sin distinguir tildes ni mayúsculas). */
export function textCollator(locale = "es"): Intl.Collator {
  let c = collators.get(locale);
  if (!c) {
    c = new Intl.Collator(locale, { sensitivity: "base" });
    collators.set(locale, c);
  }
  return c;
}

/** Texto en el idioma dado (por defecto español). */
export function compareText(a: string, b: string, locale = "es"): number {
  return textCollator(locale).compare(a, b);
}

export function compareNumber(a: number, b: number): number {
  return a - b;
}

/** Fecha ISO → milisegundos; inválida → null (va al final, como un vacío). */
export function dateKey(iso: string | Date | null | undefined): number | null {
  if (iso == null) return null;
  const t = iso instanceof Date ? iso.getTime() : Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

export function compareDateIso(a: string, b: string): number {
  const ta = dateKey(a);
  const tb = dateKey(b);
  if (ta == null || tb == null) return compareText(a, b);
  return ta - tb;
}

/**
 * Clave de orden de una celda: número (importes, fechas en ms, rangos),
 * texto (comparado con el idioma activo) o vacío. Las fechas se pasan como
 * número (`dateKey`), nunca como texto.
 */
export type SortKey = string | number | null;

/**
 * Orden estable: vacíos al final en las dos direcciones; empate →
 * `tieBreak`. `factor` −1 invierte la comparación de valores no vacíos.
 */
export function compareSortKeys(
  ka: SortKey,
  kb: SortKey,
  factor: number,
  tieBreak: number,
  collator: Intl.Collator = textCollator(),
): number {
  const a = ka === "" ? null : ka;
  const b = kb === "" ? null : kb;
  if (a == null || b == null) {
    if (a == null && b == null) return tieBreak;
    return a == null ? 1 : -1;
  }
  const base =
    typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
  return base !== 0 ? base * factor : tieBreak;
}

export type SortOptions = { locale?: string };

export function stableSortRows<T>(
  rows: readonly T[],
  sort: TableSort<string>,
  keyOf: (row: T, column: string) => SortKey,
  tieBreak: (a: T, b: T) => number,
  defaultCompare: (a: T, b: T) => number,
  options: SortOptions = {},
): T[] {
  if (!sort) return [...rows].sort(defaultCompare);
  const factor = sort.dir === "desc" ? -1 : 1;
  const collator = textCollator(options.locale);
  return [...rows].sort((a, b) =>
    compareSortKeys(keyOf(a, sort.column), keyOf(b, sort.column), factor, tieBreak(a, b), collator),
  );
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
