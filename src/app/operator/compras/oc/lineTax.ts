// El estado fiscal de una fila de «Nueva orden de compra».
//
// REGLA DE DISEÑO: una fila NO guarda el impuesto sugerido.
//
// Durante cuatro revisiones el impuesto sugerido se copiaba dentro del
// estado de cada línea, y cada ruta asíncrona nueva (volver al proveedor
// anterior, «Sugerir por reorden», «Deshacer») dejaba una copia vieja que
// acababa guardando IVA 0 %. Parchear ruta por ruta no cierra la clase de
// error: lo que la cierra es que la copia no exista.
//
// Por eso una fila solo dice de QUIÉN es su impuesto:
//
//   · { origin: "suggested" } — lo decide la regla. No hay valor que copiar,
//     ni que invalidar al cambiar de proveedor, ni que restaurar al deshacer.
//     Se DERIVA al pintar, del mapa vigente, y lo resuelve el servidor al
//     guardar (`taxDefault: true`).
//   · { origin: "edited", … }  — lo eligió el operador. Ese sí viaja con la
//     fila, se conserva al cambiar de proveedor y se envía explícito.
//
// Si no hay mapa válido para la selección actual, una fila sugerida no se
// puede derivar: la pantalla lo dice y el guardado está bloqueado.

import { parseLineTax, type LineTaxChoice } from "@/lib/erp/purchaseLineTax";

export type LineTax =
  | { origin: "suggested" }
  | { origin: "edited"; choice: LineTaxChoice; incRaw: string; incIsPct: boolean };

/** El estado de una fila nueva: siempre sugerida. */
export const SUGGESTED_TAX: LineTax = { origin: "suggested" };

/** Lo que se muestra y se calcula para una fila ya resuelta. */
export type DerivedLineTax = {
  choice: LineTaxChoice;
  incRaw: string;
  incIsPct: boolean;
  origin: "suggested" | "edited";
};

/**
 * El impuesto que se MUESTRA para una fila.
 *
 * `null` = todavía no se puede saber: o no hay insumo, o no hay mapa válido
 * del proveedor activo. La fila lo dice («calculando…») y el pie no suma.
 *
 * Una fila sugerida cuyo insumo no está en el mapa nace SIN impuesto: el
 * mapa solo trae los que de verdad tienen uno por defecto, y eso es
 * exactamente lo que resolverá el servidor.
 */
export function deriveLineTax(
  tax: LineTax,
  defaults: Record<string, string> | undefined,
  ingredientId: string | null,
): DerivedLineTax | null {
  if (tax.origin === "edited") {
    return { choice: tax.choice, incRaw: tax.incRaw, incIsPct: tax.incIsPct, origin: "edited" };
  }
  if (!defaults || ingredientId == null) return null;
  const encoded = defaults[ingredientId];
  // El consumo de una sugerencia nace SIN importe: es específico de una
  // compra concreta y no se deduce de otra.
  return {
    choice: encoded ? (parseLineTax(encoded) ?? { ivaPct: 0, inc: false }) : { ivaPct: 0, inc: false },
    incRaw: "",
    incIsPct: true,
    origin: "suggested",
  };
}

/** El operador eligió un impuesto: desde aquí la fila lo lleva consigo. */
export function editLineTax(choice: LineTaxChoice, incRaw = "", incIsPct = true): LineTax {
  // Sin consumo no hay importe de consumo que conservar.
  return { origin: "edited", choice, incRaw: choice.inc ? incRaw : "", incIsPct };
}
