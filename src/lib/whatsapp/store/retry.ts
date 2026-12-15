import { Prisma } from "@prisma/client";
import { setTimeout as wait } from "node:timers/promises";
import { db } from "@/lib/db";

// El teléfono cambió durante la adquisición. Al lanzar dentro de la
// transacción Prisma hace rollback antes de volver a consultar el alias.
export class PhoneLockConflict extends Error {}

const aborted = (state: unknown) => state === "40P01" || state === "40001";

// Prisma devuelve P2034 en operaciones tipadas, P2010 + meta.code en SQL
// y, en algunas transacciones interactivas, sólo el diagnóstico de Postgres.
export function isRetryableConflict(error: unknown): boolean {
  if (error instanceof PhoneLockConflict) return true;
  if (error instanceof Error && "code" in error && aborted(error.code)) return true;
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2034" || aborted(error.meta?.code)) return true;
  } else if (!(error instanceof Prisma.PrismaClientUnknownRequestError)) return false;
  return /deadlock detected|could not serialize access|code:\s*["`]?(?:40P01|40001)\b/i.test(error.message);
}

// Sólo operaciones de base de datos completas. Un tx recibido pertenece al
// llamador, que reintenta desde fuera. No envolver el socket, la IA ni el push.
export async function withConflictRetry<T>(operation: () => Promise<T>, attempts = 3): Promise<T> {
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new RangeError("WA_RETRY_ATTEMPTS");
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !isRetryableConflict(error)) throw error;
      await wait(15 * attempt + Math.random() * 25);
    }
  }
}

export function storeTransaction<T>(
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: { timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel },
) {
  return withConflictRetry(() => db.$transaction(operation, options));
}
