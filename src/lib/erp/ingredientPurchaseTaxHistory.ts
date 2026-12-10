// Con qué impuesto se compró cada insumo la ÚLTIMA vez — lectura de BD.
//
// Es lo que la lista de Insumos muestra atenuado cuando el insumo todavía no
// tiene impuesto propio («así vino en la última compra»), y lo que la línea
// de una orden nueva sigue usando cuando el insumo no dice nada. Mira todas
// las órdenes del comercio, no las de UN proveedor: la ficha del insumo no
// depende de a quién se le compre (eso lo resuelve `supplierHistory`).
//
// Las órdenes ANULADAS no cuentan: su impuesto no es evidencia de nada.

import type { PrismaClient } from "@prisma/client";
import type { LineTaxChoice } from "./purchaseLineTax";

/** Cuántas líneas de compra se leen como mucho (las más recientes). */
const MAX_LINES = 4000;

/**
 * Impuesto de la última compra de cada insumo del comercio.
 * El mapa solo trae los insumos que de verdad se han comprado.
 */
export async function lastPurchaseTaxByIngredient(
  db: Pick<PrismaClient, "purchaseOrderItem">,
  restaurantId: string,
): Promise<Map<string, LineTaxChoice>> {
  const lines = await db.purchaseOrderItem.findMany({
    where: {
      purchaseOrder: { restaurantId, status: { not: "canceled" } },
      ingredient: { restaurantId },
    },
    // La más reciente de cada insumo gana: se recorre de nueva a vieja y la
    // primera que aparece es la que queda.
    orderBy: [{ purchaseOrder: { createdAt: "desc" } }, { id: "desc" }],
    take: MAX_LINES,
    select: { ingredientId: true, taxPct: true, expectedIncCents: true },
  });
  const byIngredient = new Map<string, LineTaxChoice>();
  for (const line of lines) {
    if (byIngredient.has(line.ingredientId)) continue;
    byIngredient.set(line.ingredientId, {
      ivaPct: line.taxPct,
      inc: line.expectedIncCents > 0,
    });
  }
  return byIngredient;
}
