// Ítems de un gasto: el mismo cálculo de las líneas de una orden de compra
// (descuento de la línea, descuento de pie prorrateado exacto, IVA por línea
// a su tarifa) y Σ líneas = documento al centavo.
import { describe, expect, it } from "vitest";
import {
  EXPENSE_MAX_LINES,
  effectiveExpenseLines,
  expenseIvaByRate,
  expenseLinesError,
  headerIvaPct,
  implicitExpenseLine,
  mainLineIndex,
  resolveExpenseLines,
  storedLinesMatchHeader,
  type ExpenseLineInput,
} from "./expenseLines";
import { expenseAmounts } from "./expenseTax";
import { resolveOrderDiscounts } from "./purchaseDiscount";

const NONE = { pct: null, cents: null };

describe("resolveExpenseLines", () => {
  it("tarifas mezcladas: IVA por línea a su tarifa, el documento es la suma", () => {
    const r = resolveExpenseLines(
      [
        { subtotalCents: 100_000_00, ivaPct: 19, accountCode: "514505" },
        { subtotalCents: 50_000_00, ivaPct: 5, accountCode: "519505" },
        { subtotalCents: 30_000_00, ivaPct: 0, accountCode: "513505" },
      ],
      NONE,
      true,
    );
    expect(r.lines.map((l) => [l.baseCents, l.ivaCents, l.costCents])).toEqual([
      [100_000_00, 19_000_00, 100_000_00],
      [50_000_00, 2_500_00, 50_000_00],
      [30_000_00, 0, 30_000_00],
    ]);
    expect(r.totals).toMatchObject({ subtotalCents: 180_000_00, baseCents: 180_000_00, ivaCents: 21_500_00, costCents: 180_000_00, deductibleIvaCents: 21_500_00 });
    expect(expenseIvaByRate(r.lines)).toEqual([
      { pct: 5, baseCents: 50_000_00, ivaCents: 2_500_00 },
      { pct: 19, baseCents: 100_000_00, ivaCents: 19_000_00 },
    ]);
  });

  it("IVA NO descontable: cada línea lleva al costo SU IVA (en proporción a su base, a su tarifa)", () => {
    const r = resolveExpenseLines(
      [
        { subtotalCents: 100_000_00, ivaPct: 19 },
        { subtotalCents: 50_000_00, ivaPct: 5 },
        { subtotalCents: 10_000_00, ivaPct: 0, incCents: 800_00 },
      ],
      NONE,
      false,
    );
    expect(r.lines.map((l) => [l.costCents, l.nonDeductibleIvaCents, l.deductibleIvaCents])).toEqual([
      [119_000_00, 19_000_00, 0],
      [52_500_00, 2_500_00, 0],
      [10_800_00, 0, 0],
    ]);
    expect(r.totals.costCents).toBe(119_000_00 + 52_500_00 + 10_800_00);
  });

  it("descuento de la línea (% o valor) y de pie prorrateado EXACTO, como una orden de compra", () => {
    const lines: ExpenseLineInput[] = [
      { subtotalCents: 333_33, discountPct: 10, ivaPct: 19 },
      { subtotalCents: 333_33, discountCents: 1_00, ivaPct: 5 },
      { subtotalCents: 333_34, ivaPct: 0 },
    ];
    const r = resolveExpenseLines(lines, { pct: null, cents: 100_01 }, true);
    // Lo mismo que hace la OC con esas líneas y ese pie.
    const po = resolveOrderDiscounts(
      [
        { listCents: 333_33, discount: { pct: 10, cents: null } },
        { listCents: 333_33, discount: { pct: null, cents: 1_00 } },
        { listCents: 333_34, discount: NONE },
      ],
      { pct: null, cents: 100_01 },
    );
    expect(r.lines.map((l) => l.baseCents)).toEqual(po.lines.map((l) => l.netCents));
    expect(r.lines.map((l) => l.orderDiscountCents)).toEqual(po.lines.map((l) => l.orderDiscountCents));
    expect(r.totals.footerDiscountCents).toBe(100_01);
    expect(r.totals.discountCents).toBe(po.discountCents);
    expect(r.totals.subtotalCents - r.totals.discountCents).toBe(r.totals.baseCents);
    // % entero se guarda; el valor fijo no lleva %.
    expect(r.lines.map((l) => l.discountPct)).toEqual([10, null, null]);
    expect(r.footerDiscountPct).toBeNull();
    expect(resolveExpenseLines(lines, { pct: 5, cents: null }, true).footerDiscountPct).toBe(5);
  });

  it("redondeo: cada línea redondea su IVA una vez y Σ líneas = documento al centavo", () => {
    const lines = Array.from({ length: 7 }, (_, i) => ({ subtotalCents: 1_01 + i * 37, ivaPct: i % 2 ? 19 : 5 }));
    const r = resolveExpenseLines(lines, { pct: 3, cents: null }, false);
    const sum = (k: "baseCents" | "ivaCents" | "costCents") => r.lines.reduce((s, l) => s + l[k], 0);
    expect(sum("baseCents")).toBe(r.totals.baseCents);
    expect(sum("ivaCents")).toBe(r.totals.ivaCents);
    expect(sum("costCents")).toBe(r.totals.costCents);
    expect(r.totals.costCents).toBe(r.totals.baseCents + r.totals.ivaCents);
  });

  it("una línea con los montos de siempre da EXACTAMENTE lo de `expenseAmounts` (caracterización)", () => {
    const cases = [
      { subtotalCents: 50_000_037, discountCents: 5_000_011, ivaPct: 5, ivaCents: 2_250_003, incCents: 1_600_000 },
      { subtotalCents: 100_000_000, ivaPct: 19 },
      { subtotalCents: 1_01, ivaPct: 19, discountCents: 2_00 },
    ];
    for (const c of cases) {
      for (const ivaDeductible of [true, false]) {
        const r = resolveExpenseLines([c], NONE, ivaDeductible);
        const a = expenseAmounts({ ...c, ivaDeductible });
        expect(r.totals).toMatchObject({
          subtotalCents: a.subtotalCents,
          discountCents: a.discountCents,
          baseCents: a.baseCents,
          ivaCents: a.ivaCents,
          incCents: a.incCents,
          costCents: a.costCents,
        });
      }
    }
  });

  it("IVA impreso por línea manda sobre la tarifa", () => {
    const r = resolveExpenseLines([{ subtotalCents: 10_000, ivaPct: 19, ivaCents: 1_899 }], NONE, true);
    expect(r.lines[0]).toMatchObject({ ivaCents: 1_899, ivaPct: 19 });
  });
});

describe("reglas de los ítems", () => {
  it("cada ítem con base > 0, entre 1 y el máximo de ítems", () => {
    const ok = resolveExpenseLines([{ subtotalCents: 1 }], NONE, true);
    expect(expenseLinesError(ok)).toBeNull();
    expect(expenseLinesError(resolveExpenseLines([], NONE, true))).toBe("lines_invalid");
    expect(expenseLinesError(resolveExpenseLines([{ subtotalCents: 1_000, discountPct: 100 }], NONE, true))).toBe("line_invalid");
    const many = Array.from({ length: EXPENSE_MAX_LINES + 1 }, () => ({ subtotalCents: 100 }));
    expect(expenseLinesError(resolveExpenseLines(many, NONE, true))).toBe("lines_invalid");
    // Lo que no cabe se dice con su propio motivo (nunca un 500 ni un valor truncado).
    expect(expenseLinesError(resolveExpenseLines([{ subtotalCents: 5_000_000_000_000 }, { subtotalCents: 5_000_000_000_001 }], NONE, true))).toBe("amount_too_large");
    expect(expenseLinesError(resolveExpenseLines([{ subtotalCents: 10_000_000_000_001 }], NONE, true))).toBe("amount_too_large");
    expect(expenseLinesError(resolveExpenseLines([{ subtotalCents: 9_000_000_000_000, ivaPct: 19 }], NONE, true))).toBe("amount_too_large");
  });

  it("línea principal = la de mayor costo; tarifa de cabecera = la de la línea con más IVA", () => {
    const lines = [
      { costCents: 10, ivaPct: 19, ivaCents: 2 },
      { costCents: 30, ivaPct: 5, ivaCents: 1 },
      { costCents: 30, ivaPct: 0, ivaCents: 0 },
    ];
    expect(mainLineIndex(lines)).toBe(1);
    expect(headerIvaPct(lines)).toBe(19);
    expect(headerIvaPct([{ costCents: 5, ivaPct: 19, ivaCents: 0 }])).toBe(19);
  });
});

describe("gastos guardados: las líneas que valen", () => {
  const header = {
    amountCents: 150_000,
    baseCents: 150_000,
    discountCents: 0,
    ivaPct: 19,
    ivaCents: 21_500,
    incCents: 0,
    accountCode: "514505",
    costCenterId: null,
  };
  const row = (position: number, base: number, ivaPct: number, accountCode: string) => ({
    position, description: null, accountCode, costCenterId: null, subtotalCents: base, discountPct: null, discountCents: 0,
    orderDiscountCents: 0, baseCents: base, ivaPct, ivaCents: Math.round((base * ivaPct) / 100), incCents: 0, costCents: base,
  });

  it("un gasto sin filas (creado por la versión anterior) es UNA línea implícita con su cabecera", () => {
    const legacy = { amountCents: 300_000, baseCents: 0, accountCode: null, costCenterId: "cc1" };
    expect(effectiveExpenseLines(legacy)).toEqual([
      expect.objectContaining({ implicit: true, baseCents: 300_000, subtotalCents: 300_000, costCents: 300_000, costCenterId: "cc1", nonDeductibleIvaCents: 0 }),
    ]);
    const withIva = implicitExpenseLine({ amountCents: 119_000, baseCents: 100_000, ivaCents: 19_000, ivaPct: 19 });
    expect(withIva).toMatchObject({ nonDeductibleIvaCents: 19_000, costCents: 119_000 });
  });

  it("la versión anterior cambia SOLO la cuenta o el centro de un gasto de varios ítems: las filas ya no valen", () => {
    const lines = [row(0, 100_000, 19, "514505"), row(1, 50_000, 5, "519505")];
    expect(storedLinesMatchHeader(header, lines)).toBe(true);
    expect(storedLinesMatchHeader({ ...header, accountCode: "512010" }, lines)).toBe(false);
    expect(storedLinesMatchHeader({ ...header, costCenterId: "cc-otro" }, lines)).toBe(false);
    expect(effectiveExpenseLines({ ...header, accountCode: "512010", lines })).toEqual([
      expect.objectContaining({ implicit: true, accountCode: "512010", costCents: 150_000 }),
    ]);
  });

  it("la versión anterior cambia la tarifa conservando el IVA impreso: las filas ya no valen", () => {
    const one = [{ ...row(0, 500_000, 19, "514505"), ivaCents: 95_000 }];
    const h = { ...header, amountCents: 500_000, baseCents: 500_000, ivaCents: 95_000, ivaPct: 19 };
    expect(storedLinesMatchHeader(h, one)).toBe(true);
    expect(storedLinesMatchHeader({ ...h, ivaPct: 5 }, one)).toBe(false);
    expect(effectiveExpenseLines({ ...h, ivaPct: 5, lines: one })[0]).toMatchObject({ implicit: true, ivaPct: 5, ivaCents: 95_000 });
  });

  it("las filas valen si su suma es la cabecera; si la versión anterior la editó después, manda la cabecera", () => {
    const lines = [row(1, 50_000, 5, "519505"), row(0, 100_000, 19, "514505")];
    const eff = effectiveExpenseLines({ ...header, lines });
    expect(eff.map((l) => [l.position, l.accountCode, l.implicit])).toEqual([[0, "514505", false], [1, "519505", false]]);
    // La versión anterior cambió el monto de la cabecera: las filas ya no la describen.
    expect(storedLinesMatchHeader({ ...header, amountCents: 160_000 }, lines)).toBe(false);
    expect(effectiveExpenseLines({ ...header, amountCents: 160_000, lines })).toEqual([expect.objectContaining({ implicit: true, costCents: 160_000 })]);
    // Una sola línea con otra cuenta que la cabecera: también manda la cabecera.
    const one = [row(0, 150_000, 0, "519505")];
    expect(storedLinesMatchHeader({ ...header, ivaCents: 0, accountCode: "514505" }, one)).toBe(false);
    expect(storedLinesMatchHeader({ ...header, ivaCents: 0, ivaPct: 0, accountCode: "519505" }, one)).toBe(true);
  });
});
