import { TABLE_MOVE_ADMIN_ONLY_ERROR } from "@/lib/tableMoveControl";
import { isTableMoveBlocked, tableMoveScopeError } from "@/lib/tableMoveGuard";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getActiveContext } from "@/lib/activeRestaurant";
import { resolvePlacedBy } from "@/lib/orders/placedBy";
import { getLocale } from "next-intl/server";
import { POS_MOVE_NOT_ALLOWED, posMoveBlocked } from "@/lib/pos/posPrepaid";
import { publishOrderEvent } from "@/lib/events";
import { recordAuditEvent } from "@/lib/auditLog";
import { checkMoveAllowed } from "@/lib/moveOrderItem";
import {
  MOVE_ITEMS_EMPTY,
  MOVE_ITEMS_MAX,
  MOVE_ITEMS_MIXED_ORDERS,
  MOVE_ITEMS_TOO_MANY,
  moveItemsFailed,
  moveItemsToTableInTx,
} from "@/lib/orders/moveItems";

const bodySchema = z.object({
  itemIds: z.array(z.string().min(1)).min(1).max(MOVE_ITEMS_MAX),
  targetTableId: z.string().min(1),
});

/**
 * Mover VARIOS platos a otra mesa en UNA sola operación. Lo pidió el dueño:
 * hasta ahora un traslado parcial había que hacerlo plato por plato, y mover
 * media mesa eran seis idas y vueltas al selector de mesas (y seis rondas en
 * la cuenta destino).
 *
 * Es atómico de verdad: o se mueven todos o ninguno. Si entre que el mesero
 * marcó las casillas y le dio a «Mover» otro usuario canceló, movió o cobró
 * uno de esos platos, el lote entero se rechaza y el aviso dice cuál — mover
 * «los que quedaban» le dejaría la cuenta a medias sin que se entere.
 *
 * Toda la mecánica (bloqueos, re-validación bajo el bloqueo, rondas nuevas
 * por estado de cocina, recálculo canónico de las dos cuentas, cierre de la
 * cuenta origen que quedó vacía) es el motor compartido con el traslado de
 * un plato: `src/lib/orders/moveItems.ts`.
 *
 * Los errores viajan como código (`error`), nunca como texto: el cliente los
 * traduce. Este endpoint no puede hardcodear español — MESAPAY es trilingüe.
 */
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
  const raw = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    // El tope y «sin platos» llevan código propio: la pantalla los explica
    // distinto de un cuerpo mal formado.
    const ids = (raw as { itemIds?: unknown } | null)?.itemIds;
    if (Array.isArray(ids) && ids.length === 0) {
      return NextResponse.json({ error: MOVE_ITEMS_EMPTY }, { status: 400 });
    }
    if (Array.isArray(ids) && ids.length > MOVE_ITEMS_MAX) {
      return NextResponse.json({ error: MOVE_ITEMS_TOO_MANY, max: MOVE_ITEMS_MAX }, { status: 400 });
    }
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  // La misma casilla marcada dos veces no mueve el plato dos veces.
  const itemIds = [...new Set(parsed.data.itemIds)];

  const items = await db.orderItem.findMany({
    where: { id: { in: itemIds }, AND: [{ order: { restaurantId } }] },
    select: {
      id: true,
      orderId: true,
      qty: true,
      nameSnapshot: true,
      cancelledAt: true,
      order: {
        select: {
          restaurantId: true,
          tableId: true,
          status: true,
          table: { select: { number: true, kind: true } },
        },
      },
    },
  });
  if (items.length !== itemIds.length) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  // TODOS de la MISMA cuenta: dos cuentas de origen querrían dos juegos de
  // bloqueos y dos recálculos, y la pantalla nunca lo ofrece (las casillas
  // viven en la ficha de UNA mesa).
  const sourceOrderIds = [...new Set(items.map((item) => item.orderId))];
  if (sourceOrderIds.length > 1) {
    return NextResponse.json({ error: MOVE_ITEMS_MIXED_ORDERS }, { status: 400 });
  }
  const sourceOrderId = sourceOrderIds[0];
  const first = items[0];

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
  if (first.order.table.kind === "manual" || target.kind === "manual") {
    return NextResponse.json({ error: "manual_invoice" }, { status: 409 });
  }
  // Un tiquete de caja tampoco: ver src/lib/pos/posPrepaid.ts. La
  // comprobación que MANDA es la de adentro de la transacción; ésta sólo
  // ahorra el viaje.
  if (posMoveBlocked(first.order.table.kind, target.kind)) {
    return NextResponse.json({ error: POS_MOVE_NOT_ALLOWED }, { status: 409 });
  }
  const scopeError = await tableMoveScopeError({
    role,
    userId: session.user.id,
    restaurantId,
    sourceNumber: first.order.table.number,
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

  for (const item of items) {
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
      return NextResponse.json({
        error: gate.reason,
        ...(gate.reason === "item_cancelled"
          ? { items: [{ id: item.id, name: item.nameSnapshot }] }
          : {}),
      }, { status });
    }
  }

  const fallbackLocale = await getLocale();
  const result = await db.$transaction((tx) =>
    moveItemsToTableInTx(tx, {
      restaurantId,
      role,
      userId: session.user.id,
      itemIds,
      sourceOrderId,
      targetTableId: target.id,
      placedBy,
      fallbackLocale,
      // Un abono ya recibido o un datáfono en curso bloquean el lote con un
      // código propio, para que el aviso diga que la cuenta tiene plata.
      payments: "explicit",
    }),
  );
  if (moveItemsFailed(result)) {
    return NextResponse.json({
      error: result.error,
      ...(result.items ? { items: result.items } : {}),
    }, { status: result.status });
  }
  const { destOrderId, sourceTableNumber, targetTableNumber, moved } = result;

  // Mover plata entre cuentas es sensible: queda en la bitácora igual que el
  // cancel / comp de platos. UN evento por lote, con el detalle de lo que se
  // movió — N eventos sueltos esconderían que fue una sola operación.
  await recordAuditEvent({
    kind: "order_item.move",
    restaurantId,
    target: { type: "order", id: sourceOrderId },
    summary: `Movió ${moved.length} platos de Mesa ${sourceTableNumber} a Mesa ${targetTableNumber}`,
    diff: {
      before: { orderId: sourceOrderId, tableNumber: sourceTableNumber },
      after: {
        orderId: destOrderId,
        tableNumber: targetTableNumber,
        items: moved.map((item) => `${item.qty}× ${item.name}`),
      },
    },
  });

  // Las dos cuentas cambiaron. Hay pantallas suscritas por orderId (la vista
  // en vivo del comensal filtra `data.orderId !== orderId`), así que un solo
  // evento dejaría a la mesa destino sin enterarse de que le cayeron platos.
  publishOrderEvent(restaurantId, { type: "order.updated", orderId: sourceOrderId });
  publishOrderEvent(restaurantId, { type: "order.updated", orderId: destOrderId });

  return NextResponse.json({ ok: true, targetTableNumber, moved: moved.length });
}

export const POST = secureApi(POSTHandler);
