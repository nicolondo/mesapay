// Estado de la carga fiscal de «Nueva orden de compra» — LÓGICA PURA.
//
// Antes eran dos banderas sueltas (`taxDefaults` y `taxLoadFailed`) y de ahí
// salían varios agujeros: una respuesta 200 con JSON ilegible se tomaba como
// «mapa vacío» y la orden se guardaba exenta; el fallo de una consulta
// AUXILIAR (ficha de precios, ingredientes) impedía instalar el mapa fiscal y
// dejaba viva la línea del proveedor anterior; «Reintentar» habilitaba el
// guardado con la respuesta todavía en vuelo; y el atajo de teclado no
// miraba ninguna bandera.
//
// Ahora es UNA máquina de estados, atada al proveedor para el que se pidió:
//
//     pendiente ──respuesta válida de ESE proveedor──▶ válida
//         │                                              │
//         └──error, timeout o cuerpo ilegible──▶ fallida ─┘ (reintentar)
//
// Reglas que se derivan de ahí, y que la pantalla no puede saltarse:
//  · solo `válida` —y para el proveedor ACTIVO— permite guardar;
//  · una respuesta que llega tarde, para otro proveedor, se descarta;
//  · una respuesta válida SIN entradas es `válida` (ese comercio no tiene
//    impuestos por defecto), que es distinto de no haber podido preguntar.

import { z } from "zod";
import { parseLineTax } from "@/lib/erp/purchaseLineTax";

/** Un timeout es tan «fallida» como un 503: nunca «sin impuesto». */
export const TAX_DEFAULTS_TIMEOUT_MS = 10_000;

/**
 * Cuerpo de `/suppliers/{id}/line-tax-defaults`, validado de verdad: cada
 * código tiene que pertenecer a la codificación que emite el servidor
 * (`none`, `inc`, `iva:N`, `iva:N+inc`).
 *
 * Aceptar cualquier cadena dejó pasar un mapa con el código «ilegible», que
 * `decodeLineTax` convertía en «sin impuesto» y guardaba compras al 0 %. Una
 * sola entrada inválida invalida TODA la respuesta: con el catálogo fiscal
 * en duda, no se guarda.
 */
const bodySchema = z.object({
  defaults: z
    .record(z.string(), z.string().refine((v) => parseLineTax(v) !== null, { message: "código de impuesto desconocido" }))
    .optional(),
});

export type TaxDefaultsState =
  | { status: "idle" }
  | { status: "pending"; supplierId: string }
  | { status: "ready"; supplierId: string; defaults: Record<string, string> }
  | { status: "failed"; supplierId: string };

export const IDLE_TAX_DEFAULTS: TaxDefaultsState = { status: "idle" };

/** Se empieza a pedir el mapa de un proveedor. */
export function taxDefaultsPending(supplierId: string): TaxDefaultsState {
  return { status: "pending", supplierId };
}

/**
 * Llega una respuesta. `supplierId` es el proveedor PARA EL QUE SE PIDIÓ: si
 * ya no es el activo, el llamador la descarta (ver `acceptsResponse`).
 *
 * Un cuerpo que no cumple el esquema es `failed`, no un mapa vacío: con el
 * catálogo fiscal roto, guardar exento es peor que no dejar guardar.
 */
export function taxDefaultsFromResponse(
  supplierId: string,
  ok: boolean,
  body: unknown,
): TaxDefaultsState {
  if (!ok) return { status: "failed", supplierId };
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return { status: "failed", supplierId };
  return { status: "ready", supplierId, defaults: parsed.data.defaults ?? {} };
}

/** ¿Esta respuesta sigue siendo la del proveedor que se está mirando? */
export function acceptsResponse(state: TaxDefaultsState, supplierId: string | null): boolean {
  return supplierId != null && state.status !== "idle" && state.supplierId === supplierId;
}

/**
 * El mapa que puede usar la pantalla: SOLO si está `ready` y es del proveedor
 * activo. En cualquier otro caso, `undefined` — y entonces una línea nace sin
 * impuesto resuelto, que es lo que bloquea el guardado.
 */
export function usableDefaults(
  state: TaxDefaultsState,
  supplierId: string | null,
): Record<string, string> | undefined {
  return state.status === "ready" && supplierId != null && state.supplierId === supplierId
    ? state.defaults
    : undefined;
}

/** ¿Se puede guardar? Solo con el mapa fiscal resuelto del proveedor activo. */
export function canSubmitWithTaxDefaults(
  state: TaxDefaultsState,
  supplierId: string | null,
): boolean {
  return usableDefaults(state, supplierId) !== undefined;
}
