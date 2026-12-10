// De dónde salió el impuesto de una línea de compra — LÓGICA PURA.
//
// Antes se adivinaba: «si ya hay una tarifa, es que alguien la eligió». Eso
// dejaba que al sustituir el insumo A (19 %) por el B (5 %) la línea se
// quedara con el 19 % de A, y que un impuesto meramente SUGERIDO sobreviviera
// a un cambio de proveedor.
//
// Ahora cada línea dice su origen:
//
//   · "suggested" — lo puso la regla.
//   · "edited"    — lo eligió el operador.
//
// Y DOS cambios distintos, con reglas distintas:
//
//   · cambiar el PRODUCTO de la línea recalcula SIEMPRE el impuesto y el
//     consumo, estén como estén: lo que el operador eligió lo eligió para el
//     producto anterior, y arrastrarlo al nuevo es justo el error que dejaba
//     el IVA de A pegado a B;
//   · cambiar el PROVEEDOR conserva lo "edited" —incluido un 0 y un importe
//     de consumo digitado— y recalcula solo lo "suggested".
//
// `taxIsRecalculable` responde a la SEGUNDA pregunta (cambio de proveedor).
// El cambio de producto no la consulta: siempre recalcula.

export type LineTaxSource = "suggested" | "edited";

/**
 * ¿Se recalcula el impuesto de esta línea al cambiar de PROVEEDOR?
 *
 * Para un cambio de producto la respuesta es siempre sí y no hace falta
 * preguntarlo (ver arriba).
 */
export function taxIsRecalculable(source: LineTaxSource | undefined): boolean {
  // Sin marca explícita se trata como sugerido: una línea recién creada por
  // la pantalla no es una decisión del operador.
  return (source ?? "suggested") === "suggested";
}
