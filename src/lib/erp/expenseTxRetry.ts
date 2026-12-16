// Reintentos de las transacciones de gastos (editar, abonar, crear, copiar
// plantillas). Dos reglas:
//
//  1. Ningún candado se decide con datos sin bloquear. Una ruta elige qué
//     candados tomar con una lectura previa; ya dentro, con la fila del gasto
//     bloqueada, vuelve a mirar. Si los datos frescos piden un candado
//     ANTERIOR en el orden (ver expenseLocks.ts) que no tomó, NO lo pide
//     fuera de orden: aborta con `RetryWithFreshData` y la transacción se
//     repite desde cero, eligiendo sus candados con esos datos.
//  2. Red de seguridad: si aun así la base interrumpe la transacción por un
//     interbloqueo (40P01) o un conflicto de serialización (40001 / P2034),
//     se reintenta. Agotados los intentos, la ruta responde 409
//     `expense_busy` (con su mensaje traducido), nunca un 500 crudo.

/** Abortar este intento y repetir la transacción con datos frescos. */
export class RetryWithFreshData extends Error {
  constructor(public readonly reason: string) {
    super(`retry:${reason}`);
  }
}

/** Se agotaron los intentos: la ruta responde 409 `expense_busy`. */
export class ExpenseBusyError extends Error {
  constructor() {
    super("expense_busy");
  }
}

const RETRYABLE_SQLSTATES = new Set(["40P01", "40001"]);

/** ¿La base interrumpió la transacción por interbloqueo o serialización? */
export function isRetryableTxError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  if (e.code === "P2034") return true;
  if (typeof e.meta?.code === "string" && RETRYABLE_SQLSTATES.has(e.meta.code)) return true;
  if (typeof e.code === "string" && RETRYABLE_SQLSTATES.has(e.code)) return true;
  const msg = typeof e.message === "string" ? e.message : "";
  return /\b40P01\b|\b40001\b|deadlock detected|could not serialize access/i.test(msg);
}

/** Intentos por operación (la primera + reintentos). */
export const EXPENSE_TX_ATTEMPTS = 3;

/**
 * Corre `attempt` hasta `max` veces mientras pida datos frescos o la base la
 * interrumpa (con una espera corta y creciente entre intentos). Cualquier
 * otro error se propaga tal cual. Agotados los intentos: `ExpenseBusyError`.
 */
export async function runExpenseTx<T>(attempt: (n: number) => Promise<T>, max = EXPENSE_TX_ATTEMPTS): Promise<T> {
  for (let n = 0; n < max; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      if (!(err instanceof RetryWithFreshData) && !isRetryableTxError(err)) throw err;
      if (n < max - 1) await new Promise((r) => setTimeout(r, 25 * (n + 1) + Math.floor(Math.random() * 25)));
    }
  }
  throw new ExpenseBusyError();
}
