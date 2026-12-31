import { describe, expect, it } from "vitest";
import { numericCents } from "./ledgerCents";
import { EXPENSE_MAX_CENTS, retentionAmountCents, suggestExpenseRetentions } from "./expenseTax";
import { expenseLinesError, resolveExpenseLines } from "./expenseLines";
import { draftDocument, blankItem } from "@/app/operator/contabilidad/expenseItemsDraft";

describe("importes de gastos por encima de INT4", () => {
  it.each([5_000_000_000, 200_000_000_000, 250_000_000_000, 10_000_000_000_000])("conserva %s centavos desde el formulario", (amount) => {
    const doc = draftDocument([blankItem(1, { amountRaw: String(amount / 100) })], {
      taxMode: true, footerRaw: "", footerIsPct: false, ivaDeductible: false,
    });
    expect(doc.resolved.totals.costCents).toBe(amount);
    expect(expenseLinesError(doc.resolved)).toBeNull();
    expect(retentionAmountCents(41.4, amount)).toBe(amount / 100_000 * 414);
  });

  it("convierte un descuento decimal a centavos sin subir un centavo en la línea o el pie", () => {
    for (const onLine of [true, false]) {
      const doc = draftDocument([
        blankItem(1, { amountRaw: onLine ? "99999999997.09" : "99999999997.08", discRaw: onLine ? "98,11" : "", discIsPct: true }),
        blankItem(2, { amountRaw: "0.01" }),
      ], { taxMode: true, footerRaw: onLine ? "" : "98.11", footerIsPct: true, ivaDeductible: false });
      expect(doc.doc.discountCents).toBe(9_810_999_999_714);
    }
  });

  it("el redondeo en ppm no sube al siguiente centavo por el producto intermedio", () => {
    const baseCents = 9_999_999_999_073;
    const concept = { id: "x", kind: "retefuente", name: "X", rateBps: 9811.23, base: "subtotal", accountCode: "236505", thresholdUvt: 0 };
    expect(retentionAmountCents(concept.rateBps, baseCents)).toBe(9_811_229_999_090);
    expect(suggestExpenseRetentions([concept], { baseCents, ivaCents: 0 }, 0)[0].amountCents).toBe(9_811_229_999_090);
  });

  it("el resto mayor real gana el centavo aunque ambos cocientes flotantes terminen en .5", () => {
    const result = resolveExpenseLines(
      [{ subtotalCents: 7_359_033_232_502, ivaPct: 19 }, { subtotalCents: 2_640_966_767_498 }],
      { cents: 8_937_317_368_403 }, true,
    );
    expect(result.totals.subtotalCents).toBe(EXPENSE_MAX_CENTS);
    expect(result.lines.map(l => l.orderDiscountCents)).toEqual([6_577_001_552_349, 2_360_315_816_054]);
    expect(result.totals.baseCents).toBe(1_062_682_631_597);
    expect(result.totals.ivaCents).toBe(148_586_019_229);
    expect(expenseLinesError(result)).toBeNull();
  });

  it("convierte líneas, pagos y agregados, conserva fechas y rechaza un agregado inseguro", () => {
    const date = new Date();
    const row = { date, lines: [{ costCents: BigInt(EXPENSE_MAX_CENTS) }], payments: [{ amountCents: BigInt(1) }], _sum: { paidCents: null } };
    const dto = numericCents(row);
    expect(dto.date).toBe(date);
    expect(JSON.parse(JSON.stringify(dto))).toMatchObject({ lines: [{ costCents: EXPENSE_MAX_CENTS }], payments: [{ amountCents: 1 }], _sum: { paidCents: null } });
    expect(typeof row.lines[0].costCents).toBe("bigint");
    expect(() => numericCents({ _sum: { amountCents: BigInt("9007199254740992") } })).toThrow("ledger_amount_out_of_range");
  });
});
