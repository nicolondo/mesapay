// Orden en cliente de listas de contabilidad que cargan el conjunto completo.
import { compareDateIso, compareText, stableSortRows, type TableSort } from "@/lib/tableSort";
import type { AssetDto } from "./activosQuery";
import type { BudgetExecutionRow } from "./budgets";

export const ASSET_SORT_COLUMNS = ["code", "name", "purchase", "depreciated", "book", "life", "status"] as const;
export type AssetSortColumn = (typeof ASSET_SORT_COLUMNS)[number];

export function sortAssetRows(assets: readonly AssetDto[], sort: TableSort<AssetSortColumn>): AssetDto[] {
  const def = (a: AssetDto, b: AssetDto) => compareText(a.name, b.name);
  return stableSortRows(
    assets,
    sort,
    (a, col) => {
      switch (col as AssetSortColumn) {
        case "code":
          return a.code;
        case "name":
          return a.name;
        case "purchase":
          return a.purchaseCents;
        case "depreciated":
          return a.depreciatedCents;
        case "book":
          return a.bookValueCents;
        case "life":
          return a.postedMonths / Math.max(1, a.usefulLifeMonths);
        case "status":
          return a.active ? 0 : 1;
        default:
          return null;
      }
    },
    def,
    def,
  );
}

export const BUDGET_SORT_COLUMNS = ["account", "center", "budget", "actual", "variance", "pct"] as const;
export type BudgetSortColumn = (typeof BUDGET_SORT_COLUMNS)[number];

export function sortBudgetRows(rows: readonly BudgetExecutionRow[], sort: TableSort<BudgetSortColumn>): BudgetExecutionRow[] {
  const def = (a: BudgetExecutionRow, b: BudgetExecutionRow) =>
    a.accountCode.localeCompare(b.accountCode) || compareText(a.costCenterName ?? "", b.costCenterName ?? "");
  return stableSortRows(
    rows,
    sort,
    (r, col) => {
      switch (col as BudgetSortColumn) {
        case "account":
          return `${r.accountCode} ${r.accountName}`;
        case "center":
          return r.costCenterName;
        case "budget":
          return r.budgetCents;
        case "actual":
          return r.actualCents;
        case "variance":
          return r.varianceCents;
        case "pct":
          return r.pct;
        default:
          return null;
      }
    },
    def,
    def,
  );
}

export type BankLineSortRow = { id: string; date: string; description: string; amountCents: number };
export const BANK_SORT_COLUMNS = ["date", "description", "amount"] as const;
export type BankSortColumn = (typeof BANK_SORT_COLUMNS)[number];

export function sortBankLines(lines: readonly BankLineSortRow[], sort: TableSort<BankSortColumn>): BankLineSortRow[] {
  const def = (a: BankLineSortRow, b: BankLineSortRow) => compareDateIso(b.date, a.date);
  return stableSortRows(
    lines,
    sort,
    (l, col) => {
      switch (col as BankSortColumn) {
        case "date":
          return l.date;
        case "description":
          return l.description;
        case "amount":
          return l.amountCents;
        default:
          return null;
      }
    },
    def,
    def,
  );
}

export type DeferredSortRow = {
  id: string;
  name: string;
  kind: string;
  totalCents: number;
  amortizedCents: number;
  balanceCents: number;
  postedMonths: number;
  months: number;
  status: string;
};

export const DEFERRED_SORT_COLUMNS = ["name", "kind", "total", "amortized", "balance", "months", "status"] as const;
export type DeferredSortColumn = (typeof DEFERRED_SORT_COLUMNS)[number];

export function sortDeferredRows<T extends DeferredSortRow>(
  items: readonly T[],
  sort: TableSort<DeferredSortColumn>,
): T[] {
  const def = (a: T, b: T) => compareText(a.name, b.name);
  return stableSortRows(
    items,
    sort,
    (it, col) => {
      switch (col as DeferredSortColumn) {
        case "name":
          return it.name;
        case "kind":
          return it.kind;
        case "total":
          return it.totalCents;
        case "amortized":
          return it.amortizedCents;
        case "balance":
          return it.balanceCents;
        case "months":
          return it.postedMonths;
        case "status":
          return it.status;
        default:
          return null;
      }
    },
    def,
    def,
  );
}

export type PnlCategorySortRow = {
  category: string;
  salesCents: number;
  cmvCents: number;
};

export const PNL_CATEGORY_SORT_COLUMNS = ["category", "sales", "cmv", "margin"] as const;
export type PnlCategorySortColumn = (typeof PNL_CATEGORY_SORT_COLUMNS)[number];

export function sortPnlCategoryRows(
  rows: readonly PnlCategorySortRow[],
  sort: TableSort<PnlCategorySortColumn>,
): PnlCategorySortRow[] {
  const margin = (r: PnlCategorySortRow) => r.salesCents - r.cmvCents;
  const def = (a: PnlCategorySortRow, b: PnlCategorySortRow) => b.salesCents - a.salesCents;
  return stableSortRows(
    rows,
    sort,
    (r, col) => {
      switch (col as PnlCategorySortColumn) {
        case "category":
          return r.category;
        case "sales":
          return r.salesCents;
        case "cmv":
          return r.cmvCents;
        case "margin":
          return margin(r);
        default:
          return null;
      }
    },
    (a, b) => def(a, b),
    (a, b) => def(a, b),
  );
}