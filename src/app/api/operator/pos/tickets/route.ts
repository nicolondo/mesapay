import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getLocale } from "next-intl/server";
import { db } from "@/lib/db";
import { lockOrder } from "@/lib/orderLock";
import { publishOrderEvent } from "@/lib/events";
import { recordAuditEvent } from "@/lib/auditLog";
import { posAccess, posDenied } from "@/lib/pos/posPolicy";
import {
  discardPosTicketInTx,
  openPosTicketInTx,
  STALE_EMPTY_TICKET_MINUTES,
} from "@/lib/pos/posTicket";
import { customerNameSchema } from "@/lib/orders/customerNameSchema";
import { outstandingSubtotalCents } from "@/lib/checkoutTax";
import { LIVE_ITEMS_FILTER, readLiveOrderTotals } from "@/lib/orderTotals";

/**
 * Tiquetes del POS de mostrador: abrir uno nuevo, renombrarlo y descartar
 * uno vacío.
 *
 * Quién: `posAccess` — LA MISMA política que la pantalla
 * (src/lib/pos/posPolicy.ts). Tenerla en un solo sitio es el punto: antes
 * la página y esta ruta admitían conjuntos de roles distintos y a un
 * mesero la pantalla le daba 404 mientras la API le dejaba abrir y
 * descartar tiquetes del comercio entero.
 *
 * El POS tiene que estar ENCENDIDO en el comercio (`Restaurant.posEnabled`).
 * Ese es el freno que impide que exista una fila `kind = pos` antes de
 * tiempo: mientras la pantalla no se haya publicado, el interruptor no se
 * puede encender (`POS_SCREEN_SHIPPED`), así que esta ruta no puede crear
 * nada en producción. Ver src/lib/pos/posTableKind.ts.
 *
 * Los errores viajan como CÓDIGO, nunca como texto: el cliente traduce.
 */

/**
 * EL IMPORTE VIGENTE DE UN TIQUETE, de solo lectura.
 *
 * La caja lo consulta justo antes de abrir el cobro: entre que el cajero
 * marcó los platos y toca Cobrar, el precio de uno pudo cambiar o la
 * otra caja pudo agregarle algo a esta misma cuenta, y el checkout
 * cobraría un importe distinto del que ofreció la pantalla.
 *
 * El número sale de `outstandingSubtotalCents`, EL MISMO helper y los
 * mismos campos que el checkout (`PayFlow` le pasa al cliente
 * `subtotal + impuesto − descuento`, lo aprobado y su propina). Si se
 * calculara aparte, cada cobro normal pediría confirmación.
 *
 * No abre transacción, no escribe y no recalcula líneas: no toca el
 * motor de órdenes compartido.
 */
async function GETHandler(req: Request) {
  const access = await posAccess();
  if (posDenied(access)) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  const orderId = new URL(req.url).searchParams.get("orderId");
  if (!orderId) return NextResponse.json({ error: "invalid" }, { status: 400 });

  const order = await db.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      restaurantId: true,
      table: { select: { kind: true } },
      // Sólo las VIVAS, como el checkout: una ronda cancelada no cuenta.
      items: { where: LIVE_ITEMS_FILTER, select: { qty: true } },
      payments: {
        where: { status: "approved" },
        select: { amountCents: true, tipCents: true },
      },
    },
  });
  if (!order || order.restaurantId !== access.restaurantId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (order.table.kind !== "pos") {
    return NextResponse.json({ error: "not_a_pos_ticket" }, { status: 400 });
  }

  // Los MISMOS importes que verá el checkout: los agregados guardados
  // pueden estar desfasados (una ronda cancelada, un plato quitado) y el
  // checkout los reconcilia al abrirse. Si la caja ofreciera el agregado
  // viejo, el cobro abriría por otro número sin que nadie lo tocara.
  const live = await readLiveOrderTotals(order.id);
  if (!live) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const netSubtotalCents = Math.max(
    0,
    live.subtotalCents + live.taxCents - live.discountCents,
  );
  const paidCents = order.payments.reduce((s, p) => s + p.amountCents, 0);
  const paidTipCents = order.payments.reduce((s, p) => s + p.tipCents, 0);

  return NextResponse.json({
    orderId: order.id,
    outstandingCents: outstandingSubtotalCents(netSubtotalCents, paidCents, paidTipCents),
    itemCount: order.items.reduce((s, i) => s + i.qty, 0),
  });
}

const openBody = z.object({ customerName: customerNameSchema.optional() });

async function POSTHandler(req: Request) {
  const access = await posAccess();
  if (posDenied(access)) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  const parsed = openBody.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  // Idioma de quien lo abre: es el que llevará la tirilla y el correo de
  // la factura, igual que en una orden de mesa.
  const locale = await getLocale();
  const opened = await db.$transaction((tx) =>
    openPosTicketInTx(tx, {
      restaurantId: access.restaurantId,
      locale,
      customerName: parsed.data.customerName ?? null,
    }),
  );
  // El dueño apagó la caja mientras esta apertura esperaba el lock del
  // pool. No se creó nada: se responde como si la ruta no existiera.
  if (!opened) {
    return NextResponse.json({ error: "pos_disabled" }, { status: 404 });
  }

  // Los residuos que la apertura recogió de paso. Mismo rastro que un
  // descarte del cajero, con otro `kind` para distinguir quién lo tiró.
  for (const stale of opened.collected) {
    await recordAuditEvent({
      kind: "order.pos_ticket.collect",
      restaurantId: access.restaurantId,
      target: { type: "order", id: stale.orderId },
      summary: `Recogió el tiquete de caja vacío ${stale.shortCode} (residuo de una apertura perdida)`,
      diff: { after: { reason: "stale_empty", minutes: STALE_EMPTY_TICKET_MINUTES } },
    });
    publishOrderEvent(access.restaurantId, {
      type: "order.updated",
      orderId: stale.orderId,
    });
  }

  await recordAuditEvent({
    kind: "order.pos_ticket.open",
    restaurantId: access.restaurantId,
    target: { type: "order", id: opened.orderId },
    summary: `Abrió tiquete de caja ${opened.shortCode}`,
    diff: {
      after: {
        tableId: opened.tableId,
        tableNumber: opened.tableNumber,
        createdTable: opened.createdTable,
      },
    },
  });

  publishOrderEvent(access.restaurantId, {
    type: "order.updated",
    orderId: opened.orderId,
  });

  return NextResponse.json(
    {
      orderId: opened.orderId,
      tableId: opened.tableId,
      shortCode: opened.shortCode,
    },
    { status: 201 },
  );
}

const renameBody = z.object({
  orderId: z.string().min(1),
  customerName: customerNameSchema,
});

/**
 * Cambia el nombre con el que se llama al cliente. El cajero suele
 * escribirlo DESPUÉS de empezar a marcar platos («¿a nombre de quién?»),
 * así que tiene que poder llegar a un tiquete ya abierto.
 */
async function PATCHHandler(req: Request) {
  const access = await posAccess();
  if (posDenied(access)) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  const parsed = renameBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const order = await db.order.findUnique({
    where: { id: parsed.data.orderId },
    select: { id: true, restaurantId: true, status: true, table: { select: { kind: true } } },
  });
  if (!order || order.restaurantId !== access.restaurantId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (order.table.kind !== "pos") {
    return NextResponse.json({ error: "not_a_pos_ticket" }, { status: 400 });
  }
  // Una cuenta cerrada ya no se renombra: su tirilla y su comanda salieron.
  if (order.status === "paid" || order.status === "cancelled") {
    return NextResponse.json({ error: "ticket_closed" }, { status: 409 });
  }

  await db.order.update({
    where: { id: order.id },
    data: { customerName: parsed.data.customerName },
  });
  publishOrderEvent(access.restaurantId, { type: "order.updated", orderId: order.id });
  return NextResponse.json({ ok: true });
}

const discardBody = z.object({ orderId: z.string().min(1) });

/**
 * Descarta un tiquete VACÍO: el cliente se arrepintió antes de pedir
 * nada, o el cajero abrió uno de más. Sólo si no tiene platos vivos ni
 * cobros — con comida pedida se cancela por el camino de siempre, que
 * deja rastro de qué se canceló y por qué.
 */
async function DELETEHandler(req: Request) {
  const access = await posAccess();
  if (posDenied(access)) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  const parsed = discardBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  // Validar y cancelar en la MISMA transacción, con la cuenta bloqueada:
  // entre la lectura y el update cabía una ronda guardada por el otro
  // cajero o un pago, y el descarte los cancelaba igual.
  const discarded = await db.$transaction(async (tx) => {
    await lockOrder(tx, parsed.data.orderId);
    return discardPosTicketInTx(tx, parsed.data.orderId, access.restaurantId);
  });
  if (!discarded.ok) {
    const status = discarded.error === "not_found" ? 404 : discarded.error === "not_a_pos_ticket" ? 400 : 409;
    return NextResponse.json({ error: discarded.error }, { status });
  }

  // Sólo la TRANSICIÓN deja rastro: repetir el descarte (la respuesta
  // del primero se perdió) no puede duplicar la entrada de auditoría.
  if (!discarded.alreadyCancelled) {
    await recordAuditEvent({
      kind: "order.pos_ticket.discard",
      restaurantId: access.restaurantId,
      target: { type: "order", id: parsed.data.orderId },
      summary: `Descartó el tiquete de caja vacío ${discarded.shortCode}`,
    });
    publishOrderEvent(access.restaurantId, {
      type: "order.updated",
      orderId: parsed.data.orderId,
    });
  }

  return NextResponse.json({ ok: true });
}

export const GET = secureApi(GETHandler);
export const POST = secureApi(POSTHandler);
export const PATCH = secureApi(PATCHHandler);
export const DELETE = secureApi(DELETEHandler);
