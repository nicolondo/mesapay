// Con qué impuesto se compró cada insumo la ÚLTIMA vez — lectura de BD.
//
// Alimenta dos cosas con la MISMA definición de «última compra»:
//  · la columna «Impuesto» de Insumos, cuando el insumo no tiene el suyo
//    (nivel 3 de la regla: cualquier proveedor);
//  · los tres niveles de `resolveLineTaxDefault` al crear una línea de la
//    orden sugerida por proveedor (`lineTaxSourcesFor`).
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
import { ingredientTax } from "./ingredientTax";
import type { LineTaxSources } from "./purchaseLineTaxDefault";
import type { LineTaxChoice } from "./purchaseLineTax";

type Row = { ingredientId: string; taxPct: number; expectedIncCents: number };

type Db = Pick<PrismaClient, "$queryRaw">;

/** `DISTINCT ON` por insumo: una sola fila, la más reciente recibida. */
async function lastReceivedLines(
  db: Db,
  restaurantId: string,
  ingredientIds: readonly string[] | null,
): Promise<Row[]> {
  // Prisma.sql no está disponible acá sin arrastrar el cliente entero: la
  // consulta se arma con parámetros posicionales, nunca interpolando datos.
  const { Prisma } = await import("@prisma/client");
  const filters = [
    Prisma.sql`po."restaurantId" = ${restaurantId}`,
    Prisma.sql`po.status <> 'canceled'`,
    Prisma.sql`poi."receivedQtyBase" > 0`,
  ];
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
  return toMap(await lastReceivedLines(db, restaurantId, ingredientIds ?? null));
}

/**
 * Los TRES niveles de la regla para unos insumos concretos, en UNA SOLA
 * sentencia: la ficha del insumo, su última compra recibida a ESE proveedor
 * y su última compra recibida con cualquiera.
 *
 * Una sola sentencia porque son una sola instantánea. Con tres consultas
 * sueltas, en READ COMMITTED cada una ve un estado distinto: una recepción
 * que entra en medio podía aparecer en el nivel 3 y no en el 2, y la línea
 * nacía con una precedencia que nunca existió junta.
 */
export async function lineTaxSourcesFor(
  db: Db,
  restaurantId: string,
  supplierId: string,
  ingredientIds: readonly string[],
): Promise<Map<string, LineTaxSources>> {
  if (ingredientIds.length === 0) return new Map();
  const { Prisma } = await import("@prisma/client");
  const ids = Prisma.join([...ingredientIds]);
  const rows = await db.$queryRaw<SourcesRow[]>(Prisma.sql`
    WITH recibidas AS (
      SELECT poi."ingredientId"                                                   AS ing,
             poi."taxPct"                                                         AS "taxPct",
             poi."expectedIncCents"                                               AS "incCents",
             po."supplierId"                                                      AS "supplierId",
             COALESCE(poi."lastReceivedAt", po."receivedAt", po."createdAt")       AS at,
             poi.id                                                               AS lid
        FROM "PurchaseOrderItem" poi
        JOIN "PurchaseOrder" po ON po.id = poi."purchaseOrderId"
       WHERE po."restaurantId" = ${restaurantId}
         AND po.status <> 'canceled'
         AND poi."receivedQtyBase" > 0
         AND poi."ingredientId" IN (${ids})
    ),
    "delProveedor" AS (
      SELECT DISTINCT ON (ing) ing, "taxPct", "incCents"
        FROM recibidas
       WHERE "supplierId" = ${supplierId}
       ORDER BY ing, at DESC, lid DESC
    ),
    "deCualquiera" AS (
      SELECT DISTINCT ON (ing) ing, "taxPct", "incCents"
        FROM recibidas
       ORDER BY ing, at DESC, lid DESC
    )
    SELECT i.id                  AS "ingredientId",
           i."purchaseTaxIvaPct" AS "ownIvaPct",
           i."purchaseTaxInc"    AS "ownInc",
           p."taxPct"            AS "supplierTaxPct",
           p."incCents"          AS "supplierIncCents",
           c."taxPct"            AS "anyTaxPct",
           c."incCents"          AS "anyIncCents"
      FROM "Ingredient" i
      LEFT JOIN "delProveedor"  p ON p.ing = i.id
      LEFT JOIN "deCualquiera"  c ON c.ing = i.id
     WHERE i."restaurantId" = ${restaurantId}
       AND i.id IN (${ids})
  `);
  return new Map(rows.map((r) => [r.ingredientId, {
    ingredient: ingredientTax({ purchaseTaxIvaPct: r.ownIvaPct, purchaseTaxInc: r.ownInc }),
    supplier: choice(r.supplierTaxPct, r.supplierIncCents),
    any: choice(r.anyTaxPct, r.anyIncCents),
  }]));
}

/** Una fila de `lineTaxSourcesFor`: los tres niveles de un insumo. */
type SourcesRow = {
  ingredientId: string;
  ownIvaPct: number | null;
  ownInc: boolean;
  supplierTaxPct: number | null;
  supplierIncCents: number | null;
  anyTaxPct: number | null;
  anyIncCents: number | null;
};

/** Una compra recibida como elección de impuesto (null si no hay compra). */
function choice(taxPct: number | null, incCents: number | null): LineTaxChoice | null {
  return taxPct == null ? null : { ivaPct: taxPct, inc: (incCents ?? 0) > 0 };
}
