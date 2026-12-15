// Orden de la lista de gastos (servidor y URL). Columnas cerradas; nunca
// interpolar el nombre recibido en Prisma.
import { expensePayableCents } from "./expenseTax";
import { outstandingOf, isOverdue, type ExpenseMoneyRow } from "./expenseList";
import { dateKey, sortFromSearchParams, stableSortRows, type SortOptions, type TableSort } from "@/lib/tableSort";

export const EXPENSE_SORT_COLUMNS = [
  "number",
  "date",
  "supplier",
  "category",
  "total",
  "status",
] as const;

export type ExpenseSortColumn = (typeof EXPENSE_SORT_COLUMNS)[number];

export const DEFAULT_EXPENSE_SORT: TableSort<ExpenseSortColumn> = null;

/** Nunca lanza: un `sort`/`dir` desconocido o vacío vuelve al orden por defecto. */
export function parseExpenseSort(sp: URLSearchParams): TableSort<ExpenseSortColumn> {
  return sortFromSearchParams(EXPENSE_SORT_COLUMNS, DEFAULT_EXPENSE_SORT, sp);
}

export type ExpenseSortRow = ExpenseMoneyRow & {
  id: string;
  number: number | null;
  date: Date;
  category: string;
  supplierName: string | null;
};

/**
 * Estado por su RANGO semántico (pagado < pendiente < vencido), igual en
 * todos los idiomas: es la gravedad, no el orden alfabético de la etiqueta.
 */
function statusRank(e: ExpenseMoneyRow, today: string): number {
  const out = outstandingOf(e);
  if (out === 0) return 0;
  if (isOverdue(e, today)) return 2;
  return 1;
}

function defaultExpenseCompare(a: ExpenseSortRow, b: ExpenseSortRow): number {
  const byDate = b.date.getTime() - a.date.getTime();
  if (byDate !== 0) return byDate;
  const an = a.number ?? -1;
  const bn = b.number ?? -1;
  if (an !== bn) return bn - an;
  return a.id.localeCompare(b.id);
}

function keyOf(row: ExpenseSortRow, column: string, today: string) {
  switch (column as ExpenseSortColumn) {
    case "number":
      return row.number;
    case "date":
      return dateKey(row.date);
    case "supplier":
      return row.supplierName;
    case "category":
      return row.category;
    case "total":
      return expensePayableCents(row);
    case "status":
      return statusRank(row, today);
    default:
      return null;
  }
}

/** Ordena el conjunto filtrado antes de paginar (estable; default = fecha desc). */
export function sortExpenseRows<T extends ExpenseSortRow>(
  rows: readonly T[],
  sort: TableSort<ExpenseSortColumn>,
  today: string,
  options: SortOptions = {},
): T[] {
  const tie = (a: ExpenseSortRow, b: ExpenseSortRow) => defaultExpenseCompare(a, b);
  return stableSortRows(rows, sort, (r, col) => keyOf(r, col, today), tie, tie, options);
}
