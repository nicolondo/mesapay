// Orden en cliente de listas de contabilidad que cargan el conjunto completo.
// Todas aceptan `options.locale` (orden de texto del idioma activo); las
// fechas se comparan como fechas y los tipos/estados por su etiqueta visible.
import { compareText, dateKey, stableSortRows, type SortOptions, type TableSort } from "@/lib/tableSort";
import type { AssetDto } from "./activosQuery";
import type { BudgetExecutionRow } from "./budgets";

export const ASSET_SORT_COLUMNS = ["code", "name", "purchase", "depreciated", "book", "life", "status"] as const;
export type AssetSortColumn = (typeof ASSET_SORT_COLUMNS)[number];

export function sortAssetRows(
  assets: readonly AssetDto[],
  sort: TableSort<AssetSortColumn>,
  options: SortOptions = {},
): AssetDto[] {
  const def = (a: AssetDto, b: AssetDto) => compareText(a.name, b.name, options.locale) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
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
          // Rango semántico (activo antes que dado de baja), igual en todo idioma.
          return a.active ? 0 : 1;
        default:
          return null;
      }
    },
    def,
    def,
    options,
  );
}

export const BUDGET_SORT_COLUMNS = ["account", "center", "budget", "actual", "variance", "pct"] as const;
export type BudgetSortColumn = (typeof BUDGET_SORT_COLUMNS)[number];

export function sortBudgetRows(
  rows: readonly BudgetExecutionRow[],
  sort: TableSort<BudgetSortColumn>,
  options: SortOptions = {},
): BudgetExecutionRow[] {
  const def = (a: BudgetExecutionRow, b: BudgetExecutionRow) =>
    (a.accountCode < b.accountCode ? -1 : a.accountCode > b.accountCode ? 1 : 0) ||
    compareText(a.costCenterName ?? "", b.costCenterName ?? "", options.locale);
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
    options,
  );
}

export type BankLineSortRow = { id: string; date: string; description: string; amountCents: number };
export const BANK_SORT_COLUMNS = ["date", "description", "amount"] as const;
export type BankSortColumn = (typeof BANK_SORT_COLUMNS)[number];

export function sortBankLines<T extends BankLineSortRow>(
  lines: readonly T[],
  sort: TableSort<BankSortColumn>,
  options: SortOptions = {},
): T[] {
  const def = (a: BankLineSortRow, b: BankLineSortRow) =>
    (dateKey(b.date) ?? 0) - (dateKey(a.date) ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return stableSortRows(
    lines,
    sort,
    (l, col) => {
      switch (col as BankSortColumn) {
        case "date":
          return dateKey(l.date);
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
    options,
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

export type DeferredSortOptions = SortOptions & {
  /** Etiquetas visibles de tipo y estado: se ordena por lo que se lee. */
  kindLabel?: (kind: string) => string;
  statusLabel?: (status: string) => string;
};

export function sortDeferredRows<T extends DeferredSortRow>(
  items: readonly T[],
  sort: TableSort<DeferredSortColumn>,
  options: DeferredSortOptions = {},
): T[] {
  const def = (a: T, b: T) => compareText(a.name, b.name, options.locale) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const kindLabel = options.kindLabel ?? ((k: string) => k);
  const statusLabel = options.statusLabel ?? ((x: string) => x);
  return stableSortRows(
    items,
    sort,
    (it, col) => {
      switch (col as DeferredSortColumn) {
        case "name":
          return it.name;
        case "kind":
          return kindLabel(it.kind);
        case "total":
          return it.totalCents;
        case "amortized":
          return it.amortizedCents;
        case "balance":
          return it.balanceCents;
        case "months":
          // Avance (meses amortizados / plazo), como la vida útil en activos.
          return it.postedMonths / Math.max(1, it.months);
        case "status":
          return statusLabel(it.status);
        default:
          return null;
      }
    },
    def,
    def,
    options,
  );
}

export type PnlCategorySortRow = {
  category: string;
  salesCents: number;
  cmvCents: number;
};

export const PNL_CATEGORY_SORT_COLUMNS = ["category", "sales", "cmv", "margin"] as const;
export type PnlCategorySortColumn = (typeof PNL_CATEGORY_SORT_COLUMNS)[number];

export function sortPnlCategoryRows<T extends PnlCategorySortRow>(
  rows: readonly T[],
  sort: TableSort<PnlCategorySortColumn>,
  options: SortOptions = {},
): T[] {
  const margin = (r: PnlCategorySortRow) => r.salesCents - r.cmvCents;
  const def = (a: PnlCategorySortRow, b: PnlCategorySortRow) =>
    b.salesCents - a.salesCents || compareText(a.category, b.category, options.locale);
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
    def,
    def,
    options,
  );
}