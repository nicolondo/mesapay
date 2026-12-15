import { compareDateIso, compareText, sortParamsSchema, stableSortRows, type TableSort } from "@/lib/tableSort";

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