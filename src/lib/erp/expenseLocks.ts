// Candados de un GASTO dentro de una transacción. Toda operación que lea un
// gasto para decidir algo (editar, abonar, cruzar, copiar una plantilla) y
// después lo escriba, lo hace bajo candado y valida DESPUÉS de tomarlo: así
// dos ediciones, o una edición y un abono, nunca deciden sobre una foto
// vieja.
//
// ORDEN ÚNICO de candados (quien necesite varios los toma en este orden; si
// todos lo respetan no hay interbloqueos):
//   0. plantilla recurrente  `expense-template-copy:<plantilla>` (sólo el cron)
//   1. documento del proveedor `supplier-document:<comercio>:<número>`
//      (`lockSupplierDocument`: altas y ediciones que revisan duplicados,
//      notas crédito de proveedor)
//   2. cuentas por pagar del proveedor `supplier-payables:<comercio>:<proveedor>`
//      (`lockSupplierPayables`: comprobantes de egreso, cruces, notas crédito)
//   3. la fila del gasto (`FOR UPDATE`, esta función; los abonos y cruces
//      la toman con `loadSupplierPayables({ forUpdate: true })`)
//   4. la fila del comercio (`numberPendingExpenses`, consecutivo G-0001)
import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * Bloquea la fila del gasto hasta el fin de la transacción (candado 3).
 * Devuelve false si no existe o es de otro comercio.
 */
export async function lockExpenseRow(tx: Tx, restaurantId: string, expenseId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "Expense" WHERE id = ${expenseId} AND "restaurantId" = ${restaurantId} FOR UPDATE`;
  return rows.length === 1;
}

/** Candado de las copias de una plantilla recurrente (candado 0, sólo el cron). */
export async function lockTemplateCopies(tx: Tx, templateId: string): Promise<void> {
  const key = `expense-template-copy:${templateId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/** Proveedores cuyas cuentas por pagar hay que bloquear, en orden estable (candado 2). */
export function payableSupplierLockOrder(...ids: Array<string | null | undefined>): string[] {
  return [...new Set(ids.filter((x): x is string => Boolean(x)))].sort();
}

/** Tiempo de las transacciones de gastos: esperan candados de otras ediciones o abonos. */
export const EXPENSE_TX_OPTS = { maxWait: 10_000, timeout: 20_000 } as const;
