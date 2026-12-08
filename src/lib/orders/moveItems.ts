import type { Prisma } from "@prisma/client";
import { TABLE_MOVE_ADMIN_ONLY_ERROR } from "@/lib/tableMoveControl";
import { isTableMoveBlocked, tableMoveScopeError } from "@/lib/tableMoveGuard";
import { shortCode } from "@/lib/shortCode";
import { lockOrder } from "@/lib/orderLock";
import { POS_MOVE_NOT_ALLOWED, posMoveBlocked } from "@/lib/pos/posPrepaid";
import { recomputeOrderLinesInTx, requireMutableOrderInTx } from "@/lib/orders";
import { roundPlacedByData, type PlacedBy } from "@/lib/orders/placedBy";
import {
  checkMoveAllowed,
  destinationRounds,
  MOVE_ITEMS_MAX,
  syncedTargetOrderStatus,
} from "@/lib/moveOrderItem";

/**
 * EL MOTOR DEL TRASLADO DE PLATOS, COMPARTIDO POR LOS DOS ENDPOINTS.
 *
 * Mover UN plato (`order-items/[id]/move`) y mover VARIOS de una sola vez
 * (`order-items/move`) son la misma operación con distinto tamaño de lote, y
 * la parte peligrosa es idéntica: bloquear las dos cuentas en orden estable,
 * RE-validar todo bajo el bloqueo (la autorización, el estado de las dos
 * puntas y el plato mismo pudieron cambiar mientras esperábamos) y recalcular
 * los importes de las dos cuentas con la función canónica antes de confirmar.
 *
 * Por eso vive acá y no duplicada: lo que #397 arregló —cuentas en cobro,
 * rondas de origen huérfanas, el estado de cocina que no se re-dispara— se
 * arregló una sola vez y vale para los dos.
 *
 * PARIDAD: con `itemIds` de un solo elemento esta función hace EXACTAMENTE
 * las mismas consultas, en el mismo orden, que hacía el endpoint de un plato
 * antes de la extracción. Es lo que comprueban su test de unidad (sin tocar)
 * y el test de paridad de integración.
 */

export { MOVE_ITEMS_MAX };

/** Códigos propios del traslado por lotes. Nunca texto: la pantalla traduce. */
export const MOVE_ITEMS_EMPTY = "items_required";
export const MOVE_ITEMS_TOO_MANY = "items_too_many";
export const MOVE_ITEMS_MIXED_ORDERS = "items_mixed_orders";
export const ORDER_HAS_PAYMENTS = "order_has_payments";
export const TARGET_ORDER_HAS_PAYMENTS = "target_order_has_payments";

/** El plato concreto que bloqueó el lote, para que el aviso diga cuál. */
export type BlockedItem = { id: string; name: string };

export type MoveItemsFailure = {
  error: string;
  status: number;
  items?: BlockedItem[];
};

export type MoveItemsSuccess = {
  destOrderId: string;
  sourceTableNumber: number;
  targetTableNumber: number;
  /** Lo que realmente se movió, para la bitácora. */
  moved: { id: string; qty: number; name: string }[];
  /** Rondas nuevas creadas en la cuenta destino. */
  rounds: number;
  /** La cuenta origen se quedó sin platos vivos y quedó cancelada. */
  sourceCancelled: boolean;
};

export type MoveItemsResult = MoveItemsFailure | MoveItemsSuccess;

export function moveItemsFailed(result: MoveItemsResult): result is MoveItemsFailure {
  return "error" in result;
}

type LiveItem = Awaited<ReturnType<typeof readLiveItem>>;

function readLiveItem(tx: Prisma.TransactionClient, id: string) {
  // La MISMA consulta que hacía el endpoint de un plato: un `findUnique` por
  // id, no un `findMany`. Con las dos cuentas ya bloqueadas (`FOR UPDATE`) y
  // el lock de traslados del comercio tomado, nadie puede mover ni cancelar
  // estos platos entre una lectura y la siguiente, así que leerlos de a uno
  // es igual de consistente y conserva la paridad del caso de un solo plato.
  return tx.orderItem.findUnique({
    where: { id },
    include: { order: { include: { table: true } }, round: true },
  });
}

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
    /**
     * Pagos de la cuenta: `conflict` deja que `requireMutableOrderInTx`
     * aborte con `operation_conflict` (lo que hace HOY el traslado de un
     * plato — no se toca para no romper la paridad); `explicit` los
     * comprueba antes y devuelve un código propio, para que el traslado de
     * varios platos pueda explicar que la cuenta ya tiene plata.
     */
    payments?: "conflict" | "explicit";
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
  const candidate = await tx.order.findFirst({
    where: { restaurantId, tableId: targetTableId, status: { notIn: ["paid", "cancelled"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const orderIds = [...new Set([sourceOrderId, ...(candidate ? [candidate.id] : [])])].sort();
  for (const orderId of orderIds) await lockOrder(tx, orderId);

  // El snapshot de fuera de la transacción sólo sirve para localizar los
  // bloqueos: otro request pudo preparar, cancelar o mover estos platos.
  const live: NonNullable<LiveItem>[] = [];
  for (const id of itemIds) {
    const current = await readLiveItem(tx, id);
    if (!current || current.orderId !== sourceOrderId || current.order.restaurantId !== restaurantId) {
      // Un plato que ya no está en esta cuenta: alguien lo movió entre la
      // selección y el envío. El lote entero se cae — mover "los que
      // quedaban" dejaría al mesero sin saber qué pasó con el resto.
      return { error: "operation_conflict", status: 409 };
    }
    live.push(current);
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
    where: { restaurantId, tableId: targetTableId, status: { notIn: ["paid", "cancelled"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true },
  });
  if (currentTarget?.id !== candidate?.id) {
    // No adquirir una tercera cuenta fuera de orden: reintentar con el
    // destino actual evita tanto un deadlock como mover hacia otra cuenta.
    return { error: "operation_conflict", status: 409 };
  }
  for (const item of live) {
    const gate = checkMoveAllowed({
      itemCancelled: !!item.cancelledAt || item.round?.status === "cancelled",
      sourceStatus: item.order.status,
      sourceTableId: item.order.tableId,
      targetTableId,
      targetStatus: currentTarget?.status ?? null,
    });
    if (!gate.ok) {
      return {
        error: gate.reason,
        status: gate.reason === "same_table" ? 400 : 409,
        // Sólo `item_cancelled` señala a un plato concreto; el resto son
        // estados de la cuenta y nombrar un plato confundiría.
        ...(gate.reason === "item_cancelled"
          ? { items: [{ id: item.id, name: item.nameSnapshot }] }
          : {}),
      };
    }
  }

  // PLATA EN LA CUENTA. `requireMutableOrderInTx` ya rebota cualquier cuenta
  // con un pago `pending` o `approved` (un abono parcial, un datáfono en
  // curso): sacarle platos dejaría la cuenta cobrando menos de lo que ya
  // recibió, y vaciarla la cancelaría con plata adentro. El traslado de un
  // plato aborta con `operation_conflict` genérico; el de varios lo
  // comprueba antes para poder decir POR QUÉ.
  if (args.payments === "explicit") {
    if (await tx.payment.count({ where: { orderId: sourceOrderId, status: { in: ["pending", "approved"] } } })) {
      return { error: ORDER_HAS_PAYMENTS, status: 409 };
    }
    if (currentTarget && await tx.payment.count({ where: { orderId: currentTarget.id, status: { in: ["pending", "approved"] } } })) {
      return { error: TARGET_ORDER_HAS_PAYMENTS, status: 409 };
    }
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
    for (const item of group.items) {
      await tx.orderItem.update({
        where: { id: item.id },
        data: { orderId: dest.id, roundId: round.id },
      });
    }
  }

  // Las rondas de ORIGEN pueden haber quedado sin un solo item. Las borramos
  // en vez de marcarlas "cancelled" como hace el cancel de platos: acá no se
  // canceló nada, y una ronda cancelada aparecería en Salón como un
  // pendiente falso de "avisarle al cliente". Sin items no hay nada que
  // auditar, y dejarla viva trabaría el roll-up a "served" de la cuenta
  // origen (ese chequeo exige que TODAS las rondas estén served/cancelled).
  for (const roundId of sourceRoundIds) {
    const left = await tx.orderItem.count({ where: { roundId } });
    if (left === 0) {
      await tx.round.delete({ where: { id: roundId } });
    }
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
    where: {
      orderId: sourceOrderId,
      cancelledAt: null,
      OR: [{ roundId: null }, { round: { status: { not: "cancelled" } } }],
    },
  });
  if (liveLeft === 0) {
    await tx.order.update({ where: { id: sourceOrderId }, data: { status: "cancelled" } });
  }
  return {
    destOrderId: dest.id,
    sourceTableNumber: first.order.table.number,
    targetTableNumber: currentTargetTable.number,
    moved: live.map((item) => ({ id: item.id, qty: item.qty, name: item.nameSnapshot })),
    rounds: groups.length,
    sourceCancelled: liveLeft === 0,
  };
}
