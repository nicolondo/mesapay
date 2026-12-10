// Partir una selección grande en lotes para las acciones masivas de Insumos.
//
// La API acepta como mucho `BULK_MAX_IDS` por petición. Con más, el cliente
// mandaba uno solo y la respuesta era un error genérico: el operador no
// sabía si se había aplicado algo. Ahora se parte acá y se suma el avance
// real de cada lote.

/** Tope de ids por petición (el mismo que valida el esquema del API). */
export const BULK_MAX_IDS = 1000;

/** Ids únicos, en orden, repartidos en lotes de como mucho `BULK_MAX_IDS`. */
export function splitBulkIds(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids)];
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += BULK_MAX_IDS) {
    batches.push(unique.slice(i, i + BULK_MAX_IDS));
  }
  return batches;
}

/** Un lote falló: `applied` son los que SÍ se alcanzaron a aplicar antes. */
export class BulkPartialError extends Error {
  constructor(readonly applied: number, readonly cause?: unknown) {
    super("bulk_partial_failed");
    this.name = "BulkPartialError";
  }
}
