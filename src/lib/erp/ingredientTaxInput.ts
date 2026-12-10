// Validación del impuesto de compra que llega por la API — LÓGICA PURA.
//
// La usan POST, PATCH y el lote, para que los tres acepten y rechacen lo
// mismo. Tres estados y ninguna ambigüedad:
//
//   · «quitar»        → purchaseTaxIvaPct NULL,  purchaseTaxInc false
//   · «sin impuesto»  → purchaseTaxIvaPct 0,     purchaseTaxInc false
//   · «solo consumo»  → purchaseTaxIvaPct 0,     purchaseTaxInc true
//
// Reglas:
//  · la tarifa tiene que ser UNA DE LAS DEL PAÍS del comercio
//    (`purchaseTaxRates`): guardar un 17 % que el selector no ofrece deja un
//    insumo que nadie puede reproducir desde la pantalla;
//  · el consumo sin tarifa es contradictorio (y el CHECK de la base lo
//    rechaza): «sin definir» es UN estado, no dos columnas sueltas;
//  · mandar solo el booleano no dice qué tarifa queda → 400, en vez de
//    ignorarlo en silencio.
//
// Solo se valida lo que se va a ESCRIBIR. Editar otra propiedad de un insumo
// que guarda una tarifa de otra época devuelve `row: null` y no la toca: una
// tarifa histórica no se invalida por cambiarle el nombre al insumo.

import type { IngredientTaxRow } from "./ingredientTax";

export type IngredientTaxInput = {
  purchaseTaxIvaPct?: number | null;
  purchaseTaxInc?: boolean;
};

export type IngredientTaxInputError = "tax_rate_unavailable" | "tax_contradictory";

export type IngredientTaxInputResult =
  /** `row` null = el cuerpo no pide cambiar el impuesto. */
  | { ok: true; row: IngredientTaxRow | null }
  | { ok: false; error: IngredientTaxInputError };

export function parseIngredientTaxInput(
  body: IngredientTaxInput,
  rates: readonly number[],
): IngredientTaxInputResult {
  const hasPct = Object.prototype.hasOwnProperty.call(body, "purchaseTaxIvaPct");
  const hasInc = Object.prototype.hasOwnProperty.call(body, "purchaseTaxInc");
  if (!hasPct && !hasInc) return { ok: true, row: null };
  // El booleano solo no basta: no dice si la tarifa queda, se pone en 0 o se
  // quita. Antes se ignoraba y la respuesta era 200 sin haber hecho nada.
  if (!hasPct) return { ok: false, error: "tax_contradictory" };

  const pct = body.purchaseTaxIvaPct ?? null;
  const inc = body.purchaseTaxInc === true;
  if (pct == null) {
    // Quitar: el consumo no puede sobrevivir a la tarifa.
    return inc ? { ok: false, error: "tax_contradictory" } : { ok: true, row: { purchaseTaxIvaPct: null, purchaseTaxInc: false } };
  }
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) return { ok: false, error: "tax_rate_unavailable" };
  if (!rates.includes(pct)) return { ok: false, error: "tax_rate_unavailable" };
  return { ok: true, row: { purchaseTaxIvaPct: pct, purchaseTaxInc: inc } };
}
