import { describe, expect, it } from "vitest";
import { sortExpenseRows, parseExpenseSort, type ExpenseSortRow } from "./expenseSort";

const today = "2026-12-15";

const row = (o: Partial<ExpenseSortRow>): ExpenseSortRow => ({
  id: o.id ?? "x",
  number: o.number ?? 1,
  date: o.date ?? new Date("2026-10-01"),
  category: o.category ?? "A",
  supplierName: o.supplierName ?? null,
  amountCents: o.amountCents ?? 100,
  payableCents: o.payableCents ?? null,
  paidCents: o.paidCents ?? null,
  dueAt: o.dueAt ?? null,
});

describe("parseExpenseSort", () => {
  it("rechaza columna desconocida", () => {
    const sp = new URLSearchParams("sort=evil&dir=asc");
    expect(parseExpenseSort(sp)).toBeNull();
  });
});

describe("sortExpenseRows", () => {
  const rows = [
    row({ id: "1", supplierName: "Zeta", date: new Date("2026-10-02") }),
    row({ id: "2", supplierName: "Álpha", date: new Date("2026-10-01") }),
    row({ id: "3", supplierName: null, date: new Date("2026-10-03") }),
  ];
  it("proveedor ascendente con tildes y vacíos al final", () => {
    const sorted = sortExpenseRows(rows, { column: "supplier", dir: "asc" }, today);
    expect(sorted.map((r) => r.id)).toEqual(["2", "1", "3"]);
  });
});