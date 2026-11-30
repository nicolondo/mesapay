import type { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { shortCode } from "@/lib/shortCode";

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

export type OpenedPosTicket = {
  orderId: string;
  shortCode: string;
  tableId: string;
  tableNumber: number;
  /** true si hubo que crear una fila nueva (ninguna estaba libre). */
  createdTable: boolean;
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
  args: { restaurantId: string; locale: string | null; customerName?: string | null },
): Promise<OpenedPosTicket> {
  await lockPosTickets(tx, args.restaurantId);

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
  };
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
