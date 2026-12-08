import { TABLE_MOVE_ADMIN_ONLY_ERROR } from "@/lib/tableMoveControl";
import { isTableMoveBlocked, tableMoveScopeError } from "@/lib/tableMoveGuard";
import { secureApi } from "@/lib/secureApi";
import { shortCode } from "@/lib/shortCode";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getActiveContext } from "@/lib/activeRestaurant";
import { resolvePlacedBy, roundPlacedByData } from "@/lib/orders/placedBy";
import { getLocale } from "next-intl/server";
import { POS_MOVE_NOT_ALLOWED, posMoveBlocked } from "@/lib/pos/posPrepaid";
import { publishOrderEvent } from "@/lib/events";
import { recordAuditEvent } from "@/lib/auditLog";
import { checkMoveAllowed } from "@/lib/moveOrderItem";
import { moveItemsFailed, moveItemsToTableInTx } from "@/lib/orders/moveItems";

const bodySchema = z.object({ targetTableId: z.string().min(1) });

/** Consecutivo corto de la orden (mismo formato que el checkout). */


/**
 * Mover UN plato (order-item) a otra mesa. Casos reales: el comensal se
 * cambió de mesa a mitad de la comida, o el mesero cargó el plato en la mesa
 * equivocada. Sin esto hay que cancelar y volver a pedir, lo que ensucia el
 * historial y re-dispara la comanda de cocina.
 *
 * El plato se reasigna al pedido ABIERTO de la mesa destino (se crea uno si
 * no hay) dentro de una ronda nueva que refleja su estado de cocina. Los
 * subtotales de LAS DOS cuentas se recalculan con la función canónica, y las
 * dos reciben evento en vivo para que Salón se actualice en ambas puntas.
 *
 * Los errores viajan como código (`error`), nunca como texto: el cliente los
 * traduce. Este endpoint no puede hardcodear español — MESAPAY es trilingüe.
 */
async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  const role = session?.user?.role;
  if (
    !session?.user ||
    (role !== "operator" &&
      role !== "platform_admin" &&
      role !== "group_admin" &&
      role !== "mesero")
  ) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const ctx = await getActiveContext();
  const restaurantId = ctx?.restaurantId ?? null;
  if (!restaurantId) {
    return NextResponse.json({ error: "no_restaurant" }, { status: 400 });
  }
  if (await isTableMoveBlocked(role, restaurantId)) {
    return NextResponse.json({ error: TABLE_MOVE_ADMIN_ONLY_ERROR }, { status: 403 });
  }
  // Sólo líneas antiguas sin ronda usan este fallback de autoría.
  // En un traslado normal se conserva quién marchó originalmente el plato.
  const placedBy = resolvePlacedBy(ctx, restaurantId);
  const { id } = await params;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const item = await db.orderItem.findUnique({
    where: { id },
    select: {
      id: true,
      orderId: true,
      roundId: true,
      qty: true,
      nameSnapshot: true,
      priceCentsSnapshot: true,
      cancelledAt: true,
      servedAt: true,
      kitchenStatus: true,
      preparationStartedAt: true,
      order: {
        select: {
          restaurantId: true,
          tableId: true,
          status: true,
          locale: true,
          servingMode: true,
          table: { select: { number: true, kind: true } },
        },
      },
    },
  });
  if (!item || item.order.restaurantId !== restaurantId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const target = await db.table.findUnique({
    where: { id: parsed.data.targetTableId },
    select: { id: true, number: true, restaurantId: true, kind: true },
  });
  if (!target || target.restaurantId !== restaurantId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  // Una FACTURA MANUAL no intercambia platos con el salón: los suyos
  // nunca pasaron por cocina y los de una mesa sí. La UI no ofrece esos
  // destinos — esto es la defensa de fondo.
  if (item.order.table.kind === "manual" || target.kind === "manual") {
    return NextResponse.json({ error: "manual_invoice" }, { status: 409 });
  }
  // Un tiquete de caja tampoco: ver src/lib/pos/posPrepaid.ts. La
  // comprobación que MANDA es la de adentro de la transacción; ésta sólo
  // ahorra el viaje.
  if (posMoveBlocked(item.order.table.kind, target.kind)) {
    return NextResponse.json({ error: POS_MOVE_NOT_ALLOWED }, { status: 409 });
  }
  const scopeError = await tableMoveScopeError({
    role,
    userId: session.user.id,
    restaurantId,
    sourceNumber: item.order.table.number,
    targetNumber: target.number,
  });
  if (scopeError) {
    return NextResponse.json({ error: scopeError }, { status: 403 });
  }

  // Cuenta viva de la mesa destino. El filtro deja pasar a propósito las que
  // están en cobro (`paying`): las necesitamos para poder RECHAZAR el
  // movimiento. Si las excluyéramos acá, una mesa cobrando terminaría con una
  // SEGUNDA cuenta abierta en paralelo — peor que rebotar.
  const liveTargetOrder = await db.order.findFirst({
    where: { tableId: target.id, status: { notIn: ["paid", "cancelled"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true },
  });

  const gate = checkMoveAllowed({
    itemCancelled: !!item.cancelledAt,
    sourceStatus: item.order.status,
    sourceTableId: item.order.tableId,
    targetTableId: target.id,
    targetStatus: liveTargetOrder?.status ?? null,
  });
  if (!gate.ok) {
    // same_table es un error de input del cliente; el resto son conflictos
    // de estado que el mesero tiene que resolver antes de reintentar.
    const status = gate.reason === "same_table" ? 400 : 409;
    return NextResponse.json({ error: gate.reason }, { status });
  }

  const sourceOrderId = item.orderId;
  const fallbackLocale = await getLocale();

  // El traslado en sí lo hace el motor compartido con el traslado de
  // varios platos (`src/lib/orders/moveItems.ts`): un lote de UN plato. Las
  // consultas y su orden son las mismas que tenía este handler.
  const result = await db.$transaction((tx) =>
    moveItemsToTableInTx(tx, {
      restaurantId,
      role,
      userId: session.user.id,
      itemIds: [item.id],
      sourceOrderId,
      targetTableId: target.id,
      placedBy,
      fallbackLocale,
    }),
  );
  if (moveItemsFailed(result)) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  const { destOrderId, sourceTableNumber, targetTableNumber } = result;

  // Mover plata entre cuentas es sensible: queda en la bitácora igual que el
  // cancel / comp de platos.
  await recordAuditEvent({
    kind: "order_item.move",
    restaurantId,
    target: { type: "order_item", id: item.id },
    summary: `Movió ${item.qty}× ${item.nameSnapshot} de Mesa ${sourceTableNumber} a Mesa ${targetTableNumber}`,
    diff: {
      before: { orderId: sourceOrderId, tableNumber: sourceTableNumber },
      after: { orderId: destOrderId, tableNumber: targetTableNumber },
    },
  });

  // Las dos cuentas cambiaron. Hay pantallas suscritas por orderId (la vista
  // en vivo del comensal filtra `data.orderId !== orderId`), así que un solo
  // evento dejaría a la mesa destino sin enterarse de que le cayó un plato.
  publishOrderEvent(restaurantId, {
    type: "order.updated",
    orderId: sourceOrderId,
  });
  publishOrderEvent(restaurantId, {
    type: "order.updated",
    orderId: destOrderId,
  });

  return NextResponse.json({ ok: true, targetTableNumber });
}

export const POST = secureApi(POSTHandler);
