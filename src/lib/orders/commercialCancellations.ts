import { db } from "@/lib/db";
import { HISTORY_KEY_SELECT } from "./history";
import type { Prisma } from "@prisma/client";

/** El estado cancelled también libera mesas. Solo una anulación de consumo
 * cuenta como venta cancelada. Conservamos el alcance del reporte (día,
 * comercio, búsqueda, etc.) antes de consultar su bitácora. */
export async function commercialCancellations(restaurantId: string, scope: Prisma.OrderWhereInput) {
  const candidates = await db.order.findMany({
    where: { AND: [{ restaurantId, status: "cancelled" }, scope] },
    select: HISTORY_KEY_SELECT,
  });
  if (!candidates.length) return [];

  // También en los traslados antiguos el plato cambiaba de cuenta: el traslado
  // no anulaba líneas ni rondas. Una anulación que quedó en origen cuenta
  // independientemente de su fecha (las rondas antiguas pueden no tenerla).
  // release_empty sólo sella rondas cuando ya no hay líneas vivas: una ronda
  // que él sella no puede aportar un plato salvo que éste ya estuviera anulado.
  // Los «no cobrar» quedan fuera incluso si se sella su ronda.
  // Si se perdió la referencia al menú, una ronda de cocina/bar o con categoría
  // de plato sigue siendo evidencia. Un cargo libre es counter/other incluso
  // si el traslado individual le creó una ronda (también en el DELETE por QR).
  const earliest = candidates.reduce(
    (min, order) => order.createdAt < min ? order.createdAt : min,
    candidates[0].createdAt,
  );
  const rows = await db.$queryRaw<{ id: string }[]>`
    WITH candidates AS (SELECT unnest(${candidates.map(order => order.id)}::text[]) AS id)
    SELECT i."orderId" AS id
    FROM "OrderItem" i
    LEFT JOIN "Round" r ON r.id = i."roundId"
    WHERE i."orderId" IN (SELECT id FROM candidates)
      AND (i."menuItemId" IS NOT NULL OR
        (i."roundId" IS NOT NULL AND (i.station <> 'counter' OR i."categoryKind" <> 'other')))
      AND i."cancellationKind" IS DISTINCT FROM 'comp'
      AND (i."cancelledAt" IS NOT NULL OR r.status = 'cancelled')
    UNION
    SELECT "targetId" FROM "AuditEvent"
    WHERE "restaurantId" = ${restaurantId} AND "occurredAt" >= ${earliest}
      AND kind = 'order.cancel' AND "targetType" = 'order'
      AND diff #>> '{after,reason}' = 'diner_cancel_last_item'
      AND "targetId" IN (SELECT id FROM candidates)`;
  const commercial = new Set(rows.map(row => row.id));
  return candidates.filter(order => commercial.has(order.id));
}
