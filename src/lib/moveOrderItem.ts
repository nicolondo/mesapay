import type { KitchenState, OrderStatus } from "@prisma/client";

/**
 * Reglas puras de "mover UN plato a otra mesa".
 *
 * Viven acá y no dentro del route handler porque son justo la parte que se
 * rompe en silencio: si el gate de cuentas en cobro se relaja,
 * `syncOrderSubtotalFromLiveItems` se niega a tocar la orden (ignora
 * paid/paying) y los subtotales de LAS DOS cuentas quedan mal — nadie se
 * entera hasta el cierre de caja. Como funciones puras se testean sin DB.
 */

/**
 * Tope de platos por traslado. Una ronda real no pasa de unas decenas, y la
 * pantalla tampoco deja marcar más: vive acá (con las reglas puras, sin
 * dependencias de servidor) para que la UI y el endpoint usen el MISMO
 * número en vez de dos copias que se desincronizan.
 */
export const MOVE_ITEMS_MAX = 50;

export type MoveBlockReason =
  | "item_cancelled"
  | "same_table"
  | "order_closed"
  | "order_paying"
  | "target_order_closed"
  | "target_order_paying";

export type MoveGate = { ok: true } | { ok: false; reason: MoveBlockReason };

/**
 * ¿Se puede mover este plato a la mesa destino?
 *
 * El chequeo de cobro es el importante y va en las DOS puntas:
 *
 * - Origen en `paying`/`paid`: sacarle un plato a una cuenta que ya se está
 *   cobrando descuadra lo que el comensal está pagando en ese momento.
 * - Destino en `paying`/`paid`: sumarle un plato a una cuenta en cobro es
 *   peor todavía — el plato entra pero el subtotal NO se recalcula (la
 *   función canónica ignora esas órdenes), así que el comercio regala la
 *   comida.
 *
 * `targetStatus === null` significa que la mesa destino no tiene cuenta
 * abierta: se le va a crear una, y eso siempre es válido.
 */
export function checkMoveAllowed(input: {
  itemCancelled: boolean;
  sourceStatus: OrderStatus;
  sourceTableId: string;
  targetTableId: string;
  targetStatus: OrderStatus | null;
}): MoveGate {
  if (input.itemCancelled) {
    return { ok: false, reason: "item_cancelled" };
  }
  if (input.sourceTableId === input.targetTableId) {
    return { ok: false, reason: "same_table" };
  }
  if (input.sourceStatus === "paying") {
    return { ok: false, reason: "order_paying" };
  }
  if (input.sourceStatus === "paid" || input.sourceStatus === "cancelled") {
    return { ok: false, reason: "order_closed" };
  }
  if (input.targetStatus === "paying") {
    return { ok: false, reason: "target_order_paying" };
  }
  if (input.targetStatus === "paid" || input.targetStatus === "cancelled") {
    return { ok: false, reason: "target_order_closed" };
  }
  return { ok: true };
}

export type DestinationRoundState = {
  status: OrderStatus;
  kitchenStartedAt: Date | null;
  readyAt: Date | null;
};

/**
 * Estado de la ronda NUEVA que recibe el plato en la mesa destino.
 *
 * El plato conserva intactos su `kitchenStatus`, `preparationStartedAt` y
 * `servedAt` — mover no es re-pedir. La ronda destino se crea reflejando ese
 * estado para que la comanda no se re-dispare: un plato ya listo aterriza en
 * una ronda `ready` (no `placed`), y uno ya entregado en una ronda `served`,
 * que ni siquiera aparece en el tablero de cocina.
 *
 * Conserva los tiempos conocidos de la ronda original. El traslado no
 * vuelve a preparar el plato ni reinicia su tiempo de espera en el pase.
 * Si un registro antiguo no tiene un sello, se mantiene desconocido.
 */
export function destinationRoundState(
  item: {
    kitchenStatus: KitchenState;
    servedAt: Date | null;
    preparationStartedAt: Date | null;
  },
  sourceRound: { kitchenStartedAt: Date | null; readyAt: Date | null } | null = null,
): DestinationRoundState {
  const kitchenStartedAt = item.preparationStartedAt ?? sourceRound?.kitchenStartedAt ?? null;
  if (item.servedAt) {
    return {
      status: "served",
      kitchenStartedAt,
      readyAt: sourceRound?.readyAt ?? null,
    };
  }
  switch (item.kitchenStatus) {
    case "ready":
      return {
        status: "ready",
        kitchenStartedAt,
        readyAt: sourceRound?.readyAt ?? null,
      };
    case "in_kitchen":
      return {
        status: "in_kitchen",
        // Preservamos el arranque real para que el countdown del bar no se
        // reinicie: el plato lleva cocinándose desde antes del traslado.
        kitchenStartedAt,
        readyAt: null,
      };
    default:
      return { status: "placed", kitchenStartedAt: null, readyAt: null };
  }
}

/** Qué tan avanzada está una orden en el flujo de servicio. */
const SERVICE_RANK: Partial<Record<OrderStatus, number>> = {
  open: 0,
  placed: 1,
  in_kitchen: 2,
  ready: 3,
  served: 4,
};

/**
 * Estado que debe quedar en la orden DESTINO después de recibir el plato, o
 * `null` si no hay que tocarla.
 *
 * `Order.status` es un roll-up del eslabón más débil (mismo criterio que usa
 * el PATCH de order-items para derivar `Round.status` de sus items). Por eso:
 *
 * - Si la orden destino iba más adelante que la ronda entrante (ej: la mesa
 *   ya estaba `served` y le cae un plato `placed`), hay que traerla para
 *   atrás o el Salón muestra la mesa como servida con comida pendiente.
 * - Si iba más atrás, no se toca: otra ronda sigue siendo el eslabón débil.
 * - `open` es el caso especial: significa "todavía no se mandó nada". Deja
 *   de ser cierto en cuanto entra la ronda, así que se alinea siempre.
 *
 * Nunca devuelve algo para órdenes en cobro/cerradas: esas ni llegan acá
 * (checkMoveAllowed las rebota), y pisarles el status sería descuadrar caja.
 */
export function syncedTargetOrderStatus(
  current: OrderStatus,
  incomingRoundStatus: OrderStatus,
): OrderStatus | null {
  if (current === "paying" || current === "paid" || current === "cancelled") {
    return null;
  }
  if (current === "open") {
    return current === incomingRoundStatus ? null : incomingRoundStatus;
  }
  const currentRank = SERVICE_RANK[current];
  const incomingRank = SERVICE_RANK[incomingRoundStatus];
  if (currentRank === undefined || incomingRank === undefined) return null;
  if (currentRank > incomingRank) return incomingRoundStatus;
  return null;
}

/**
 * Un plato que se va de la cuenta, con lo que hace falta para decidir en qué
 * ronda aterriza. `roundId` es el de la ronda de ORIGEN (null en líneas
 * antiguas que nacieron sin ronda).
 */
export type MovableItem = {
  id: string;
  roundId: string | null;
  kitchenStatus: KitchenState;
  servedAt: Date | null;
  preparationStartedAt: Date | null;
  round: { kitchenStartedAt: Date | null; readyAt: Date | null } | null;
};

/** Una ronda NUEVA en la cuenta destino y los platos que la van a ocupar. */
export type DestinationRound<T extends MovableItem> = {
  /** Ronda de origen que comparten estos platos — de ahí salen placedAt y autoría. */
  sourceRoundId: string | null;
  state: DestinationRoundState;
  items: T[];
};

const earliest = (a: Date | null, b: Date | null) =>
  a && b ? (a < b ? a : b) : (a ?? b);
const latest = (a: Date | null, b: Date | null) =>
  a && b ? (a > b ? a : b) : (a ?? b);

/**
 * CÓMO SE REPARTEN VARIOS PLATOS EN RONDAS NUEVAS.
 *
 * Trasladar tres platos no puede abrir tres rondas: en la mesa destino se
 * verían como tres pedidos distintos cuando salieron juntos de la misma
 * cocina. Pero tampoco caben todos en una sola, porque `Round.status` es el
 * roll-up del eslabón más débil: meter un plato YA ENTREGADO en la misma
 * ronda que uno «por preparar» obligaría a que la ronda fuera `placed`, y la
 * cocina volvería a mostrar el entregado como pendiente — justo el
 * re-disparo de comanda que #397 vino a evitar.
 *
 * Así que se agrupa por (ronda de origen, estado de cocina):
 *
 * - Mismo estado y misma ronda de origen ⇒ UNA ronda. Es el caso normal:
 *   el mesero selecciona varios platos de la misma ronda y llegan juntos.
 * - Estados distintos ⇒ una ronda por estado, por el roll-up de arriba.
 * - Rondas de origen distintas ⇒ rondas distintas, porque `placedAt`,
 *   `kitchenStartedAt`, `readyAt` y el «Montó: X» salen de la ronda de
 *   origen: fusionarlas falsearía a quién preguntarle por el plato y
 *   cuánto lleva esperando.
 *
 * Los sellos de tiempo de la ronda se consolidan como lo que significan
 * para una ronda: empezó a cocinarse cuando arrancó su PRIMER plato
 * (`earliest`) y estuvo lista cuando estuvo listo el ÚLTIMO (`latest`).
 * Nunca se inventa un sello nuevo, así que el traslado no reinicia ningún
 * reloj del pase.
 *
 * El orden de las rondas que devuelve es el de los platos que entraron, que
 * es el que la ficha de la mesa ya le muestra al mesero.
 */
export function destinationRounds<T extends MovableItem>(
  items: T[],
): DestinationRound<T>[] {
  const groups: DestinationRound<T>[] = [];
  const byKey = new Map<string, DestinationRound<T>>();
  for (const item of items) {
    const state = destinationRoundState(item, item.round);
    const key = `${item.roundId ?? ""}|${state.status}`;
    const existing = byKey.get(key);
    if (!existing) {
      const group: DestinationRound<T> = {
        sourceRoundId: item.roundId,
        state,
        items: [item],
      };
      byKey.set(key, group);
      groups.push(group);
      continue;
    }
    existing.items.push(item);
    existing.state = {
      status: existing.state.status,
      kitchenStartedAt: earliest(
        existing.state.kitchenStartedAt,
        state.kitchenStartedAt,
      ),
      readyAt: latest(existing.state.readyAt, state.readyAt),
    };
  }
  return groups;
}
