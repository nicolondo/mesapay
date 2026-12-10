import { describe, expect, it } from "vitest";
import {
  INGREDIENT_TAX_UNSET,
  decodeIngredientTax,
  effectiveIngredientTax,
  encodeIngredientTax,
  ingredientTax,
  ingredientTaxFilterValues,
  ingredientTaxRow,
  matchesIngredientTaxFilter,
} from "./ingredientTax";

const row = (purchaseTaxIvaPct: number | null, purchaseTaxInc = false) => ({ purchaseTaxIvaPct, purchaseTaxInc });

describe("ingredientTax — lo definido en el insumo", () => {
  it("null = sin definir, aunque la columna del consumo venga en false", () => {
    expect(ingredientTax(row(null))).toBeNull();
  });

  it("0 = «sin impuesto» elegido a propósito, no «sin definir»", () => {
    expect(ingredientTax(row(0))).toEqual({ ivaPct: 0, inc: false });
  });

  it("lee tarifa y consumo", () => {
    expect(ingredientTax(row(19, true))).toEqual({ ivaPct: 19, inc: true });
    expect(ingredientTax(row(0, true))).toEqual({ ivaPct: 0, inc: true });
    expect(ingredientTax(row(5))).toEqual({ ivaPct: 5, inc: false });
  });

  it("una fila inconsistente (consumo sin tarifa) sigue siendo «sin definir»", () => {
    // El CHECK de la migración lo impide; si una fila vieja llegara así, no
    // puede volverse «solo consumo» por accidente.
    expect(ingredientTax(row(null, true))).toBeNull();
  });

  it("una tarifa fuera de rango no se inventa: queda sin definir", () => {
    expect(ingredientTax(row(-1))).toBeNull();
    expect(ingredientTax(row(101))).toBeNull();
    expect(ingredientTax(row(1.5))).toBeNull();
  });
});

describe("ingredientTaxRow — lo que se guarda", () => {
  it("quitar el impuesto deja las dos columnas en su estado «sin definir»", () => {
    expect(ingredientTaxRow(null)).toEqual({ purchaseTaxIvaPct: null, purchaseTaxInc: false });
  });

  it("ida y vuelta", () => {
    for (const choice of [
      { ivaPct: 0, inc: false },
      { ivaPct: 0, inc: true },
      { ivaPct: 19, inc: false },
      { ivaPct: 5, inc: true },
    ]) {
      expect(ingredientTax(ingredientTaxRow(choice))).toEqual(choice);
    }
  });

  it("normaliza una tarifa imposible a «sin IVA» en vez de guardarla", () => {
    expect(ingredientTaxRow({ ivaPct: 999, inc: true })).toEqual({ purchaseTaxIvaPct: 0, purchaseTaxInc: true });
  });
});

describe("effectiveIngredientTax — qué impuesto se muestra y se aplica", () => {
  const hist = { ivaPct: 19, inc: false };

  it("lo definido en el insumo manda sobre el historial", () => {
    expect(effectiveIngredientTax(row(5, true), hist)).toEqual({
      choice: { ivaPct: 5, inc: true },
      origin: "ingredient",
    });
  });

  it("«sin impuesto» definido también manda sobre el historial", () => {
    expect(effectiveIngredientTax(row(0), hist)).toEqual({
      choice: { ivaPct: 0, inc: false },
      origin: "ingredient",
    });
  });

  it("sin definir, el de la última compra — y se distingue", () => {
    expect(effectiveIngredientTax(row(null), hist)).toEqual({
      choice: hist,
      origin: "history",
    });
  });

  it("sin definir y sin historial: nada", () => {
    expect(effectiveIngredientTax(row(null), null)).toBeNull();
    expect(effectiveIngredientTax(row(null), undefined)).toBeNull();
  });
});

describe("encodeIngredientTax / decodeIngredientTax", () => {
  it("«sin definir» tiene su propio valor, distinto de «sin impuesto»", () => {
    expect(encodeIngredientTax(null)).toBe(INGREDIENT_TAX_UNSET);
    expect(encodeIngredientTax({ ivaPct: 0, inc: false })).toBe("none");
    expect(decodeIngredientTax(INGREDIENT_TAX_UNSET)).toBeNull();
    expect(decodeIngredientTax("none")).toEqual({ ivaPct: 0, inc: false });
  });

  it("usa la misma codificación que la línea de compra", () => {
    expect(encodeIngredientTax({ ivaPct: 19, inc: true })).toBe("iva:19+inc");
    expect(decodeIngredientTax("iva:19+inc")).toEqual({ ivaPct: 19, inc: true });
    expect(decodeIngredientTax("inc")).toEqual({ ivaPct: 0, inc: true });
  });

  it("un valor que no existe se lee como «sin definir», no como «sin impuesto»", () => {
    expect(decodeIngredientTax("")).toBeNull();
    expect(decodeIngredientTax("iva:lo-que-sea")).toBeNull();
  });
});

describe("filtro de impuesto", () => {
  const items = [
    { purchaseTaxIvaPct: 19, purchaseTaxInc: false, historyTax: null },
    { purchaseTaxIvaPct: null, purchaseTaxInc: false, historyTax: { ivaPct: 5, inc: false } },
    { purchaseTaxIvaPct: null, purchaseTaxInc: false, historyTax: null },
    { purchaseTaxIvaPct: 19, purchaseTaxInc: true, historyTax: { ivaPct: 0, inc: false } },
    { purchaseTaxIvaPct: 0, purchaseTaxInc: false, historyTax: null },
  ];

  it("ofrece solo los valores EFECTIVOS que existen, más «sin definir»", () => {
    expect(ingredientTaxFilterValues(items)).toEqual(["none", "iva:5", "iva:19", "iva:19+inc", INGREDIENT_TAX_UNSET]);
  });

  it("no ofrece «sin definir» si todos tienen un impuesto efectivo", () => {
    expect(ingredientTaxFilterValues(items.filter((_, idx) => idx !== 2))).toEqual([
      "none", "iva:5", "iva:19", "iva:19+inc",
    ]);
  });

  it("el filtro mira el valor efectivo, no solo el definido", () => {
    const effective = (i: (typeof items)[number]) => effectiveIngredientTax(i, i.historyTax);
    expect(items.filter((i) => matchesIngredientTaxFilter(effective(i), "iva:5"))).toEqual([items[1]]);
    expect(items.filter((i) => matchesIngredientTaxFilter(effective(i), INGREDIENT_TAX_UNSET))).toEqual([items[2]]);
    expect(items.filter((i) => matchesIngredientTaxFilter(effective(i), "all"))).toEqual(items);
  });
});
