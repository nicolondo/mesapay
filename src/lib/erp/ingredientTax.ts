// Impuesto de COMPRA por defecto de un insumo — LÓGICA PURA, sin BD.
//
// El insumo puede traer dicho con qué impuesto se COMPRA (IVA a una tarifa
// del país y/o impuesto al consumo, la misma forma que admite una línea de
// compra). Con eso, agregarlo a una orden de compra o a una factura manual
// crea la línea ya con su impuesto, en vez de adivinarlo del historial.
//
// Precedencia, de más a menos específico:
//   1. lo definido en el insumo  (origin "ingredient")
//   2. el de la ÚLTIMA compra    (origin "history", como hasta hoy)
//   3. nada                      (null — la pantalla muestra «—»)
//
// «Sin definir» (1) y «sin impuesto» (IVA 0 sin consumo) son distintos: lo
// segundo lo eligió alguien y manda sobre el historial. En la base eso es
// `purchaseTaxIvaPct` NULL vs 0; `purchaseTaxInc` solo cuenta con la tarifa
// definida (un CHECK lo garantiza, y acá se respeta igual por si una fila
// vieja llegara torcida).
//
// Nada de esto toca ventas, compras ya hechas ni contabilidad asentada: solo
// con qué nace una línea NUEVA, que sigue siendo editable.

import { decodeLineTax, encodeLineTax, type LineTaxChoice } from "./purchaseLineTax";

/** Las dos columnas del insumo, tal como vienen de la base. */
export type IngredientTaxRow = {
  purchaseTaxIvaPct: number | null;
  purchaseTaxInc: boolean;
};

/** De dónde salió el impuesto que se ve en la lista. */
export type IngredientTaxOrigin = "ingredient" | "history";

export type EffectiveIngredientTax = {
  choice: LineTaxChoice;
  origin: IngredientTaxOrigin;
};

/** Valor del filtro y del select para «sin definir» (≠ "none" = sin impuesto). */
export const INGREDIENT_TAX_UNSET = "unset";

/** Valor del filtro para «todos». */
export const INGREDIENT_TAX_ALL = "all";

function validRate(pct: number | null): pct is number {
  return pct != null && Number.isInteger(pct) && pct >= 0 && pct <= 100;
}

/** El impuesto DEFINIDO en el insumo, o null si no lo tiene. */
export function ingredientTax(row: IngredientTaxRow): LineTaxChoice | null {
  if (!validRate(row.purchaseTaxIvaPct)) return null;
  return { ivaPct: row.purchaseTaxIvaPct, inc: row.purchaseTaxInc === true };
}

/** Las columnas a guardar. `null` = quitar (vuelve a mandar el historial). */
export function ingredientTaxRow(choice: LineTaxChoice | null): IngredientTaxRow {
  if (!choice) return { purchaseTaxIvaPct: null, purchaseTaxInc: false };
  return {
    purchaseTaxIvaPct: validRate(choice.ivaPct) ? choice.ivaPct : 0,
    purchaseTaxInc: choice.inc === true,
  };
}

/**
 * El impuesto que se MUESTRA y con el que nace una línea nueva: el del
 * insumo si lo tiene, si no el de su última compra, si no nada.
 */
export function effectiveIngredientTax(
  row: IngredientTaxRow,
  historyTax: LineTaxChoice | null | undefined,
): EffectiveIngredientTax | null {
  const own = ingredientTax(row);
  if (own) return { choice: own, origin: "ingredient" };
  if (historyTax) return { choice: historyTax, origin: "history" };
  return null;
}

/** Valor del `<option>`: "unset", "none", "iva:19", "inc", "iva:19+inc". */
export function encodeIngredientTax(choice: LineTaxChoice | null): string {
  return choice ? encodeLineTax(choice) : INGREDIENT_TAX_UNSET;
}

/**
 * Lee el valor del `<option>`. Lo que no se reconoce queda en «sin definir»
 * (null) y NO en «sin impuesto»: un valor roto no debe poder guardar un
 * impuesto que nadie eligió.
 */
export function decodeIngredientTax(value: string): LineTaxChoice | null {
  if (value === INGREDIENT_TAX_UNSET || value === "") return null;
  if (value === "none" || value === "inc") return decodeLineTax(value);
  return /^iva:\d{1,3}(\+inc)?$/.test(value) ? decodeLineTax(value) : null;
}

/** Codificación del impuesto efectivo de un insumo (para filtrar y agrupar). */
export function effectiveIngredientTaxValue(effective: EffectiveIngredientTax | null): string {
  return effective ? encodeLineTax(effective.choice) : INGREDIENT_TAX_UNSET;
}

/**
 * Opciones del filtro: solo los impuestos EFECTIVOS que de verdad hay en la
 * lista (sin impuesto, cada tarifa, con consumo…), en orden, y «sin definir»
 * al final si alguno no tiene ninguno. Sin opciones vacías que no filtran nada.
 */
export function ingredientTaxFilterValues(
  items: readonly (IngredientTaxRow & { historyTax?: LineTaxChoice | null })[],
): string[] {
  const seen = new Set<string>();
  for (const item of items) {
    seen.add(effectiveIngredientTaxValue(effectiveIngredientTax(item, item.historyTax)));
  }
  const unset = seen.delete(INGREDIENT_TAX_UNSET);
  const ordered = [...seen].sort((a, b) => {
    const da = decodeLineTax(a);
    const db = decodeLineTax(b);
    return Number(da.inc) - Number(db.inc) || da.ivaPct - db.ivaPct;
  });
  return unset ? [...ordered, INGREDIENT_TAX_UNSET] : ordered;
}

/** ¿El insumo pasa el filtro de impuesto elegido? */
export function matchesIngredientTaxFilter(
  effective: EffectiveIngredientTax | null,
  filter: string,
): boolean {
  if (filter === INGREDIENT_TAX_ALL) return true;
  return effectiveIngredientTaxValue(effective) === filter;
}
