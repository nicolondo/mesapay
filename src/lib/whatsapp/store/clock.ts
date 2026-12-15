import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

// Los plazos persistentes se calculan y vencen en el mismo reloj UTC.
// Truncar evita que el redondeo de TIMESTAMP(3) difiera el primer reclamo.
export async function databaseNow(tx: Prisma.TransactionClient = db) {
  const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC') AS now`;
  return row.now;
}
