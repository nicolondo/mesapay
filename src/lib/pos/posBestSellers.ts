import type { PrismaClient } from "@prisma/client";

/** Lo que `topSellingMenuItemIds` necesita de la base. */
export type BestSellersDb = Pick<PrismaClient, "orderItem">;

/** Cuántos días mira hacia atrás y cuántos platos devuelve. */
export const BEST_SELLERS_DAYS = 30;
export const BEST_SELLERS_LIMIT = 24;

/**
 * Los platos más vendidos del último mes, para la primera pestaña del
 * POS: con fila de gente, el cajero no quiere navegar categorías para
 * marcar el café de siempre.
 *
 * Se cuenta por UNIDADES vendidas, no por número de líneas: dos
 * capuchinos en una línea valen dos. Se excluyen los cancelados.
 */
export async function topSellingMenuItemIds(
  db: BestSellersDb,
  restaurantId: string,
  now = new Date(),
): Promise<string[]> {
  const since = new Date(now.getTime() - BEST_SELLERS_DAYS * 24 * 60 * 60 * 1000);
  const rows = await db.orderItem.groupBy({
    by: ["menuItemId"],
    where: {
      order: { restaurantId, createdAt: { gte: since } },
      cancelledAt: null,
    },
    _sum: { qty: true },
    orderBy: { _sum: { qty: "desc" } },
    take: BEST_SELLERS_LIMIT,
  });
  return rows
    .map((r) => r.menuItemId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}
