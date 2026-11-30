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
import { lockOrder } from "@/lib/orderLock";
import { POS_MOVE_NOT_ALLOWED, posMoveBlocked } from "@/lib/pos/posPrepaid";
import { recomputeOrderLinesInTx, requireMutableOrderInTx } from "@/lib/orders";
import { publishOrderEvent } from "@/lib/events";
import { recordAuditEvent } from "@/lib/auditLog";
import {
  checkMoveAllowed,
  destinationRoundState,
  syncedTargetOrderStatus,
} from "@/lib/moveOrderItem";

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

  const result = await db.$transaction(async (tx) => {
    // Serializar los movimientos del comercio también cubre dos solicitudes
    // hacia una mesa sin cuenta. Los bloqueos de Order son los mismos que
    // utilizan cocina, cancelaciones y pagos; siempre se toman ordenados.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order-item-move:${restaurantId}`}, 0))`;
    const candidate = await tx.order.findFirst({
      where: { restaurantId, tableId: target.id, status: { notIn: ["paid", "cancelled"] } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    const orderIds = [...new Set([sourceOrderId, ...(candidate ? [candidate.id] : [])])].sort();
    for (const orderId of orderIds) await lockOrder(tx, orderId);

    // El snapshot de fuera de la transacción sólo sirve para localizar los
    // bloqueos: otro request pudo preparar, cancelar o mover este plato.
    const current = await tx.orderItem.findUnique({
      where: { id },
      include: { order: { include: { table: true } }, round: true },
    });
    if (!current || current.orderId !== sourceOrderId || current.order.restaurantId !== restaurantId) {
      return { error: "operation_conflict", status: 409 } as const;
    }
    // A whole-account transfer or permission change may have committed
    // while these locks were pending. Authorize the live source and target,
    // using this transaction rather than the initial request snapshots.
    const currentTargetTable = await tx.table.findUnique({
      where: { id: target.id },
      select: { id: true, number: true, restaurantId: true, kind: true },
    });
    if (!currentTargetTable || currentTargetTable.restaurantId !== restaurantId) {
      return { error: "not_found", status: 404 } as const;
    }
    if (current.order.table.kind === "manual" || currentTargetTable.kind === "manual") {
      return { error: "manual_invoice", status: 409 } as const;
    }
    if (posMoveBlocked(current.order.table.kind, currentTargetTable.kind)) {
      return { error: POS_MOVE_NOT_ALLOWED, status: 409 } as const;
    }
    if (await isTableMoveBlocked(role, restaurantId, tx)) {
      return { error: TABLE_MOVE_ADMIN_ONLY_ERROR, status: 403 } as const;
    }
    const currentScopeError = await tableMoveScopeError({
      role,
      userId: session.user.id,
      restaurantId,
      sourceNumber: current.order.table.number,
      targetNumber: currentTargetTable.number,
    }, tx);
    if (currentScopeError) return { error: currentScopeError, status: 403 } as const;

    const currentTarget = await tx.order.findFirst({
      where: { restaurantId, tableId: target.id, status: { notIn: ["paid", "cancelled"] } },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true },
    });
    if (currentTarget?.id !== candidate?.id) {
      // No adquirir una tercera cuenta fuera de orden: reintentar con el
      // destino actual evita tanto un deadlock como mover hacia otra cuenta.
      return { error: "operation_conflict", status: 409 } as const;
    }
    const currentGate = checkMoveAllowed({
      itemCancelled: !!current.cancelledAt || current.round?.status === "cancelled",
      sourceStatus: current.order.status,
      sourceTableId: current.order.tableId,
      targetTableId: target.id,
      targetStatus: currentTarget?.status ?? null,
    });
    if (!currentGate.ok) {
      return { error: currentGate.reason, status: currentGate.reason === "same_table" ? 400 : 409 } as const;
    }
    await requireMutableOrderInTx(tx, sourceOrderId);
    if (currentTarget) await requireMutableOrderInTx(tx, currentTarget.id);

    const sourceRoundId = current.roundId;
    const roundState = destinationRoundState(current, current.round);
    const dest = currentTarget ?? await tx.order.create({
      data: {
        restaurantId,
        tableId: target.id,
        status: roundState.status,
        shortCode: shortCode(),
        servingMode: current.order.servingMode,
        locale: current.order.locale ?? fallbackLocale,
      },
      select: { id: true, status: true },
    });

    // seq = max + 1, no count + 1: las rondas se pueden borrar (ver el
    // DELETE de tenant order-items y la limpieza de abajo), y con count
    // dos rondas distintas pueden pelearse el mismo seq contra el
    // @@unique([orderId, seq]).
    const last = await tx.round.findFirst({
      where: { orderId: dest.id },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    const round = await tx.round.create({
      data: {
        orderId: dest.id,
        seq: (last?.seq ?? 0) + 1,
        status: roundState.status,
        placedAt: current.round?.placedAt ?? current.order.placedAt ?? current.order.createdAt,
        kitchenStartedAt: roundState.kitchenStartedAt,
        readyAt: roundState.readyAt,
        ...(current.round ? {
          placedByUserId: current.round.placedByUserId,
          placedByName: current.round.placedByName,
          placedByRole: current.round.placedByRole,
        } : roundPlacedByData(placedBy)),
      },
      select: { id: true },
    });

    await tx.orderItem.update({
      where: { id: item.id },
      data: { orderId: dest.id, roundId: round.id },
    });

    // La ronda de ORIGEN puede haber quedado sin un solo item. La borramos
    // en vez de marcarla "cancelled" como hace el cancel de platos: acá no se
    // canceló nada, y una ronda cancelada aparecería en Salón como un
    // pendiente falso de "avisarle al cliente". Sin items no hay nada que
    // auditar, y dejarla viva trabaría el roll-up a "served" de la cuenta
    // origen (ese chequeo exige que TODAS las rondas estén served/cancelled).
    if (sourceRoundId) {
      const left = await tx.orderItem.count({
        where: { roundId: sourceRoundId },
      });
      if (left === 0) {
        await tx.round.delete({ where: { id: sourceRoundId } });
      }
    }

    // Alinear el status de la cuenta destino con la ronda entrante cuando
    // corresponda (ej: mesa ya "served" que recibe un plato por preparar).
    const synced = syncedTargetOrderStatus(dest.status, roundState.status);
    if (synced) {
      await tx.order.update({
        where: { id: dest.id },
        data: {
          status: synced,
          // Si la mesa deja de estar servida, el sello de servida miente.
          ...(synced !== "served" ? { servedAt: null } : {}),
        },
      });
    }
    // Los importes y el cierre de origen forman parte del movimiento. Un
    // pago no puede observar el plato ya movido con el total anterior.
    await recomputeOrderLinesInTx(tx, sourceOrderId);
    await recomputeOrderLinesInTx(tx, dest.id);
    const liveLeft = await tx.orderItem.count({
      where: {
        orderId: sourceOrderId,
        cancelledAt: null,
        OR: [{ roundId: null }, { round: { status: { not: "cancelled" } } }],
      },
    });
    if (liveLeft === 0) {
      await tx.order.update({ where: { id: sourceOrderId }, data: { status: "cancelled" } });
    }
    return { destOrderId: dest.id, sourceTableNumber: current.order.table.number, targetTableNumber: currentTargetTable.number } as const;
  });
  if ("error" in result) {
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
