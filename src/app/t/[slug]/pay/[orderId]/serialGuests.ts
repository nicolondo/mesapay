/**
 * Clave estable de la lista de comensales ya cobrados en el cobro individual
 * en serie: el efecto que pasa al siguiente comensal depende de ella.
 * `JSON.stringify` no se confunde nunca entre listas distintas
 * (["An", "a"] y ["A", "na"] darían "Ana" con `join("")`).
 */
export function serialGuestsKey(guestsPaid: readonly string[]): string {
  return JSON.stringify(guestsPaid);
}
