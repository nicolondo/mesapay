// Con qué impuesto se compró cada insumo la ÚLTIMA vez — lectura de BD.
//
// Alimenta dos cosas con la MISMA definición de «última compra»:
//  · la columna «Impuesto» de Insumos, cuando el insumo no tiene el suyo
//    (nivel 3 de la regla: cualquier proveedor);
//  · los niveles 2 y 3 de `resolveLineTaxDefault` al crear una línea.
//
// Qué cuenta como «última compra» y por qué:
//  · solo líneas efectivamente RECIBIDAS (`receivedQtyBase > 0`), nunca un
//    borrador ni una orden cancelada: lo que no llegó no es evidencia de
//    cómo se grava el insumo, y un borrador no puede tapar una compra real;
//  · se ordena por la fecha en que se RECIBIÓ (la de la línea si la tiene,
//    si no la de la orden), con el id como desempate estable;
//  · la elección se hace POR INSUMO dentro de la base (`DISTINCT ON`), no
//    recortando primero N líneas: con muchas compras, un tope global dejaba
//    insumos sin historial y le atribuía a otros el impuesto equivocado.
//
// Nota sobre el nivel 2 (por proveedor): la columna de la lista no depende
// de a quién se le compre, así que muestra el nivel 3. Una línea nueva SÍ
// prefiere lo que se le compró a ESE proveedor, de modo que la columna y la
// línea pueden diferir legítimamente cuando un insumo se compra a varios.

import type { PrismaClient } from "@prisma/client";
import type { LineTaxChoice } from "./purchaseLineTax";

type Row = { ingredientId: string; taxPct: number; expectedIncCents: number };

type Db = Pick<PrismaClient, "$queryRaw">;

/** `DISTINCT ON` por insumo: una sola fila, la más reciente recibida. */
async function lastReceivedLines(
  db: Db,
  restaurantId: string,
  ingredientIds: readonly string[] | null,
  supplierId: string | null,
): Promise<Row[]> {
  // Prisma.sql no está disponible acá sin arrastrar el cliente entero: la
  // consulta se arma con parámetros posicionales, nunca interpolando datos.
  const { Prisma } = await import("@prisma/client");
  const filters = [
    Prisma.sql`po."restaurantId" = ${restaurantId}`,
    Prisma.sql`po.status <> 'canceled'`,
    Prisma.sql`poi."receivedQtyBase" > 0`,
  ];
  if (supplierId) filters.push(Prisma.sql`po."supplierId" = ${supplierId}`);
  if (ingredientIds) filters.push(Prisma.sql`poi."ingredientId" IN (${Prisma.join([...ingredientIds])})`);
  return db.$queryRaw<Row[]>(Prisma.sql`
    SELECT DISTINCT ON (poi."ingredientId")
           poi."ingredientId"      AS "ingredientId",
           poi."taxPct"            AS "taxPct",
           poi."expectedIncCents"  AS "expectedIncCents"
      FROM "PurchaseOrderItem" poi
      JOIN "PurchaseOrder" po ON po.id = poi."purchaseOrderId"
     WHERE ${Prisma.join(filters, " AND ")}
     ORDER BY poi."ingredientId",
              COALESCE(poi."lastReceivedAt", po."receivedAt", po."createdAt") DESC,
              poi.id DESC
  `);
}

function toMap(rows: Row[]): Map<string, LineTaxChoice> {
  return new Map(rows.map((r) => [r.ingredientId, { ivaPct: r.taxPct, inc: r.expectedIncCents > 0 }]));
}

/**
 * Impuesto de la última compra RECIBIDA de cada insumo, con cualquier
 * proveedor. `ingredientIds` acota la consulta a lo que se está mirando;
 * sin él, a todo el comercio (la lista de Insumos).
 */
export async function lastPurchaseTaxByIngredient(
  db: Db,
  restaurantId: string,
  ingredientIds?: readonly string[],
): Promise<Map<string, LineTaxChoice>> {
  if (ingredientIds && ingredientIds.length === 0) return new Map();
  return toMap(await lastReceivedLines(db, restaurantId, ingredientIds ?? null, null));
}

/** Lo mismo, pero solo de las compras a ESE proveedor (nivel 2 de la regla). */
export async function lastPurchaseTaxBySupplier(
  db: Db,
  restaurantId: string,
  supplierId: string,
  ingredientIds?: readonly string[],
): Promise<Map<string, LineTaxChoice>> {
  if (ingredientIds && ingredientIds.length === 0) return new Map();
  return toMap(await lastReceivedLines(db, restaurantId, ingredientIds ?? null, supplierId));
}
