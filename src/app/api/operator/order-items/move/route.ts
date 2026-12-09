import { canMoveBetweenTables, TABLE_MOVE_ADMIN_ONLY_ERROR } from "@/lib/tableMoveControl";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getActiveContext } from "@/lib/activeRestaurant";
import { resolvePlacedBy } from "@/lib/orders/placedBy";
import { getLocale } from "next-intl/server";
import { getEmailTranslator } from "@/lib/emailIntl";
import { staffLocaleForCountry } from "@/lib/kds/autoFireTickets";
import { publishOrderEvent } from "@/lib/events";
import { recordAuditEvent } from "@/lib/auditLog";
import { OrderInvoicedError } from "@/lib/orders/orderInvoicedError";
import { MOVE_ITEMS_MAX } from "@/lib/moveOrderItem";
import { moveItemsFailed, moveItemsToTableInTx } from "@/lib/orders/moveItems";

const bodySchema = z.object({
  itemIds: z.array(z.string().min(1)).min(1).max(MOVE_ITEMS_MAX),
  targetTableId: z.string().min(1),
  // The picker knows which bill was displayed, even if every selected dish has since moved.
  sourceOrderId: z.string().min(1).optional(),
});

function failure(error: string, status: number) {
  return NextResponse.json({ error, items: [] }, { status });
}

async function POSTHandler(req: Request) {
  const session = await auth();
  const role = session?.user?.role;
  if (
    !session?.user ||
    (role !== "operator" &&
      role !== "platform_admin" &&
      role !== "group_admin" &&
      role !== "mesero")
  ) {
    return failure("forbidden", 403);
  }
  const ctx = await getActiveContext();
  const restaurantId = ctx?.restaurantId ?? null;
  if (!restaurantId) {
    return failure("no_restaurant", 400);
  }
  const restaurant = await db.restaurant.findUnique({
    where: { id: restaurantId }, select: { adminOnlyTableMove: true, country: true },
  });
  if (!restaurant || !canMoveBetweenTables(role, restaurant.adminOnlyTableMove)) {
    return failure(TABLE_MOVE_ADMIN_ONLY_ERROR, 403);
  }
  // Sólo líneas antiguas sin ronda usan este fallback de autoría.
  // En un traslado normal se conserva quién marchó originalmente el plato.
  const placedBy = resolvePlacedBy(ctx, restaurantId);
  const raw = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    // El tope y «sin platos» llevan código propio: la pantalla los explica
    // distinto de un cuerpo mal formado.
    const ids = (raw as { itemIds?: unknown } | null)?.itemIds;
    if (Array.isArray(ids) && ids.length === 0) {
      return failure("items_required", 400);
    }
    if (Array.isArray(ids) && ids.length > MOVE_ITEMS_MAX) {
      return NextResponse.json({ error: "items_too_many", items: [], max: MOVE_ITEMS_MAX }, { status: 400 });
    }
    return failure("invalid", 400);
  }
  const { itemIds, targetTableId } = parsed.data;
  if (new Set(itemIds).size !== itemIds.length) return failure("items_duplicate", 400);
  let sourceOrderId: string;
  if (parsed.data.sourceOrderId) {
    sourceOrderId = parsed.data.sourceOrderId;
    const source = await db.order.findFirst({ where: { AND: [{ id: sourceOrderId }, { restaurantId }] }, select: { id: true } });
    if (!source) return failure("not_found", 404);
  } else {
    const items = await db.orderItem.findMany({
      where: { AND: [{ id: { in: itemIds } }, { order: { restaurantId } }] },
      select: { orderId: true },
    });
    if (items.length !== itemIds.length) return failure("not_found", 404);
    if (items.some(item => item.orderId !== items[0].orderId)) return failure("items_mixed_orders", 400);
    sourceOrderId = items[0].orderId;
  }
  const [fallbackLocale, { t }] = await Promise.all([
    getLocale(), getEmailTranslator(staffLocaleForCountry(restaurant.country), "opTables"),
  ]);
  const result = await db.$transaction(async (tx) => {
    const result = await moveItemsToTableInTx(tx, {
      restaurantId,
      role,
      userId: session.user.id,
      itemIds,
      sourceOrderId,
      targetTableId,
      placedBy,
      fallbackLocale,
      batch: true,
    });
    if (moveItemsFailed(result)) return result;
    const { destOrderId, sourceTableNumber, targetTableNumber, moved } = result;

    // Mover plata entre cuentas es sensible: queda en la bitácora igual que el
    // cancel / comp de platos. UN evento por lote, con el detalle de lo que se
    // movió — N eventos sueltos esconderían que fue una sola operación.
    await recordAuditEvent({
      kind: "order_item.move",
      actor: { userId: session.user.id, email: session.user.email ?? "", role },
      restaurantId,
      target: { type: "order", id: sourceOrderId },
      summary: t("moveItemsAudit", { count: moved.length, source: sourceTableNumber, target: targetTableNumber }),
      diff: {
        before: { orderId: sourceOrderId, tableNumber: sourceTableNumber },
        after: {
          orderId: destOrderId,
          tableNumber: targetTableNumber,
          items: moved,
          sourceEmptied: result.sourceEmptied,
        },
      },
    }, tx);
    return result;
  }, { timeout: 30_000 }).catch((error: unknown) => {
    if (error instanceof OrderInvoicedError) {
      return NextResponse.json({ error: error.message, invoice: error.invoice, items: [] }, { status: 409 });
    }
    if (error instanceof Error && error.message === "operation_conflict") return failure(error.message, 409);
    throw error;
  });
  if (result instanceof Response) return result;
  if (moveItemsFailed(result)) {
    return NextResponse.json({
      error: result.error,
      items: result.items ?? [],
    }, { status: result.status });
  }
  const { destOrderId, targetTableNumber, moved } = result;

  // Las dos cuentas cambiaron. Hay pantallas suscritas por orderId (la vista
  // en vivo del comensal filtra `data.orderId !== orderId`), así que un solo
  // evento dejaría a la mesa destino sin enterarse de que le cayeron platos.
  publishOrderEvent(restaurantId, { type: "order.updated", orderId: sourceOrderId });
  publishOrderEvent(restaurantId, { type: "order.updated", orderId: destOrderId });

  return NextResponse.json({ ok: true, targetTableNumber, moved: moved.length });
}

export const POST = secureApi(POSTHandler);
