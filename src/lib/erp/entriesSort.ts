import type { Prisma } from "@prisma/client";
import { compareDateIso, sortParamsSchema, stableSortRows, type SortDir, type TableSort } from "@/lib/tableSort";

export const ENTRY_SORT_COLUMNS = ["date", "voucher", "thirdParty", "memo", "source", "total"] as const;
export type EntrySortColumn = (typeof ENTRY_SORT_COLUMNS)[number];

export const DEFAULT_ENTRY_SORT: TableSort<EntrySortColumn> = null;

const schema = sortParamsSchema(ENTRY_SORT_COLUMNS, DEFAULT_ENTRY_SORT);

export function parseEntrySort(sp: URLSearchParams): TableSort<EntrySortColumn> {
  return schema.parse({ sort: sp.get("sort") ?? undefined, dir: sp.get("dir") ?? undefined });
}

export type EntrySortRow = {
  id: string;
  date: string;
  voucherNumber: number | null;
  thirdPartyName: string | null;
  memo: string | null;
  source: string;
  totalCents: number;
  createdAt: string;
};

function defaultEntryCompare(a: EntrySortRow, b: EntrySortRow): number {
  const byDate = compareDateIso(b.date, a.date);
  if (byDate !== 0) return byDate;
  const av = a.voucherNumber ?? -1;
  const bv = b.voucherNumber ?? -1;
  if (av !== bv) return bv - av;
  const byCreated = compareDateIso(b.createdAt, a.createdAt);
  if (byCreated !== 0) return byCreated;
  return b.id.localeCompare(a.id);
}

function keyOf(row: EntrySortRow, column: string) {
  switch (column as EntrySortColumn) {
    case "date":
      return row.date;
    case "voucher":
      return row.voucherNumber;
    case "thirdParty":
      return row.thirdPartyName;
    case "memo":
      return row.memo;
    case "source":
      return row.source;
    case "total":
      return row.totalCents;
    default:
      return null;
  }
}

export function sortEntryRows(rows: readonly EntrySortRow[], sort: TableSort<EntrySortColumn>): EntrySortRow[] {
  const tie = (a: EntrySortRow, b: EntrySortRow) => defaultEntryCompare(a, b);
  return stableSortRows(rows, sort, keyOf, tie, tie);
}

/** Total = Σ débitos de líneas; no existe como columna en BD → orden en memoria con tope. */
export const ENTRY_SORT_IN_MEMORY_COLUMN: EntrySortColumn = "total";

/**
 * Máximo de comprobantes que se cargan para ordenar por total en memoria
 * (conjunto ya filtrado por fecha/búsqueda). Por encima de esto el API
 * ignora `sort=total` y vuelve al orden por defecto del libro.
 */
export const ENTRIES_IN_MEMORY_SORT_MAX = 5_000;

export function entrySortUsesInMemory(sort: TableSort<EntrySortColumn>): boolean {
  return sort?.column === ENTRY_SORT_IN_MEMORY_COLUMN;
}

/** Columnas mapeadas a campos (o relaciones) de `JournalEntry`; desempate estable por id. */
export function entriesPrismaOrderBy(
  sort: TableSort<EntrySortColumn>,
): Prisma.JournalEntryOrderByWithRelationInput[] {
  const dir = sort!.dir as SortDir;
  const idTie = { id: dir } as const;
  switch (sort!.column) {
    case "date":
      return [{ date: dir }, idTie];
    case "voucher":
      return [{ voucherNumber: { sort: dir, nulls: "last" } }, idTie];
    case "thirdParty":
      return [{ thirdPartyName: { sort: dir, nulls: "last" } }, idTie];
    case "memo":
      return [{ memo: { sort: dir, nulls: "last" } }, idTie];
    case "source":
      return [{ source: dir }, idTie];
    default:
      return [{ date: "desc" }, { id: "desc" }];
  }
}