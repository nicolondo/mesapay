import type { Prisma } from "@prisma/client";
import { applyCustomerDiscount, bpsToPct, type DiscountCustomer } from "./customerDiscount";
import { verifiedCustomers } from "./verifiedDinerCustomer";
/**
 * Descuento por comensal identificado en la cuenta.
 *
 * Reglas del feature:
 *   - El descuento es un PORCENTAJE sobre la cuenta.
 *   - Es del comercio: el comensal pertenece a UNO, así que el descuento no
 *     puede viajar a otro local ni por accidente (ver el modelo Diner).
 *   - Se aplica al identificar al cliente en la cuenta de una mesa.
 *   - El mesero lo puede quitar.
 */

import { computeDiscountCents, MAX_DISCOUNT_PCT, orderDiscountPct } from "./discountMath";
import { lockOrder } from "./orderLock";
import { db } from "./db";

export const MIN_DISCOUNT_PCT = 1;
// La aritmética vive en `discountMath.ts`, sin imports de servidor, para
// que la caja pueda proyectar con la MISMA fórmula. Se re-exporta para no
// cambiarle el sitio a nadie.
export { computeDiscountCents, MAX_DISCOUNT_PCT };

/** true si el porcentaje está en el rango aceptado. */
export function isValidDiscountPct(percent: number): boolean {
  return (
    Number.isInteger(percent) &&
    percent >= MIN_DISCOUNT_PCT &&
    percent <= MAX_DISCOUNT_PCT
  );
}

/** Un solo origen. En empate se conserva el beneficio propio del comensal. */
export function chooseDinerBenefit(percent: number | null, customer?: DiscountCustomer) {
  return customer?.discountEnabled && customer.discountBps > (percent ?? 0) * 100
    ? { discountPct: null, customer }
    : { discountPct: percent, customer: null };
}

export async function dinerBenefit(
  tx: Prisma.TransactionClient, restaurantId: string, dinerId: string, sessionId?: string,
) {
  const own = await tx.dinerDiscount.findUnique({ where: { dinerId } });
  const [customer] = sessionId ? await verifiedCustomers(tx, restaurantId, { dinerId, sessionId }) : [];
  return chooseDinerBenefit(own?.active ? own.percent : null, customer);
}

export type IdentifyResult = {
  dinerId: string;
  name: string | null;
  discountPct: number | null;
  discountCents: number;
};

/**
 * Enlaza al comensal con la cuenta y aplica su descuento si tiene uno
 * vigente.
 *
 * Se valida que la orden Y el comensal pertenezcan al mismo restaurante:
 * sin eso, un operador podría identificar comensales en cuentas ajenas, o
 * pegar un comensal de otro local a una cuenta de este.
 */
export async function applyDinerToOrder(args: {
  orderId: string;
  restaurantId: string;
  dinerId: string;
  sessionId?: string;
}): Promise<IdentifyResult | null> {
  return db.$transaction(async tx => {
    await lockOrder(tx, args.orderId);
    const order = await tx.order.findUnique({
      where: { id: args.orderId }, include: { table: { select: { kind: true } } },
    });
    if (!order || order.restaurantId !== args.restaurantId || ["paid", "cancelled", "paying"].includes(order.status)) return null;
    if (await tx.payment.count({ where: { orderId: order.id, status: { in: ["approved", "pending"] } } })) return null;
    // Cuenta ya facturada: el descuento quedó en la factura tal como estaba.
    if (await tx.simpleInvoice.count({ where: { orderId: order.id } })) return null;
    const diner = await tx.diner.findUnique({ where: { id: args.dinerId }, select: { id: true, name: true, restaurantId: true, disabledAt: true } });
    if (!diner || diner.disabledAt || diner.restaurantId !== args.restaurantId) return null;
    const { discountPct: pct, customer } = await dinerBenefit(
      tx, order.restaurantId, diner.id, order.orderType === "dineIn" && order.table.kind === "standard" ? args.sessionId : undefined,
    );
    const discountCents = computeDiscountCents(order.subtotalCents, pct);
    await tx.order.update({ where: { id: order.id }, data: {
      dinerId: diner.id, discountPct: pct, discountCents,
      totalCents: Math.max(0, order.subtotalCents - discountCents) + order.taxCents + order.tipCents,
      // El descuento de la cuenta pasa a ser el del comensal: deja de ser el
      // de un cliente de facturación (y ya no se revierte con el cobro).
      discountBps: null, discountBillingCustomerId: null, discountAppliedAt: null,
      checkoutDiscountKey: null, priorDinerDiscountBps: null, priorDinerCustomerId: null,
    } });
    if (customer) {
      const applied = await applyCustomerDiscount(tx, order.id, order.restaurantId, customer, "diner");
      if (applied.applied) {
        return { dinerId: diner.id, name: diner.name, discountPct: bpsToPct(customer.discountBps), discountCents: applied.discountCents };
      }
    }
    return { dinerId: diner.id, name: diner.name, discountPct: pct, discountCents };
  });
}

/**
 * Quita el descuento de la cuenta (acción del mesero), venga de donde venga:
 * del comensal identificado o de un cliente de facturación (paso «Cliente»
 * del cobro). Deja al comensal identificado: quitar el beneficio no es lo
 * mismo que borrar quién es.
 */
export async function removeOrderDiscount(args: {
  forgetDiner?: boolean;
  orderId: string;
  restaurantId: string;
}): Promise<boolean> {
  return db.$transaction(async tx => {
    await lockOrder(tx, args.orderId);
    const order = await tx.order.findUnique({ where: { id: args.orderId } });
    if (!order || order.restaurantId !== args.restaurantId || ["paid", "cancelled", "paying"].includes(order.status)) return false;
    if (await tx.payment.count({ where: { orderId: order.id, status: { in: ["approved", "pending"] } } })) return false;
    if (await tx.simpleInvoice.count({ where: { orderId: order.id } })) return false;
    await tx.order.update({ where: { id: order.id }, data: {
      ...(args.forgetDiner && { dinerId: null }),
      discountPct: null, discountCents: 0,
      discountBps: null, discountBillingCustomerId: null, discountAppliedAt: null,
      checkoutDiscountKey: null, priorDinerDiscountBps: null, priorDinerCustomerId: null,
      totalCents: order.subtotalCents + order.taxCents + order.tipCents,
    } });
    return true;
  });
}

/**
 * Recalcula `discountCents` a partir de la tasa guardada. Se llama
 * cuando cambia el subtotal (el comensal pidió otro plato, se canceló una
 * ronda): el porcentaje es el pactado, el valor tiene que seguir a la
 * cuenta.
 */
export function recalcDiscountForSubtotal(
  order: { discountPct: number | null; discountBps?: number | null },
  subtotalCents: number,
): number {
  return computeDiscountCents(subtotalCents, orderDiscountPct(order));
}

/**
 * Busca un comensal DE ESTE COMERCIO por cédula o correo exactos.
 *
 * El `restaurantId` va en la llave compuesta, no como filtro opcional: es
 * lo que hace que el buscador de la mesa no sea un directorio de los
 * comensales de los demás restaurantes de la plataforma. Antes la identidad
 * era global y este lookup encontraba a cualquiera; hoy, si la persona no
 * tiene cuenta acá, no existe acá.
 */
export async function findDinerByIdentifier(args: {
  restaurantId: string;
  email?: string;
  cedula?: string;
}) {
  const select = {
    id: true,
    name: true,
    email: true,
    cedula: true,
    restaurantId: true,
    disabledAt: true,
  } as const;

  if (args.email) {
    return db.diner.findUnique({
      where: { restaurantId_email: { restaurantId: args.restaurantId, email: args.email } },
      select,
    });
  }
  if (args.cedula) {
    return db.diner.findUnique({
      where: { restaurantId_cedula: { restaurantId: args.restaurantId, cedula: args.cedula } },
      select,
    });
  }
  return null;
}
