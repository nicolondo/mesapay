// Orden del libro de comprobantes por columna — LÓGICA PURA.
//
// Con una columna activa el servidor ordena TODO el conjunto filtrado (filas
// ligeras: fechas, número, tercero, glosa, origen y total) y pagina por
// desplazamiento sobre ese orden fijo, con desempate total (fecha, número,
// creación, id): cada tanda continúa exactamente donde terminó la anterior,
// sin repetidos ni huecos. El cursor viaja OPACO (`o:<n>`): el cliente lo
// devuelve tal cual y nunca lo interpreta, así no puede caer a la primera
// página por error. Sin columna activa se usa el cursor por llave de siempre.
import {
  dateKey,
  sortFromSearchParams,
  stableSortRows,
  type SortOptions,
  type TableSort,
} from "@/lib/tableSort";

export const ENTRY_SORT_COLUMNS = ["date", "voucher", "thirdParty", "memo", "source", "total"] as const;
export type EntrySortColumn = (typeof ENTRY_SORT_COLUMNS)[number];

export const DEFAULT_ENTRY_SORT: TableSort<EntrySortColumn> = null;

/** Nunca lanza: un `sort`/`dir` desconocido o vacío vuelve al orden por defecto. */
export function parseEntrySort(sp: URLSearchParams): TableSort<EntrySortColumn> {
  return sortFromSearchParams(ENTRY_SORT_COLUMNS, DEFAULT_ENTRY_SORT, sp);
}

/**
 * Tope de comprobantes (ya filtrados por fechas y búsqueda) que se ordenan
 * por columna. Son filas ligeras; más allá el servidor responde con el orden
 * del libro y lo dice (`sortApplied: false`) para que la pantalla avise.
 */
export const ENTRIES_SORT_MAX = 20_000;

export type EntrySortRow = {
  id: string;
  date: Date;
  voucherNumber: number | null;
  thirdPartyName: string | null;
  memo: string | null;
  source: string;
  totalCents: number;
  createdAt: Date;
};

/** El orden del libro (más reciente primero) — también es el desempate. */
export function defaultEntryCompare(a: EntrySortRow, b: EntrySortRow): number {
  const byDate = b.date.getTime() - a.date.getTime();
  if (byDate !== 0) return byDate;
  // Sin número al final, como `nulls: "last"` del libro.
  if (a.voucherNumber !== b.voucherNumber) {
    if (a.voucherNumber == null) return 1;
    if (b.voucherNumber == null) return -1;
    return b.voucherNumber - a.voucherNumber;
  }
  const byCreated = b.createdAt.getTime() - a.createdAt.getTime();
  if (byCreated !== 0) return byCreated;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export type EntrySortOptions = SortOptions & {
  /** Etiqueta del origen en el idioma del operador (se ordena por lo que ve). */
  sourceLabel?: (source: string) => string;
};

export function sortEntryRows<T extends EntrySortRow>(
  rows: readonly T[],
  sort: TableSort<EntrySortColumn>,
  options: EntrySortOptions = {},
): T[] {
  const label = options.sourceLabel ?? ((s: string) => s);
  const keyOf = (row: EntrySortRow, column: string) => {
    switch (column as EntrySortColumn) {
      case "date":
        return dateKey(row.date);
      case "voucher":
        return row.voucherNumber;
      case "thirdParty":
        return row.thirdPartyName;
      case "memo":
        return row.memo;
      case "source":
        return label(row.source);
      case "total":
        return row.totalCents;
      default:
        return null;
    }
  };
  return stableSortRows(rows, sort, keyOf, defaultEntryCompare, defaultEntryCompare, options);
}

/* ───────────── Cursor de desplazamiento (opaco para el cliente) ───────────── */

const OFFSET_PREFIX = "o:";

export function encodeOffsetCursor(offset: number): string {
  return `${OFFSET_PREFIX}${offset}`;
}

/** `o:<entero ≥ 0>` → desplazamiento; cualquier otra cosa → null (primera tanda). */
export function decodeOffsetCursor(raw: string | null | undefined): number | null {
  if (!raw || !/^o:\d{1,9}$/.test(raw)) return null;
  return Number(raw.slice(OFFSET_PREFIX.length));
}
