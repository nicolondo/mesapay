/**
 * La ARITMÉTICA del descuento por comensal, sin nada de servidor.
 *
 * Vive aparte de `dinerDiscount.ts` —que importa la base— para que la
 * pantalla de caja pueda proyectar con EXACTAMENTE la misma fórmula lo
 * que el servidor va a calcular. Proyectarlo de otra manera hacía que el
 * botón ofreciera un total y el checkout mostrara otro, sin que nadie
 * hubiera tocado la cuenta.
 */

export const MAX_DISCOUNT_PCT = 100;

/**
 * Redondea al peso más cercano y nunca devuelve más que el subtotal — un
 * descuento no puede volver la cuenta negativa ni siquiera con un 100 %
 * sobre un subtotal raro.
 */
export function computeDiscountCents(
  subtotalCents: number,
  percent: number | null | undefined,
): number {
  if (!percent || percent <= 0) return 0;
  if (subtotalCents <= 0) return 0;
  const capped = Math.min(percent, MAX_DISCOUNT_PCT);
  return Math.min(subtotalCents, Math.round((subtotalCents * capped) / 100));
}

/** La tasa pactada, sin reconstruir decimales en cuentas anteriores. */
export function orderDiscountPct(order: { discountBps?: number | null; discountPct: number | null }) {
  return order.discountBps == null ? order.discountPct : order.discountBps / 100;
}
