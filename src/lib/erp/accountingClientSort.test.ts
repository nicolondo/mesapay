// Orden en cliente de diferidos, bancos, activos, presupuesto y PYG.
import { describe, expect, it } from "vitest";
import { sortBankLines, sortDeferredRows, sortPnlCategoryRows, type DeferredSortRow } from "./accountingClientSort";

const def = (id: string, over: Partial<DeferredSortRow>): DeferredSortRow => ({
  id, name: id, kind: "expense", totalCents: 0, amortizedCents: 0, balanceCents: 0,
  postedMonths: 0, months: 12, status: "active", ...over,
});

describe("sortDeferredRows", () => {
  it("tipo y estado por la etiqueta visible (I4)", () => {
    const rows = [def("a", { kind: "income" }), def("b", { kind: "expense" })];
    // En inglés: «Expense» < «Income»; en portugués «Despesa» < «Receita».
    const en = { kindLabel: (k: string) => (k === "expense" ? "Expense" : "Income"), locale: "en" };
    expect(sortDeferredRows(rows, { column: "kind", dir: "asc" }, en).map((r) => r.id)).toEqual(["b", "a"]);
    // Con etiquetas donde el ingreso va primero, cambia: manda la etiqueta, no la clave.
    const es = { kindLabel: (k: string) => (k === "expense" ? "Gasto" : "Anticipo"), locale: "es" };
    expect(sortDeferredRows(rows, { column: "kind", dir: "asc" }, es).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("«Meses» por avance (amortizados / plazo), como la vida útil de activos (M3)", () => {
    const rows = [def("corto", { postedMonths: 3, months: 3 }), def("largo", { postedMonths: 6, months: 36 })];
    // Por meses amortizados «largo» (6) iría después; por avance «corto» terminó (100 %).
    expect(sortDeferredRows(rows, { column: "months", dir: "desc" }).map((r) => r.id)).toEqual(["corto", "largo"]);
  });
});

describe("sortBankLines", () => {
  it("fecha como fecha y desempate por id (estable)", () => {
    const lines = [
      { id: "2", date: "2026-11-05T00:00:00.000Z", description: "Pago", amountCents: -45_000_00 },
      { id: "1", date: "2026-11-05T00:00:00.000Z", description: "Abono", amountCents: 45_000_00 },
      { id: "3", date: "2026-10-31T00:00:00.000Z", description: "Comisión", amountCents: -12_00 },
    ];
    expect(sortBankLines(lines, { column: "date", dir: "asc" }).map((l) => l.id)).toEqual(["3", "1", "2"]);
    expect(sortBankLines(lines, { column: "amount", dir: "desc" }).map((l) => l.id)).toEqual(["1", "3", "2"]);
  });
});

describe("sortPnlCategoryRows", () => {
  it("categoría con tildes en el idioma activo; margen calculado", () => {
    const rows = [
      { category: "Órdenes especiales", salesCents: 30_000_00, cmvCents: 10_000_00 },
      { category: "Bebidas", salesCents: 50_000_00, cmvCents: 45_000_00 },
      { category: "otros", salesCents: 30_000_00, cmvCents: 0 },
    ];
    expect(sortPnlCategoryRows(rows, { column: "category", dir: "asc" }, { locale: "es" }).map((r) => r.category)).toEqual([
      "Bebidas",
      "Órdenes especiales",
      "otros",
    ]);
    expect(sortPnlCategoryRows(rows, { column: "margin", dir: "desc" }).map((r) => r.category)[0]).toBe("otros");
  });
});
