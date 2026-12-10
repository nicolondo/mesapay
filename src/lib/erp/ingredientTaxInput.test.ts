import { describe, expect, it } from "vitest";
import { parseIngredientTaxInput } from "./ingredientTaxInput";

const CO = [0, 5, 19];
const MX = [0, 8, 16];

describe("parseIngredientTaxInput — los tres estados, sin ambigüedad", () => {
  it("«quitar»: NULL y consumo falso", () => {
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: null }, CO))
      .toEqual({ ok: true, row: { purchaseTaxIvaPct: null, purchaseTaxInc: false } });
  });

  it("«sin impuesto»: 0 y consumo falso", () => {
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: 0, purchaseTaxInc: false }, CO))
      .toEqual({ ok: true, row: { purchaseTaxIvaPct: 0, purchaseTaxInc: false } });
  });

  it("«solo consumo»: 0 y consumo verdadero", () => {
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: 0, purchaseTaxInc: true }, CO))
      .toEqual({ ok: true, row: { purchaseTaxIvaPct: 0, purchaseTaxInc: true } });
  });

  it("acepta las tarifas del país", () => {
    for (const pct of CO) expect(parseIngredientTaxInput({ purchaseTaxIvaPct: pct }, CO).ok).toBe(true);
    for (const pct of MX) expect(parseIngredientTaxInput({ purchaseTaxIvaPct: pct }, MX).ok).toBe(true);
  });
});

describe("rechaza lo que el selector del país no ofrece", () => {
  it("H7: una tarifa inventada no se guarda", () => {
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: 17 }, CO)).toMatchObject({ ok: false, error: "tax_rate_unavailable" });
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: 73 }, CO)).toMatchObject({ ok: false, error: "tax_rate_unavailable" });
    // 8 % es de México, no de Colombia.
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: 8 }, CO)).toMatchObject({ ok: false, error: "tax_rate_unavailable" });
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: 8 }, MX).ok).toBe(true);
  });

  it("H7: IVA nulo con consumo verdadero es contradictorio", () => {
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: null, purchaseTaxInc: true }, CO))
      .toMatchObject({ ok: false, error: "tax_contradictory" });
  });

  it("H7: mandar solo el booleano no dice qué tarifa queda", () => {
    expect(parseIngredientTaxInput({ purchaseTaxInc: true }, CO)).toMatchObject({ ok: false, error: "tax_contradictory" });
    expect(parseIngredientTaxInput({ purchaseTaxInc: false }, CO)).toMatchObject({ ok: false, error: "tax_contradictory" });
  });

  it("rechaza lo que no es un entero en rango", () => {
    for (const pct of [-1, 101, 19.5, Number.NaN]) {
      expect(parseIngredientTaxInput({ purchaseTaxIvaPct: pct }, CO).ok).toBe(false);
    }
  });
});

describe("editar otra propiedad no invalida un valor histórico", () => {
  it("sin campos de impuesto, no hay nada que escribir ni que validar", () => {
    expect(parseIngredientTaxInput({}, CO)).toEqual({ ok: true, row: null });
  });

  it("una tarifa vieja que el país ya no ofrece se conserva si no se reescribe", () => {
    // El insumo tiene 17 % de una época anterior y se edita solo el nombre:
    // el validador no se mete (row null = no tocar).
    expect(parseIngredientTaxInput({}, CO)).toEqual({ ok: true, row: null });
  });

  it("pero volver a ESCRIBIR esa tarifa vieja sí se rechaza", () => {
    expect(parseIngredientTaxInput({ purchaseTaxIvaPct: 17 }, CO).ok).toBe(false);
  });
});
