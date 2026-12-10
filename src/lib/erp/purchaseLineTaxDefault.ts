// Con qué impuesto NACE una línea de compra nueva — LÓGICA PURA, sin BD.
//
// UNA sola regla, para que la lista de Insumos, «Nueva orden», la orden
// sugerida por proveedor, «Agregar los habituales», «Sugerir por reorden» y
// la fila manual de una factura respondan siempre lo mismo:
//
//   1. el impuesto DEFINIDO en la ficha del insumo   (origin "ingredient")
//   2. su última compra RECIBIDA a ESE proveedor      (origin "supplier")
//   3. su última compra RECIBIDA con cualquier otro   (origin "any")
//   4. sin impuesto                                   (origin "none")
//
// Qué NO hace, y por qué:
//  · nunca hereda el impuesto de la línea anterior ni de otro insumo: si no
//    hay ninguno de los tres orígenes, la línea nace SIN impuesto;
//  · `inc` es solo la MARCA de impuesto al consumo. El consumo es un importe
//    específico de una compra concreta, así que no se deduce un porcentaje
//    dividiéndolo por el neto: aplicarlo a otra cantidad o a otro precio
//    daría un impuesto distinto del real. El importe lo pone el operador o
//    viene explícito en la factura.
//
// Un cero EXPLÍCITO en la ficha («sin impuesto») es una decisión y gana al
// historial; «sin definir» (null) es lo que deja seguir bajando de nivel.

import type { LineTaxChoice } from "./purchaseLineTax";

/** De dónde salió el impuesto que se propone. */
export type LineTaxOrigin = "ingredient" | "supplier" | "any" | "none";

export type LineTaxSources = {
  /** Lo definido en la ficha del insumo (null = sin definir). */
  ingredient: LineTaxChoice | null;
  /** Última compra RECIBIDA de ese insumo a ESE proveedor. */
  supplier?: LineTaxChoice | null;
  /** Última compra RECIBIDA de ese insumo con cualquier proveedor. */
  any?: LineTaxChoice | null;
};

export type ResolvedLineTax = { choice: LineTaxChoice; origin: LineTaxOrigin };

/** Sin impuesto: el suelo de la regla, nunca «lo que hubiera antes». */
export const NO_LINE_TAX: LineTaxChoice = { ivaPct: 0, inc: false };

export function resolveLineTaxDefault(sources: LineTaxSources): ResolvedLineTax {
  if (sources.ingredient) return { choice: sources.ingredient, origin: "ingredient" };
  if (sources.supplier) return { choice: sources.supplier, origin: "supplier" };
  if (sources.any) return { choice: sources.any, origin: "any" };
  return { choice: NO_LINE_TAX, origin: "none" };
}
