import { isOnlinePaymentMethod } from "@/lib/payments/methods";
import type { PaymentMethod } from "@prisma/client";

/**
 * Detalle de la cuenta recién pagada que abre «ver qué pagó» en Mesas y en
 * la terminal. Sólo lleva lo que la hoja pinta.
 */

/** Un ítem de la cuenta pagada (platos y líneas libres vivos). */
export type RecentPaidLine = {
  id: string;
  name: string;
  qty: number;
  priceCents: number;
};

export type RecentPaidGuestGroup = {
  name: string;
  subtotalCents: number;
  items: RecentPaidLine[];
};

/**
 * Quién está detrás de un pago. `collector`: lo cobró alguien del equipo
 * («Cobró: Carlos»). `payer`: lo pagó el comensal desde su celular («Pagó:
 * titular de la tarjeta», o «Comensal» si la pasarela no lo dio).
 */
export type RecentPaidPaymentWho = { kind: "payer" | "collector"; name: string };

export type RecentPaidPaymentRow = {
  id: string;
  method: PaymentMethod;
  amountCents: number;
  tipCents: number;
  /** Lo ya devuelto de este pago (devolución parcial de tarjeta). */
  refundedCents: number;
  /** Cuándo se aprobó (o se creó, si falta). ISO. */
  at: string;
  splitOfCount: number | null;
  /** Pago iniciado por el comensal en su celular (sin staff). */
  fromPhone: boolean;
  /** Sólo para administración; null en mesero y terminal. */
  who: RecentPaidPaymentWho | null;
};

export type RecentPaidOrderDetail = {
  shortCode: string;
  /** Moneda del país del comercio (el idioma lo pone quien lo pinta). */
  currency: string;
  /** Subtotal antes del descuento; se pinta sólo si hay descuento. */
  grossSubtotalCents: number;
  discountCents: number;
  taxCents: number;
  tipCents: number;
  totalCents: number;
  /** Líneas de la cuenta cuando no se divide por comensal (si no, vacío). */
  lines: RecentPaidLine[];
  /** Por comensal cuando hay más de uno (si no, vacío). */
  guestGroups: RecentPaidGuestGroup[];
  payments: RecentPaidPaymentRow[];
  /** Número de factura ya formateado con el prefijo congelado al emitir. */
  invoiceNumber: string | null;
};

type PaymentInput = {
  id: string;
  method: PaymentMethod;
  status: string;
  amountCents: number;
  tipCents: number;
  refundedCents: number;
  settledAt: Date | null;
  createdAt: Date;
  splitOfCount: number | null;
  collectedByUserId: string | null;
  collectedBy: { name: string | null } | null;
  /** Transacciones de CARGO de la pasarela (no las devoluciones). */
  kushkiTransactions: { cardHolderName: string | null }[];
};

type ItemInput = {
  id: string;
  nameSnapshot: string;
  qty: number;
  priceCentsSnapshot: number;
  guestName: string | null;
};

type OrderInput = {
  shortCode: string;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  tipCents: number;
  totalCents: number;
  items: ItemInput[];
  payments: PaymentInput[];
  currency: string;
  invoiceNumber: string | null;
};

export function isPaymentFromPhone(p: {
  method: string;
  collectedByUserId: string | null;
}): boolean {
  return isOnlinePaymentMethod(p.method) && p.collectedByUserId == null;
}

/** Ver `RecentPaidPaymentWho`. Un cobro del equipo nunca dice «Pagó». */
export function paymentWho(
  p: PaymentInput,
  guestPayerFallback: string,
): RecentPaidPaymentWho | null {
  if (p.collectedByUserId != null || p.collectedBy) {
    const staff = p.collectedBy?.name?.trim();
    return staff ? { kind: "collector", name: staff } : null;
  }
  if (!isPaymentFromPhone(p)) return null;
  const holder = p.kushkiTransactions
    .map((k) => k.cardHolderName?.trim())
    .find((name): name is string => !!name);
  return { kind: "payer", name: holder ?? guestPayerFallback };
}

function mapLine(i: ItemInput): RecentPaidLine {
  return { id: i.id, name: i.nameSnapshot, qty: i.qty, priceCents: i.priceCentsSnapshot };
}

export function buildGuestGroups(
  items: ItemInput[],
  anonGuestLabel: string,
): RecentPaidGuestGroup[] {
  const guestMap = new Map<
    string,
    { name: string; items: ItemInput[]; subtotalCents: number }
  >();
  for (const i of items) {
    const key = i.guestName?.trim() || "__anon__";
    const label = i.guestName?.trim() || anonGuestLabel;
    const g = guestMap.get(key) ?? { name: label, items: [], subtotalCents: 0 };
    g.items.push(i);
    g.subtotalCents += i.priceCentsSnapshot * i.qty;
    guestMap.set(key, g);
  }
  return Array.from(guestMap.values())
    .sort((a, b) => b.subtotalCents - a.subtotalCents)
    .map((g) => ({
      name: g.name,
      subtotalCents: g.subtotalCents,
      items: g.items.map(mapLine),
    }));
}

export type SerializeRecentPaidLabels = {
  guestPayer: string;
  anonGuest: string;
  /** Sólo administración: titular de tarjeta / nombre del staff que cobró. */
  includePayer: boolean;
};

export function serializeRecentPaidOrderDetail(
  order: OrderInput,
  labels: SerializeRecentPaidLabels,
): RecentPaidOrderDetail {
  const groups = buildGuestGroups(order.items, labels.anonGuest);
  const byGuest = groups.length > 1;
  const payments: RecentPaidPaymentRow[] = order.payments
    .filter((p) => p.status === "approved")
    .map((p) => ({
      id: p.id,
      method: p.method,
      amountCents: p.amountCents,
      tipCents: p.tipCents,
      refundedCents: p.refundedCents,
      at: (p.settledAt ?? p.createdAt).toISOString(),
      splitOfCount: p.splitOfCount,
      fromPhone: isPaymentFromPhone(p),
      who: labels.includePayer ? paymentWho(p, labels.guestPayer) : null,
    }));

  return {
    shortCode: order.shortCode,
    currency: order.currency,
    grossSubtotalCents: order.subtotalCents,
    discountCents: order.discountCents,
    taxCents: order.taxCents,
    tipCents: order.tipCents,
    totalCents: order.totalCents,
    lines: byGuest ? [] : order.items.map(mapLine),
    guestGroups: byGuest ? groups : [],
    payments,
    invoiceNumber: order.invoiceNumber,
  };
}
