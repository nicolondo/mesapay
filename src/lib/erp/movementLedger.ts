import { Prisma, type StockMovementKind } from "@prisma/client";
import { mergeEvents } from "./ingredientMergeHistory";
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
// Guion y guion bajo por si algún registro viejo trae un UUID en vez de cuid.
export const ID_PATTERN = /^[A-Za-z0-9_-]{10,40}$/;
const idParam = z.string().regex(ID_PATTERN);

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
 * página (índice ingredientId, createdAt): en la primera página, 30 filas;
 * en una página lejana o con un tipo poco frecuente, todo lo posterior a esa
 * página (con 50 000 movimientos, ~15–20 ms medidos).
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
        -- La hora del más antiguo sale de la propia fila: sin conversiones de zona
        -- horaria. El corte explícito por "createdAt" deja el recorrido en el
        -- índice (ingredientId, createdAt) aunque el planificador no derive el
        -- de la tupla (Postgres 16 ya lo hace: medido igual, ver informe).
        AND m."createdAt" >= (SELECT o."createdAt" FROM "StockMovement" o WHERE o.id = ${oldest.id})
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

export const LEDGER_PAGE_SIZE = 30;

type LedgerClient = Pick<Prisma.TransactionClient, "ingredient" | "stockMovement" | "restaurant" | "$queryRaw">;
type LedgerArgs = { restaurantId: string; ingredientId: string; cursor?: string; kind?: StockMovementKind };

/**
 * Una página del kardex: cabecera del insumo, movimientos, saldo después de
 * cada uno y documento de origen. Leer SIEMPRE con `readLedgerInSnapshot`:
 * cabecera, página y saldos tienen que salir de la misma foto (una venta que
 * entra a mitad de la lectura no puede descuadrar la existencia con el saldo
 * de la primera fila). `null` = el insumo no es de este comercio;
 * "invalid_cursor" = el cursor no es una fila de esta misma lista.
 */
export async function loadLedgerPage(client: LedgerClient, args: LedgerArgs) {
  const { restaurantId, ingredientId, cursor, kind } = args;
  const ingredient = await client.ingredient.findFirst({
    where: { id: ingredientId, restaurantId },
    select: {
      id: true, name: true, measureKind: true, trackInventory: true, mergeHistory: true,
      stockLevel: { select: { qtyBase: true, totalValueCents: true } },
    },
  });
  if (!ingredient) return null;
  if (cursor && !(await client.stockMovement.findFirst({
    where: { id: cursor, restaurantId, ingredientId, ...(kind ? { kind } : {}) }, select: { id: true },
  }))) return "invalid_cursor" as const;
  // Una fila de más dice si queda otra página; `id` desempata movimientos del
  // mismo instante para que el cursor no repita ni salte filas.
  const page = await client.stockMovement.findMany({
    where: { restaurantId, ingredientId, ...(kind ? { kind } : {}) },
    take: LEDGER_PAGE_SIZE + 1,
    ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: {
      ingredient: { select: { id: true, name: true, measureKind: true } },
      createdBy: { select: { id: true, name: true } },
      ...MOVEMENT_SOURCES_SELECT,
    },
  });
  const movements = page.slice(0, LEDGER_PAGE_SIZE);
  const merges = mergeEvents(ingredient.mergeHistory);
  const pageIds = new Set(movements.map((m) => m.id));
  const origins = new Map<string, string>();
  for (const { sourceName, movementIds } of merges) {
    for (const id of movementIds ?? []) if (pageIds.has(id)) origins.set(id, sourceName);
  }
  const nextCursor = page.length > LEDGER_PAGE_SIZE ? movements[movements.length - 1].id : undefined;
  const balances = await balancesAfter(client, restaurantId, ingredientId, movements);
  const tenant = await client.restaurant.findUnique({ where: { id: restaurantId }, select: { enabledModules: true } });
  return {
    ingredient: {
      id: ingredient.id,
      name: ingredient.name,
      measureKind: ingredient.measureKind,
      trackInventory: ingredient.trackInventory,
      merges: merges.map(({ sourceName, targetName, at, actor }) => ({ sourceName, targetName, at, actor })),
      qtyBase: ingredient.stockLevel?.qtyBase ?? 0,
      totalValueCents: ingredient.stockLevel?.totalValueCents ?? 0,
    },
    movements: movements.map(({ purchaseOrder, supplierCreditNote, order, stockCount, productionBatch, ...movement }) => ({
      ...movement,
      originName: origins.get(movement.id),
      balanceAfterBase: balances.get(movement.id) ?? null,
      document: movementDocument({ purchaseOrder, supplierCreditNote, order, stockCount, productionBatch }, tenant?.enabledModules),
    })),
    nextCursor,
  };
}

/** Transacción de solo lectura y `RepeatableRead`: todas las lecturas ven la misma foto. */
export const LEDGER_SNAPSHOT = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead } as const;

/**
 * `loadLedgerPage` dentro de una foto única. `wrap` solo existe para que la
 * prueba de integración intercale una escritura entre las lecturas.
 */
export function readLedgerInSnapshot(
  db: { $transaction: <R>(fn: (tx: Prisma.TransactionClient) => Promise<R>, options?: typeof LEDGER_SNAPSHOT) => Promise<R> },
  args: LedgerArgs,
  wrap: (tx: Prisma.TransactionClient) => LedgerClient = (tx) => tx,
) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return loadLedgerPage(wrap(tx), args);
  }, LEDGER_SNAPSHOT);
}
