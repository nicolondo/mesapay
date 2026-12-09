import { db } from "@/lib/db";
import { HISTORY_KEY_SELECT } from "./history";
import type { Prisma } from "@prisma/client";

/** El estado cancelled también libera mesas. Solo una anulación de consumo
 * cuenta como venta cancelada. Conservamos el alcance del reporte (día,
 * comercio, búsqueda, etc.) antes de consultar su bitácora. */
export async function commercialCancellations(restaurantId: string, scope: Prisma.OrderWhereInput) {
  const candidates = await db.order.findMany({
    where: { AND: [{ restaurantId, status: "cancelled", compedAt: null }, scope] },
    select: HISTORY_KEY_SELECT,
  });
  if (!candidates.length) return [];

  // Un traslado puede dejar en origen líneas de una ronda anulada ANTES.
  // Los traslados históricos solo registraban el origen y el destino. En esos
  // casos, una cancelación posterior al último traslado sí cuenta.
  const rows = await db.$queryRaw<{ id: string }[]>`
    WITH candidates AS (SELECT unnest(${candidates.map(order => order.id)}::text[]) AS id), moves AS (
      SELECT diff #>> '{before,orderId}' AS source,
        BOOL_OR(diff #>> '{after,sourceEmptied}' = 'true') AS emptied,
        MAX("occurredAt") FILTER (WHERE diff #>> '{after,sourceEmptied}' IS NULL) AS legacy_move
      FROM "AuditEvent"
      WHERE "restaurantId" = ${restaurantId} AND kind = 'order_item.move'
        AND diff #>> '{before,orderId}' IN (SELECT id FROM candidates)
      GROUP BY 1
    ), cancellations AS (
      SELECT "targetId", BOOL_OR(diff #>> '{after,reason}' = 'release_empty') AS released,
        BOOL_OR(diff #>> '{after,reason}' = 'diner_cancel_last_item') AS diner_cancel,
        BOOL_OR(diff @? '$.before.itemsCount ? (@ > 0)') AS whole
      FROM "AuditEvent"
      WHERE "restaurantId" = ${restaurantId} AND kind = 'order.cancel' AND "targetType" = 'order'
        AND "targetId" IN (SELECT id FROM candidates)
      GROUP BY "targetId"
    )
    SELECT i."orderId" AS id
    FROM "OrderItem" i
    LEFT JOIN "Round" r ON r.id = i."roundId"
    LEFT JOIN moves ON moves.source = i."orderId"
    LEFT JOIN cancellations ON cancellations."targetId" = i."orderId"
    WHERE i."orderId" IN (SELECT id FROM candidates)
      AND (i."menuItemId" IS NOT NULL OR i."roundId" IS NOT NULL)
      AND ((i."cancelledAt" IS NOT NULL AND i."cancellationKind" IS DISTINCT FROM 'comp')
        OR (i."cancelledAt" IS NULL AND r.status = 'cancelled'))
      AND moves.emptied IS NOT TRUE AND cancellations.released IS NOT TRUE
      AND (cancellations.whole OR moves.legacy_move IS NULL
        OR COALESCE(i."cancelledAt", r."cancelledAt") > moves.legacy_move)
    UNION
    SELECT "targetId" FROM cancellations WHERE diner_cancel`;
  const commercial = new Set(rows.map(row => row.id));
  return candidates.filter(order => commercial.has(order.id));
}
