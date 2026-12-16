import { Prisma, type StockMovementKind } from "@prisma/client";
import { z } from "zod";
import { isModuleEnabled } from "@/lib/modules";

/**
 * Historial (kardex) de un insumo: parámetros de la consulta, el saldo
 * después de cada movimiento y el documento que lo originó.
 *
 * El saldo es EXACTO porque la existencia solo cambia con un movimiento:
 * `applyStockMovement` actualiza `StockLevel` y escribe el movimiento con la
 * misma cantidad en la misma transacción, `disableInventoryTracking` deja el
 * saldo en cero con movimientos que lo cancelan, y el reinicio de datos borra
 * saldos y movimientos juntos. Los movimientos de un comercio se escriben de a
 * uno (bloqueo `lockStock`) y su `createdAt` lo pone la app al escribirlos
 * (después del bloqueo), con `id` creciente para los del mismo instante: el
 * orden (createdAt, id) es el orden en que se aplicaron.
 *
 * Saldo después de un movimiento = existencia actual − todo lo posterior a él
 * (de cualquier tipo, aunque la lista esté filtrada). Se calcula en UNA
 * sentencia para que la existencia y la suma salgan de la misma foto.
 */

export const LEDGER_KINDS = [
  "purchase_in", "purchase_return", "sale_consumption", "adjust_in", "adjust_out",
  "waste", "count_adjust", "production_in", "production_out", "transfer_in", "transfer_out",
] as const satisfies readonly StockMovementKind[];

/** Ids de Prisma (cuid) y similares: letras y números, sin nada raro. */
const idParam = z.string().regex(/^[a-z0-9]{10,40}$/i);

export const movementQuerySchema = z.object({
  ingredientId: idParam.optional(),
  cursor: idParam.optional(),
  kind: z.enum(LEDGER_KINDS).optional(),
  // `ledger=1`: saldo por movimiento + documento de origen + cabecera del
  // insumo. Solo con un insumo: el saldo de «todos» no significa nada.
  ledger: z.literal("1").optional(),
}).refine((q) => !q.ledger || !!q.ingredientId, { message: "ledger_requires_ingredient" });

export type MovementQuery = z.infer<typeof movementQuerySchema>;

/** Lee los parámetros de la URL; un valor vacío cuenta como ausente. */
export function parseMovementQuery(searchParams: URLSearchParams) {
  const raw: Record<string, string> = {};
  for (const key of ["ingredientId", "cursor", "kind", "ledger"]) {
    const value = searchParams.get(key);
    if (value) raw[key] = value;
  }
  return movementQuerySchema.safeParse(raw);
}

type Moment = { id: string; createdAt: Date };

/**
 * Saldo (en unidad base) después de cada movimiento de `page`, todos del
 * insumo `ingredientId`. Recorre solo lo posterior al más antiguo de la
 * página (índice ingredientId, createdAt): nunca el historial completo.
 */
export async function balancesAfter(
  db: { $queryRaw: <T>(query: Prisma.Sql) => Prisma.PrismaPromise<T> },
  restaurantId: string,
  ingredientId: string,
  page: readonly Moment[],
): Promise<Map<string, number>> {
  if (!page.length) return new Map();
  const oldest = page.reduce((a, b) => (b.createdAt < a.createdAt || (+b.createdAt === +a.createdAt && b.id < a.id) ? b : a));
  const ids = page.map((m) => m.id);
  const rows = await db.$queryRaw<{ id: string; balance: bigint }[]>(Prisma.sql`
    WITH lvl AS (
      SELECT COALESCE((
        SELECT "qtyBase" FROM "StockLevel" WHERE "ingredientId" = ${ingredientId} AND "restaurantId" = ${restaurantId}
      ), 0)::bigint AS q
    ), w AS (
      SELECT m.id,
        SUM(m."qtyBase") OVER (ORDER BY m."createdAt" DESC, m.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS after
      FROM "StockMovement" m
      WHERE m."ingredientId" = ${ingredientId} AND m."restaurantId" = ${restaurantId}
        -- La hora del más antiguo sale de la propia fila: sin conversiones de zona horaria.
        AND (m."createdAt", m.id) >= (SELECT o."createdAt", o.id FROM "StockMovement" o WHERE o.id = ${oldest.id})
    )
    SELECT w.id, (lvl.q - COALESCE(w.after, 0))::bigint AS balance
    FROM w, lvl WHERE w.id = ANY(${ids}::text[])
  `);
  return new Map(rows.map((row) => [row.id, Number(row.balance)]));
}

export type MovementDocument = {
  type: "purchase_order" | "credit_note" | "order" | "count" | "production";
  /** Número legible (OC 12, nota NC-3, cuenta AB12) o null. */
  ref: string | null;
  /** Fecha del documento cuando no tiene número (conteo, lote). */
  date: string | null;
  /** Dónde se abre hoy; null si el comercio no tiene esa pantalla. */
  href: string | null;
};

export type MovementSources = {
  purchaseOrder: { id: string; number: number } | null;
  supplierCreditNote: { id: string; number: string } | null;
  order: { id: string; shortCode: string } | null;
  stockCount: { id: string; createdAt: Date } | null;
  productionBatch: { id: string; createdAt: Date } | null;
};

/** Documento de origen del movimiento y su enlace, según los módulos del comercio. */
export function movementDocument(sources: MovementSources, enabledModules: unknown): MovementDocument | null {
  const has = (slug: Parameters<typeof isModuleEnabled>[1]) => isModuleEnabled(enabledModules, slug);
  const { purchaseOrder, supplierCreditNote, order, stockCount, productionBatch } = sources;
  if (purchaseOrder) {
    return { type: "purchase_order", ref: String(purchaseOrder.number), date: null,
      href: has("purchasing") ? `/operator/compras?oc=${encodeURIComponent(purchaseOrder.id)}` : null };
  }
  if (supplierCreditNote) {
    return { type: "credit_note", ref: supplierCreditNote.number, date: null,
      href: has("purchasing") ? `/operator/compras/notas-credito?nota=${encodeURIComponent(supplierCreditNote.id)}` : null };
  }
  if (order) {
    return { type: "order", ref: order.shortCode, date: null, href: `/operator/orders/${encodeURIComponent(order.id)}` };
  }
  if (stockCount) {
    // La lista de conteos es donde se abre cada sesión (no hay enlace a una sola).
    return { type: "count", ref: null, date: stockCount.createdAt.toISOString(), href: "/operator/inventario?tab=conteos" };
  }
  if (productionBatch) {
    // Producción no tiene una pantalla por lote: la referencia va sin enlace.
    return { type: "production", ref: null, date: productionBatch.createdAt.toISOString(), href: null };
  }
  return null;
}

/** Lo que el kardex necesita de cada documento enlazado (select de Prisma). */
export const MOVEMENT_SOURCES_SELECT = {
  purchaseOrder: { select: { id: true, number: true } },
  supplierCreditNote: { select: { id: true, number: true } },
  order: { select: { id: true, shortCode: true } },
  stockCount: { select: { id: true, createdAt: true } },
  productionBatch: { select: { id: true, createdAt: true } },
} as const;
