// El formulario de gasto con ítems: lo que se manda y los totales en vivo son
// los del servidor; con UN ítem el formulario sigue funcionando como siempre.
import { describe, expect, it } from "vitest";
import { expenseAmounts } from "@/lib/erp/expenseTax";
import {
  blankItem,
  draftDocument,
  duplicateItem,
  itemFromLine,
  itemLineInput,
  removeItem,
  itemsEngageTaxes,
  suggestedIncRaw,
} from "./expenseItemsDraft";

const OPTS = { taxMode: true, footerRaw: "", footerIsPct: false, ivaDeductible: true };

describe("un ítem: el formulario de siempre", () => {
  it("sin abrir «Impuestos», el valor es el gasto (descuento e IVA escritos no cuentan)", () => {
    const d = draftDocument([blankItem(1, { amountRaw: "250000", discRaw: "1000", ivaPct: 19 })], { ...OPTS, taxMode: false });
    expect(d.inputs).toEqual([{ description: null, accountCode: null, costCenterId: null, subtotalCents: 25_000_000 }]);
    expect(expenseAmounts({ ...d.doc, retentions: [] })).toMatchObject({ baseCents: 25_000_000, ivaCents: 0, payableCents: 25_000_000 });
  });

  it("con impuestos da lo mismo que el formulario anterior (subtotal, descuento en pesos, IVA impreso, INC)", () => {
    const it1 = blankItem(1, { amountRaw: "500000.37", discRaw: "50000.11", ivaPct: 5, ivaPrintedRaw: "22500.03", inc: true, incRaw: "16000" });
    const d = draftDocument([it1], OPTS);
    const before = expenseAmounts({
      subtotalCents: 50_000_037, discountCents: 5_000_011, ivaPct: 5, ivaCents: 2_250_003, incCents: 1_600_000, ivaDeductible: true,
    });
    const now = expenseAmounts({ ...d.doc, retentions: [] });
    expect(now).toEqual(before);
    expect(d.footer).toEqual({ pct: null, cents: null });
  });
});

describe("varios ítems", () => {
  const items = [
    blankItem(1, { amountRaw: "600000", ivaPct: 19, accountCode: "514505", description: "Repuesto" }),
    blankItem(2, { amountRaw: "300000", ivaPct: 5, discRaw: "10", discIsPct: true, accountCode: "529505" }),
    blankItem(3, { amountRaw: "100000", inc: true, incRaw: "8000" }),
  ];

  it("cada ítem cuenta su descuento e impuesto aunque «Impuestos» no se haya abierto; el pie se prorratea", () => {
    const d = draftDocument(items, { ...OPTS, taxMode: false, footerRaw: "5", footerIsPct: true });
    expect(d.multi).toBe(true);
    expect(d.inputs[1]).toMatchObject({ discountPct: 10, ivaPct: 5 });
    expect(d.footer).toEqual({ pct: 5, cents: null });
    // 600.000 + 270.000 + 100.000 = 970.000; pie 5 % = 48.500 repartido exacto.
    expect(d.resolved.lines.reduce((s, l) => s + l.orderDiscountCents, 0)).toBe(4_850_000);
    expect(d.doc.subtotalCents).toBe(100_000_000);
    expect(d.main.key).toBe(1);
  });

  it("un % de descuento con decimales viaja como su valor (lo mismo que en compras)", () => {
    const line = itemLineInput(blankItem(1, { amountRaw: "1000", discRaw: "12,5", discIsPct: true }), true);
    expect(line).toMatchObject({ discountPct: null, discountCents: 12_500 });
  });

  it("duplicar copia el ítem justo debajo con otra llave", () => {
    const out = duplicateItem(items, 2, 9);
    expect(out.map((x) => x.key)).toEqual([1, 2, 9, 3]);
    expect(out[2]).toMatchObject({ amountRaw: "300000", discIsPct: true, accountCode: "529505" });
  });

  it("quitar hasta dejar uno vuelve al formulario simple sin cambiar el total (el pie pasa al descuento del ítem)", () => {
    const two = [items[0]!, items[1]!];
    const before = draftDocument(two, { ...OPTS, footerRaw: "20000", footerIsPct: false });
    const share = (k: number) => before.resolved.lines[two.findIndex((x) => x.key === k)]!.orderDiscountCents;
    const after = removeItem(two, 1, share);
    expect(after.collapsed).toBe(true);
    const only = after.items[0]!;
    expect(only).toMatchObject({ key: 2, discIsPct: false });
    const single = draftDocument(after.items, { ...OPTS, footerRaw: "", footerIsPct: false });
    expect(single.resolved.lines[0]!.baseCents).toBe(before.resolved.lines[1]!.baseCents);
  });

  it("al elegir consumo se propone el 8 % de la base del ítem", () => {
    expect(suggestedIncRaw(blankItem(1, { amountRaw: "100000", discRaw: "10000" }))).toBe("7200");
  });
});

describe("un ítem guardado → borrador", () => {
  const line = {
    position: 0, description: "Repuesto", accountCode: "514505", costCenterId: "cc1", subtotalCents: 1_000_000,
    discountPct: 10, discountCents: 100_000, orderDiscountCents: 9_000, baseCents: 891_000, ivaPct: 19, ivaCents: 169_290,
    incCents: 0, costCents: 891_000,
  };
  it("con varios ítems conserva el % y sólo marca el IVA como impreso si no es el de la tarifa", () => {
    expect(itemFromLine(line, 1, false)).toMatchObject({ discRaw: "10", discIsPct: true, ivaPrintedRaw: "" });
    expect(itemFromLine({ ...line, ivaCents: 169_000 }, 1, false).ivaPrintedRaw).toBe("1690");
  });
  it("con uno, el descuento va en pesos (incluye el de pie) y el IVA guardado se muestra como siempre", () => {
    expect(itemFromLine(line, 1, true)).toMatchObject({ discRaw: "1090", discIsPct: false, ivaPrintedRaw: "1692.9" });
  });
});

describe("activar «Impuestos y retenciones» con varios ítems", () => {
  it("en cuanto un ítem lleva IVA, consumo o descuento (con uno solo, nunca por sí mismo)", () => {
    const plain = [blankItem(1, { amountRaw: "1000" }), blankItem(2, { amountRaw: "2000" })];
    expect(itemsEngageTaxes(plain)).toBe(false);
    expect(itemsEngageTaxes([plain[0]!, { ...plain[1]!, ivaPct: 19 }])).toBe(true);
    expect(itemsEngageTaxes([plain[0]!, { ...plain[1]!, inc: true, incRaw: "80" }])).toBe(true);
    expect(itemsEngageTaxes([plain[0]!, { ...plain[1]!, discRaw: "5", discIsPct: true }])).toBe(true);
    expect(itemsEngageTaxes([{ ...plain[0]!, ivaPct: 19 }])).toBe(false);
  });
});

