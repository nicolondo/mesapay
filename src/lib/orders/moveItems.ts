import type { Prisma } from "@prisma/client";
import { TABLE_MOVE_ADMIN_ONLY_ERROR } from "@/lib/tableMoveControl";
import { isTableMoveBlocked, tableMoveScopeError } from "@/lib/tableMoveGuard";
import { shortCode } from "@/lib/shortCode";
import { lockOrder } from "@/lib/orderLock";
import { POS_MOVE_NOT_ALLOWED, posMoveBlocked } from "@/lib/pos/posPrepaid";
import { LIVE_ITEMS_FILTER } from "@/lib/orderTotals";
import { recomputeOrderLinesInTx, requireMutableOrderInTx } from "@/lib/orders";
import { roundPlacedByData, type PlacedBy } from "@/lib/orders/placedBy";
import {
  checkMoveAllowed,
  destinationRounds,
  syncedTargetOrderStatus,
} from "@/lib/moveOrderItem";

export type BlockedItem = { id: string; name: string };

export type MoveItemsFailure = {
  error: string;
  status: number;
  items?: BlockedItem[];
};

export type MoveItemsSuccess = {
  sourceEmptied: boolean;
  destOrderId: string;
  sourceTableNumber: number;
  targetTableNumber: number;
  moved: { id: string; qty: number; name: string }[];
};

export type MoveItemsResult = MoveItemsFailure | MoveItemsSuccess;

export function moveItemsFailed(result: MoveItemsResult): result is MoveItemsFailure {
  return "error" in result;
}

const includeItem = { order: { include: { table: true } }, round: true } as const;

export async function moveItemsToTableInTx(
  tx: Prisma.TransactionClient,
  args: {
    restaurantId: string;
    role: string | null | undefined;
    userId: string;
    /** Platos a mover, en el orden en que los eligió el mesero. */
    itemIds: string[];
    /** La cuenta de la que salen, resuelta antes de la transacción. */
    sourceOrderId: string;
    targetTableId: string;
    placedBy: PlacedBy | null;
    fallbackLocale: string;
    batch?: boolean;
  },
): Promise<MoveItemsResult> {
  const {
    restaurantId,
    role,
    userId,
    itemIds,
    sourceOrderId,
    targetTableId,
    placedBy,
    fallbackLocale,
  } = args;

  // Serializar los movimientos del comercio también cubre dos solicitudes
  // hacia una mesa sin cuenta. Los bloqueos de Order son los mismos que
  // utilizan cocina, cancelaciones y pagos; siempre se toman ordenados.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order-item-move:${restaurantId}`}, 0))`;
  const targetWhere: Prisma.OrderWhereInput = {
    AND: [{ restaurantId }, { tableId: targetTableId }, { status: { notIn: ["paid", "cancelled"] } }],
  };
  const candidate = await tx.order.findFirst({
    where: targetWhere,
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const orderIds = [...new Set([sourceOrderId, ...(candidate ? [candidate.id] : [])])].sort();
  for (const orderId of orderIds) await lockOrder(tx, orderId);

  // El snapshot de fuera de la transacción sólo sirve para localizar los
  // bloqueos: otro request pudo preparar, cancelar o mover estos platos.
  const rows = args.batch
    ? await tx.orderItem.findMany({
        where: { AND: [{ id: { in: itemIds } }, { order: { restaurantId } }] },
        include: includeItem,
      })
    : [await tx.orderItem.findUnique({ where: { id: itemIds[0] }, include: includeItem })];
  const byId = new Map(rows.filter(item => item !== null).map(item => [item.id, item]));
  const live = itemIds.flatMap(id => byId.get(id) ?? []);
  if (live.length !== itemIds.length || live.some(item => item.order.restaurantId !== restaurantId)) {
    return args.batch ? { error: "not_found", status: 404 } : { error: "operation_conflict", status: 409 };
  }
  const movedElsewhere = live.filter(item => item.orderId !== sourceOrderId);
  if (movedElsewhere.length) {
    if (!args.batch) return { error: "operation_conflict", status: 409 };
    // Only identify dishes on tables this waiter can currently see.
    for (const number of new Set(movedElsewhere.map(item => item.order.table.number))) {
      const scope = await tableMoveScopeError({ role, userId, restaurantId, sourceNumber: number, targetNumber: number }, tx);
      if (scope) return { error: scope, status: 403 };
    }
    return { error: "items_moved", status: 409, items: movedElsewhere.map(item => ({ id: item.id, name: item.nameSnapshot })) };
  }
  const first = live[0];

  // A whole-account transfer or permission change may have committed
  // while these locks were pending. Authorize the live source and target,
  // using this transaction rather than the initial request snapshots.
  const currentTargetTable = await tx.table.findUnique({
    where: { id: targetTableId },
    select: { id: true, number: true, restaurantId: true, kind: true },
  });
  if (!currentTargetTable || currentTargetTable.restaurantId !== restaurantId) {
    return { error: "not_found", status: 404 };
  }
  if (first.order.table.kind === "manual" || currentTargetTable.kind === "manual") {
    return { error: "manual_invoice", status: 409 };
  }
  if (posMoveBlocked(first.order.table.kind, currentTargetTable.kind)) {
    return { error: POS_MOVE_NOT_ALLOWED, status: 409 };
  }
  if (await isTableMoveBlocked(role, restaurantId, tx)) {
    return { error: TABLE_MOVE_ADMIN_ONLY_ERROR, status: 403 };
  }
  const currentScopeError = await tableMoveScopeError({
    role,
    userId,
    restaurantId,
    sourceNumber: first.order.table.number,
    targetNumber: currentTargetTable.number,
  }, tx);
  if (currentScopeError) return { error: currentScopeError, status: 403 };

  const currentTarget = await tx.order.findFirst({
    where: targetWhere,
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true },
  });
  if (currentTarget?.id !== candidate?.id) {
    // No adquirir una tercera cuenta fuera de orden: reintentar con el
    // destino actual evita tanto un deadlock como mover hacia otra cuenta.
    return { error: "operation_conflict", status: 409 };
  }
  const unavailable = live.filter(item => item.cancelledAt || item.round?.status === "cancelled");
  const gate = checkMoveAllowed({
    itemCancelled: unavailable.length > 0,
    sourceStatus: first.order.status,
    sourceTableId: first.order.tableId,
    targetTableId,
    targetStatus: currentTarget?.status ?? null,
  });
  if (!gate.ok) return {
    error: gate.reason,
    status: gate.reason === "same_table" ? 400 : 409,
    items: unavailable.map(item => ({ id: item.id, name: item.nameSnapshot })),
  };

  if (args.batch) {
    const charges = live.filter(item => !item.menuItemId || !item.roundId);
    if (charges.length) return {
      error: "items_not_movable", status: 409,
      items: charges.map(item => ({ id: item.id, name: item.nameSnapshot })),
    };
  }

  await requireMutableOrderInTx(tx, sourceOrderId);
  if (currentTarget) await requireMutableOrderInTx(tx, currentTarget.id);

  // Una ronda nueva por (ronda de origen, estado de cocina) — ver
  // `destinationRounds`. Lo normal es UNA sola.
  const groups = destinationRounds(live);
  const sourceRoundIds = [...new Set(live.map((item) => item.roundId).filter((id): id is string => !!id))];

  const dest = currentTarget ?? await tx.order.create({
    data: {
      restaurantId,
      tableId: targetTableId,
      status: groups[0].state.status,
      shortCode: shortCode(),
      servingMode: first.order.servingMode,
      locale: first.order.locale ?? fallbackLocale,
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
  let seq = last?.seq ?? 0;
  for (const group of groups) {
    const source = group.items[0].round;
    const round = await tx.round.create({
      data: {
        orderId: dest.id,
        seq: ++seq,
        status: group.state.status,
        placedAt: source?.placedAt ?? first.order.placedAt ?? first.order.createdAt,
        kitchenStartedAt: group.state.kitchenStartedAt,
        readyAt: group.state.readyAt,
        ...(source ? {
          placedByUserId: source.placedByUserId,
          placedByName: source.placedByName,
          placedByRole: source.placedByRole,
        } : roundPlacedByData(placedBy)),
      },
      select: { id: true },
    });
    const data = { orderId: dest.id, roundId: round.id };
    if (args.batch) {
      const ids = group.items.map(item => item.id);
      const { count } = await tx.orderItem.updateMany({
        where: { AND: [{ orderId: sourceOrderId }, { id: { in: ids } }] }, data,
      });
      if (count !== ids.length) throw new Error("operation_conflict");
    } else {
      await tx.orderItem.update({ where: { id: group.items[0].id }, data });
    }
  }

  // A cancelled line can still belong to a round. Delete only truly empty rounds.
  if (args.batch) {
    await tx.round.deleteMany({ where: { AND: [{ id: { in: sourceRoundIds } }, { items: { none: {} } }] } });
  } else if (sourceRoundIds.length && !await tx.orderItem.count({ where: { roundId: sourceRoundIds[0] } })) {
    await tx.round.delete({ where: { id: sourceRoundIds[0] } });
  }

  // Alinear el status de la cuenta destino con la ronda entrante más atrasada
  // (ej: mesa ya "served" que recibe un plato por preparar).
  let destStatus = dest.status;
  for (const group of groups) {
    const synced = syncedTargetOrderStatus(destStatus, group.state.status);
    if (synced) destStatus = synced;
  }
  if (destStatus !== dest.status) {
    await tx.order.update({
      where: { id: dest.id },
      data: {
        status: destStatus,
        // Si la mesa deja de estar servida, el sello de servida miente.
        ...(destStatus !== "served" ? { servedAt: null } : {}),
      },
    });
  }
  // Los importes y el cierre de origen forman parte del movimiento. Un
  // pago no puede observar los platos ya movidos con el total anterior.
  await recomputeOrderLinesInTx(tx, sourceOrderId);
  await recomputeOrderLinesInTx(tx, dest.id);
  const liveLeft = await tx.orderItem.count({
    where: { AND: [{ orderId: sourceOrderId }, LIVE_ITEMS_FILTER] },
  });
  if (liveLeft === 0) {
    await tx.order.update({ where: { id: sourceOrderId }, data: { status: "cancelled" } });
  }
  return {
    sourceEmptied: liveLeft === 0,
    destOrderId: dest.id,
    sourceTableNumber: first.order.table.number,
    targetTableNumber: currentTargetTable.number,
    moved: live.map((item) => ({ id: item.id, qty: item.qty, name: item.nameSnapshot })),
  };
}
