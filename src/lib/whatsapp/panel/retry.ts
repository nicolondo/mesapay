import { Prisma } from "@prisma/client";

// Abrazo mortal y fallo de serialización: PostgreSQL deshace la transacción
// entera, así que repetirla es seguro.
const RETRYABLE_SQLSTATE = new Set(["40P01", "40001"]);

/**
 * ¿La base abortó la transacción por un conflicto que se resuelve repitiéndola?
 * Prisma lo entrega de tres formas: P2034 (escritura con la API), P2010 con
 * el SQLSTATE en `meta.code` (SQL crudo) o un error desconocido con el texto
 * de PostgreSQL (updateMany dentro de una transacción interactiva).
 */
export function isRetryableConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2034") return true;
    const state = (error.meta as { code?: unknown } | undefined)?.code;
    if (typeof state === "string" && RETRYABLE_SQLSTATE.has(state)) return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError || error instanceof Prisma.PrismaClientUnknownRequestError) {
    return /deadlock detected|could not serialize access/.test(error.message);
  }
  return false;
}

/**
 * Repite una operación transaccional COMPLETA ante un abrazo mortal o un
 * fallo de serialización, con pocos intentos y una espera breve y aleatoria.
 * Va siempre por fuera de `db.$transaction`: nunca reintenta media transacción.
 */
export async function withConflictRetry<T>(operation: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !isRetryableConflict(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 15 * attempt + Math.random() * 25));
    }
  }
}
