/**
 * Montos contables guardados en BIGINT → centavos `number`.
 *
 * Un INT4 sólo llega a 2.147.483.647 centavos ($21.474.836,47): el
 * asiento-resumen MENSUAL de ventas de un comercio mediano lo pasa de largo.
 * Por eso son BIGINT las líneas de asiento (JournalLine.debitCents /
 * creditCents) y los montos contables que las alimentan (FixedAsset,
 * DeferredItem, Budget, TaxFiling, BankStatementLine).
 *
 * Prisma devuelve esas columnas como `bigint` de JS (y `SUM` de un BIGINT en
 * SQL crudo es NUMERIC: las consultas lo castean `::bigint`). El resto de la
 * app —cálculos, JSON, props de Server → Client Components— trabaja con
 * centavos `number`, y `JSON.stringify` revienta con un `bigint`. Se convierte
 * en el punto de lectura, antes de sumar o serializar. Un `number` es exacto
 * hasta 2^53 (~$90 billones en centavos): lo que no quepa se rechaza en vez de
 * redondearse en silencio; la migración pone el mismo rango como CHECK.
 */
export type StoredCents = number | bigint;

export function centsToNumber(value: StoredCents): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount)) throw new RangeError("ledger_amount_out_of_range");
  return amount;
}

type LineCents = { debitCents: StoredCents; creditCents: StoredCents };

export type NumericLineCents<T extends LineCents> = Omit<T, keyof LineCents> & {
  debitCents: number;
  creditCents: number;
};

/** Una línea de asiento con débito y crédito en `number` (no muta la original). */
export function lineCentsToNumbers<T extends LineCents>(line: T): NumericLineCents<T> {
  return {
    ...line,
    debitCents: centsToNumber(line.debitCents),
    creditCents: centsToNumber(line.creditCents),
  };
}

/** Lecturas parciales, relaciones y agregados (_sum) de Prisma. No convierte IDs. */
export type NumericCents<T> = T extends Date ? T : T extends object ? {
  [K in keyof T]: K extends `${string}Cents`
    ? Exclude<T[K], bigint> | (bigint extends T[K] ? number : never)
    : NumericCents<T[K]>;
} : T;

/**
 * Borde de lectura de gastos, comprobantes y soportes. Sólo recorre filas
 * planas y listas. Conserva fechas, Decimal, bytes y bigint ajenos al dinero.
 * Las copias leen Prisma directamente y conservan su formato sin pérdidas.
 */
export function numericCents<T>(row: T): NumericCents<T> {
  if (Array.isArray(row)) return row.map(numericCents) as NumericCents<T>;
  if (!row || typeof row !== "object" || Object.getPrototypeOf(row) !== Object.prototype) {
    return row as NumericCents<T>;
  }
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key,
    key.endsWith("Cents") && typeof value === "bigint" ? centsToNumber(value) : numericCents(value),
  ])) as NumericCents<T>;
}

export async function readCents<T>(query: PromiseLike<T>): Promise<NumericCents<Awaited<T>>> {
  return numericCents(await query);
}
