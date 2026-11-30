import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getLocale } from "next-intl/server";
import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { publishOrderEvent } from "@/lib/events";
import { recordAuditEvent } from "@/lib/auditLog";
import { staffForRestaurant } from "@/lib/staffAccess";
import { CHECKOUT_STAFF_ROLES } from "@/lib/payments/staffCheckout";
import { isChargeBlocked } from "@/lib/chargeGuard";
import { canDiscardPosTicket, openPosTicketInTx } from "@/lib/pos/posTicket";
import { customerNameSchema } from "@/lib/orders/customerNameSchema";

/**
 * Tiquetes del POS de mostrador: abrir uno nuevo y descartar uno vacío.
 *
 * Quién: los mismos que pueden COBRAR en el comercio
 * (`CHECKOUT_STAFF_ROLES`), porque un tiquete de caja nace para cobrarse.
 * Con «solo el administrador inicia el cobro» encendido, el mesero queda
 * fuera, igual que en el resto de los caminos de cobro.
 *
 * El POS tiene que estar ENCENDIDO en el comercio (`Restaurant.posEnabled`).
 * Ese es el freno que impide que exista una fila `kind = pos` antes de
 * tiempo: mientras la pantalla no se haya publicado, el interruptor no se
 * puede encender (`POS_SCREEN_SHIPPED`), así que esta ruta no puede crear
 * nada en producción. Ver src/lib/pos/posTableKind.ts.
 *
 * Los errores viajan como CÓDIGO, nunca como texto: el cliente traduce.
 */

/** Acceso común a las dos operaciones. */
async function requirePos() {
  const restaurantId = await getActiveRestaurantId();
  if (!restaurantId) return { error: "no_restaurant" as const, status: 400 };
  const session = await staffForRestaurant(restaurantId, [...CHECKOUT_STAFF_ROLES]);
  if (!session?.user) return { error: "forbidden" as const, status: 403 };
  // «Solo el administrador inicia el cobro»: un tiquete de caja ES el
  // inicio de un cobro, así que vale el mismo guard que el resto.
  if (await isChargeBlocked(session.user.role, restaurantId)) {
    return { error: "charge_admin_only" as const, status: 403 };
  }
  const tenant = await db.restaurant.findUnique({
    where: { id: restaurantId },
    select: { posEnabled: true },
  });
  // Apagado ⇒ la ruta no existe para este comercio. 404 y no 403: no es un
  // permiso que le falte a esta persona, es una función que no tiene.
  if (!tenant?.posEnabled) return { error: "pos_disabled" as const, status: 404 };
  return { restaurantId, userId: session.user.id };
}

const openBody = z.object({ customerName: customerNameSchema.optional() });

async function POSTHandler(req: Request) {
  const access = await requirePos();
  if ("error" in access) {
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
  const access = await requirePos();
  if ("error" in access) {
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
  const access = await requirePos();
  if ("error" in access) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  const parsed = discardBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  const order = await db.order.findUnique({
    where: { id: parsed.data.orderId },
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
  if (!order || order.restaurantId !== access.restaurantId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  // Sólo tiquetes de caja: esta ruta no descarta mesas ni facturas.
  if (order.table.kind !== "pos") {
    return NextResponse.json({ error: "not_a_pos_ticket" }, { status: 400 });
  }
  if (!canDiscardPosTicket(order)) {
    return NextResponse.json({ error: "ticket_not_empty" }, { status: 409 });
  }

  await db.order.update({
    where: { id: order.id },
    data: { status: "cancelled" },
  });

  await recordAuditEvent({
    kind: "order.pos_ticket.discard",
    restaurantId: access.restaurantId,
    target: { type: "order", id: order.id },
    summary: `Descartó el tiquete de caja vacío ${order.shortCode}`,
  });

  publishOrderEvent(access.restaurantId, {
    type: "order.updated",
    orderId: order.id,
  });

  return NextResponse.json({ ok: true });
}

export const POST = secureApi(POSTHandler);
export const PATCH = secureApi(PATCHHandler);
export const DELETE = secureApi(DELETEHandler);
