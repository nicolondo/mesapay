import type { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { shortCode } from "@/lib/shortCode";
import { lockManualInvoices } from "@/lib/manualInvoice";
import { lockOrder } from "@/lib/orderLock";
import { EMPTY_POS_TICKET } from "@/lib/pos/posServe";

/**
 * TIQUETE DE CAJA — la cuenta que arma el cajero en el POS de mostrador.
 *
 * Una `Order` exige una `Table`, y un tiquete de caja no vive en ninguna
 * mesa del salón. Así que ES una orden sobre una fila oculta de
 * `kind = pos`, exactamente el mecanismo de la factura manual
 * (`src/lib/manualInvoice.ts`), con tres diferencias:
 *
 *   - Sus platos SÍ van a cocina y barra. Una factura manual es un
 *     documento; un tiquete de caja es comida que alguien tiene que
 *     preparar.
 *   - La ronda es PREPAGO: nace `open` y la suelta el pago, como en un
 *     comercio de mostrador (ver `activateOpenRounds`). En la caja se
 *     cobra antes de preparar, también en un restaurante de mesas.
 *   - Numeradas desde -1000 hacia abajo, lejos de la recogida (-1) y de
 *     las facturas manuales (desde -100).
 *
 * Una fila por tiquete ABIERTO: pueden convivir varias —dos cajas, uno
 * aparcado mientras el cliente decide, una tarjeta rechazada mientras el
 * siguiente paga—. Cuando una se cobra o se descarta, su fila queda
 * libre y el próximo tiquete la reutiliza en vez de crear otra.
 */

export const POS_TABLE_FIRST_NUMBER = -1000;

/**
 * CUÁNTO VIVE UN RESIDUO antes de que lo recoja la siguiente apertura.
 *
 * Un tiquete de caja sólo está vacío EN EL SERVIDOR entre que se abre y
 * que llega el POST de su ronda —van seguidos— o mientras el cajero
 * corrige un guardado que el servidor rechazó (un plato agotado, por
 * ejemplo). Eso son segundos o pocos minutos. Media hora deja margen de
 * sobra para que nadie pierda un tiquete que estaba usando, y recoge el
 * residuo que deja una apertura cuya respuesta se perdió.
 */
export const STALE_EMPTY_TICKET_MINUTES = 30;

/**
 * Cuántos residuos recoge COMO MUCHO una apertura.
 *
 * Con 2.400 candidatas acumuladas la transacción tardó cinco segundos y
 * Prisma la abortó (P2028): no recogía nada y la siguiente apertura se
 * encontraba el mismo montón. Se recogen los más antiguos primero y el
 * resto queda para las aperturas siguientes, que es el ritmo natural de
 * una caja.
 */
export const STALE_COLLECT_LIMIT = 20;

/** Rótulo de la fila. Es contenido de DB (como "Pickup"), no un catálogo. */
export const POS_TABLE_LABEL = "Caja";

/** Una orden que todavía ocupa su fila: ni cobrada ni descartada. */
export const OPEN_POS_ORDER_FILTER = {
  status: { notIn: ["paid", "cancelled"] },
} as const satisfies Prisma.OrderWhereInput;

/**
 * Próximo número para una fila de caja nueva dados TODOS los números del
 * comercio (no sólo los de caja: la unique es por comercio y número).
 * Empieza en -1000 y baja de a uno; nunca pisa a -1 ni a las manuales.
 */
export function nextPosTableNumber(existingNumbers: readonly number[]): number {
  const lowest = existingNumbers.length > 0 ? Math.min(...existingNumbers) : 0;
  return Math.min(POS_TABLE_FIRST_NUMBER, lowest - 1);
}

/**
 * Serializa a quienes abren tiquetes del mismo comercio: dos cajeros
 * tocando "Nuevo tiquete" a la vez no deben compartir la misma fila libre
 * ni calcular el mismo número (la unique lo rebotaría). Mismo mecanismo
 * que `lockManualInvoices`, con otra clave.
 */
export async function lockPosTickets(
  tx: Prisma.TransactionClient,
  restaurantId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${restaurantId}), 911)`;
}

/**
 * Serializa el REPARTO DE NÚMEROS de fila oculta del comercio.
 *
 * Caja y factura manual numeran desde el mismo lado —las dos bajan desde
 * el mínimo de TODAS las mesas— pero cada una tenía su propio lock, así
 * que podían calcular el mismo número a la vez y una se estrellaba contra
 * la unique `(restaurantId, number)` con P2002. Con -1000 ocupada, la
 * manual siguiente y la de caja siguiente son las dos -1001.
 *
 * El lock compartido es el de las facturas manuales, que ya existía: así
 * la manual sola se comporta EXACTAMENTE igual que antes y la caja se
 * suma a su turno. El orden de toma es siempre el mismo (primero el
 * compartido, después el del pool de caja), así que no hay cruce posible.
 */
export async function lockHiddenTableNumbers(
  tx: Prisma.TransactionClient,
  restaurantId: string,
): Promise<void> {
  await lockManualInvoices(tx, restaurantId);
}

export type OpenedPosTicket = {
  orderId: string;
  shortCode: string;
  tableId: string;
  tableNumber: number;
  /** true si hubo que crear una fila nueva (ninguna estaba libre). */
  createdTable: boolean;
  /** Los residuos que esta apertura recogió de paso (para la auditoría). */
  collected: CollectedTicket[];
};

/**
 * Abre un tiquete de caja: reutiliza una fila `pos` sin orden abierta o
 * crea una nueva, y deja sobre ella una `Order` vacía en `open`. Los
 * platos entran después por el camino de siempre
 * (`POST /api/tenant/[slug]/orders`).
 *
 * El guard de `posEnabled` NO va acá sino en la ruta, que es quien tiene
 * el comercio a mano; esta función asume que ya se comprobó. Ver
 * `src/lib/pos/posTableKind.ts` para por qué ninguna fila `pos` puede
 * nacer con el POS apagado.
 */
export async function openPosTicketInTx(
  tx: Prisma.TransactionClient,
  args: {
    restaurantId: string;
    locale: string | null;
    customerName?: string | null;
    /** Inyectable para poder probar el recolector sin esperar media hora. */
    now?: Date;
  },
): Promise<OpenedPosTicket | null> {
  const now = args.now ?? new Date();
  await lockHiddenTableNumbers(tx, args.restaurantId);
  await lockPosTickets(tx, args.restaurantId);

  // EL INTERRUPTOR, OTRA VEZ Y BAJO EL LOCK. La ruta ya lo comprobó, pero
  // entre esa lectura y este insert cabe un apagado: con dos cajeros y el
  // dueño apagando la caja, una apertura que esperaba el lock creaba la
  // fila `pos` DESPUÉS del apagado, y esa fila ya no se puede borrar
  // (FK `Order.tableId` con RESTRICT). Quien apaga toma este mismo lock
  // (ver la ruta de ajustes), así que acá se ve su decisión ya commiteada.
  const tenant = await tx.restaurant.findUnique({
    where: { id: args.restaurantId },
    select: { posEnabled: true },
  });
  if (!tenant?.posEnabled) return null;

  const collected = await collectStaleTicketsInTx(tx, args.restaurantId, now);

  // La más "alta" (-1000 antes que -1001) para que el pool no crezca por
  // el fondo cuando la de arriba ya se liberó.
  const free = await tx.table.findFirst({
    where: {
      restaurantId: args.restaurantId,
      kind: "pos",
      orders: { none: OPEN_POS_ORDER_FILTER },
    },
    orderBy: { number: "desc" },
    select: { id: true, number: true },
  });

  let table = free;
  if (!table) {
    const all = await tx.table.findMany({
      where: { restaurantId: args.restaurantId },
      select: { number: true },
    });
    table = await tx.table.create({
      data: {
        restaurantId: args.restaurantId,
        number: nextPosTableNumber(all.map((t) => t.number)),
        kind: "pos",
        label: POS_TABLE_LABEL,
        qrToken: randomBytes(16).toString("hex"),
        // Nunca aparece en el plano ni acepta reservas — no es un lugar.
        reservable: false,
      },
      select: { id: true, number: true },
    });
  }

  const order = await tx.order.create({
    data: {
      restaurantId: args.restaurantId,
      tableId: table.id,
      status: "open",
      shortCode: shortCode(),
      servingMode: "asReady",
      locale: args.locale,
      customerName: args.customerName ?? null,
    },
    select: { id: true, shortCode: true },
  });

  return {
    orderId: order.id,
    shortCode: order.shortCode,
    tableId: table.id,
    tableNumber: table.number,
    createdTable: !free,
    collected,
  };
}

export type CollectedTicket = { orderId: string; shortCode: string };

/**
 * RECOGE LOS RESIDUOS DE APERTURAS PERDIDAS.
 *
 * Si la respuesta de una apertura no vuelve, el cajero reintenta y queda
 * una cuenta de caja abierta y vacía para siempre, ocupando una fila del
 * pool. No se puede adoptar la vieja al reintentar —`Order` no guarda
 * quién la abrió, y adoptar «la vacía del comercio» mezclaría la comida
 * de dos clientes que guardan a la vez—, así que se recoge después.
 *
 * Corre dentro de la apertura siguiente, bajo el lock del pool que ya
 * está tomado, así que no hace falta ningún cron. Como mucho recoge
 * `STALE_COLLECT_LIMIT` por vez: si se acumularon miles, recogerlos
 * todos de golpe tumbaba la transacción y no se recogía ninguno. Cada candidata se
 * cancela por EL MISMO camino que el descarte del cajero
 * (`discardPosTicketInTx`, bajo el lock de su cuenta y con su misma
 * comprobación de «vacío»): si justo en ese instante le entró una ronda
 * o un pago, no se cancela. La fila queda libre y la reutiliza el pool.
 */
export async function collectStaleTicketsInTx(
  tx: Prisma.TransactionClient,
  restaurantId: string,
  now: Date,
): Promise<CollectedTicket[]> {
  const cutoff = new Date(now.getTime() - STALE_EMPTY_TICKET_MINUTES * 60_000);
  const candidates = await tx.order.findMany({
    // Compuesto con AND: `EMPTY_POS_TICKET` ya habla de `table`, `items`
    // y `payments`, y con spread se pisarían entre sí.
    where: {
      AND: [
        { restaurantId, createdAt: { lt: cutoff }, ...OPEN_POS_ORDER_FILTER },
        EMPTY_POS_TICKET,
      ],
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: STALE_COLLECT_LIMIT,
  });

  const collected: CollectedTicket[] = [];
  for (const candidate of candidates) {
    await lockOrder(tx, candidate.id);
    // La lectura que DECIDE es la de adentro de `discardPosTicketInTx`,
    // ya con la cuenta bloqueada.
    const done = await discardPosTicketInTx(tx, candidate.id, restaurantId);
    if (done.ok) collected.push({ orderId: candidate.id, shortCode: done.shortCode });
  }
  return collected;
}

/**
 * ¿Se puede descartar este tiquete? Sólo si está VACÍO: sin platos vivos
 * y sin ningún cobro. Un tiquete con comida ya pedida no se tira — se
 * cobra o se cancela por el camino de siempre, que deja rastro.
 */
export function canDiscardPosTicket(order: {
  status: string;
  items: readonly { cancelledAt: Date | null }[];
  payments: readonly unknown[];
}): boolean {
  if (order.status === "paid" || order.status === "cancelled") return false;
  if (order.payments.length > 0) return false;
  return order.items.every((i) => i.cancelledAt !== null);
}

/** Por qué no se pudo descartar, en el código que traduce la pantalla. */
export type DiscardFailure = "not_found" | "not_a_pos_ticket" | "ticket_not_empty";

/**
 * Descarta un tiquete de caja vacío DENTRO de la transacción y bajo el
 * lock de la cuenta.
 *
 * Antes se leía fuera y se actualizaba sólo por id: entre las dos cosas
 * el otro cajero podía guardar una ronda o entrar un pago, y el descarte
 * los cancelaba igual. Ahora la lectura que decide es la de adentro.
 */
export async function discardPosTicketInTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  restaurantId: string,
): Promise<
  | { ok: true; shortCode: string; alreadyCancelled: boolean }
  | { ok: false; error: DiscardFailure }
> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      restaurantId: true,
      shortCode: true,
      table: { select: { kind: true } },
      items: { select: { cancelledAt: true } },
      payments: { select: { id: true } },
    },
  });
  if (!order || order.restaurantId !== restaurantId) return { ok: false, error: "not_found" };
  // Sólo tiquetes de caja: esta ruta no descarta mesas ni facturas.
  if (order.table.kind !== "pos") return { ok: false, error: "not_a_pos_ticket" };
  // IDEMPOTENTE: descartar algo que ya está descartado es un éxito. Si
  // la respuesta del primer DELETE se perdió, el reintento recibía
  // `ticket_not_empty` —porque una cuenta cancelada no pasa el test de
  // «vacío»— y la ficha se quedaba en pantalla dando un error falso.
  if (order.status === "cancelled") {
    return { ok: true, shortCode: order.shortCode, alreadyCancelled: true };
  }
  if (!canDiscardPosTicket(order)) return { ok: false, error: "ticket_not_empty" };
  await tx.order.update({ where: { id: order.id }, data: { status: "cancelled" } });
  return { ok: true, shortCode: order.shortCode, alreadyCancelled: false };
}
