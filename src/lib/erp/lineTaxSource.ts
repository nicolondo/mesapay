// De dónde salió el impuesto de una línea de compra — LÓGICA PURA.
//
// Antes se adivinaba: «si ya hay una tarifa, es que alguien la eligió». Eso
// dejaba que al sustituir el insumo A (19 %) por el B (5 %) la línea se
// quedara con el 19 % de A, y que un impuesto meramente SUGERIDO sobreviviera
// a un cambio de proveedor.
//
// Ahora cada línea dice su origen:
//
//   · "suggested" — lo puso la regla. Se RECALCULA al cambiar el insumo o el
//     proveedor, incluido llegar a «sin impuesto».
//   · "edited"    — lo eligió el operador. No se toca nunca.
//   · "document"  — lo trae la factura leída. No se toca nunca; es la cifra
//     con la que ya se contrastó el Total impreso.

export type LineTaxSource = "suggested" | "edited" | "document";

/** ¿Se puede volver a calcular el impuesto de esta línea? */
export function taxIsRecalculable(source: LineTaxSource | undefined): boolean {
  // Sin marca explícita se trata como sugerido: una línea recién creada por
  // la pantalla no es una decisión del operador.
  return (source ?? "suggested") === "suggested";
}
