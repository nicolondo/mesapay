import { invoiceDisplayNumber } from "@/lib/dian/invoiceList";
import { isOnlinePaymentMethod } from "@/lib/payments/methods";
import type { PaymentMethod } from "@prisma/client";

/** Un ítem de la cuenta pagada (platos y líneas libres vivos). */
export type RecentPaidLine = {
  id: string;
  name: string;
  qty: number;
  priceCents: number;
  guestName: string | null;
};

export type RecentPaidGuestGroup = {
  name: string;
  subtotalCents: number;
  items: RecentPaidLine[];
};

export type RecentPaidPaymentRow = {
  id: string;
  method: PaymentMethod;
  amountCents: number;
  tipCents: number;
  settledAt: string | null;
  createdAt: string;
  splitOfCount: number | null;
  /** Pago iniciado por el comensal en su celular (sin staff). */
  fromPhone: boolean;
  paidByLabel: string | null;
};

export type RecentPaidOrderDetail = {
  orderId: string;
  shortCode: string;
  currency: string;
  grossSubtotalCents: number;
  discountCents: number;
  taxCents: number;
  tipCents: number;
  totalCents: number;
  lines: RecentPaidLine[];
  guestGroups: RecentPaidGuestGroup[];
  payments: RecentPaidPaymentRow[];
  invoiceNumber: string | null;
};

type PaymentInput = {
  id: string;
  method: PaymentMethod;
  status: string;
  amountCents: number;
  tipCents: number;
  settledAt: Date | null;
  createdAt: Date;
  splitOfCount: number | null;
  collectedByUserId: string | null;
  collectedBy: { name: string | null } | null;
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
  id: string;
  shortCode: string;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  tipCents: number;
  totalCents: number;
  items: ItemInput[];
  payments: PaymentInput[];
  simpleInvoice: { invoiceNumber: number } | null;
  restaurant: { currency: string; invoicePrefix: string | null };
};

export function isPaymentFromPhone(p: {
  method: string;
  collectedByUserId: string | null;
}): boolean {
  return isOnlinePaymentMethod(p.method) && p.collectedByUserId == null;
}

function payerLabel(
  p: PaymentInput,
  guestPayerFallback: string,
): string | null {
  if (p.collectedBy?.name?.trim()) {
    return p.collectedBy.name.trim();
  }
  const holder = p.kushkiTransactions.find((k) => k.cardHolderName?.trim())
    ?.cardHolderName;
  if (holder?.trim()) return holder.trim();
  if (isPaymentFromPhone(p)) return guestPayerFallback;
  return null;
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

function mapLine(i: ItemInput): RecentPaidLine {
  return {
    id: i.id,
    name: i.nameSnapshot,
    qty: i.qty,
    priceCents: i.priceCentsSnapshot,
    guestName: i.guestName,
  };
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
  const aliveItems = order.items;
  const lines = aliveItems.map(mapLine);
  const guestGroups = buildGuestGroups(aliveItems, labels.anonGuest);
  const approved = order.payments.filter((p) => p.status === "approved");
  const payments: RecentPaidPaymentRow[] = approved.map((p) => ({
    id: p.id,
    method: p.method,
    amountCents: p.amountCents,
    tipCents: p.tipCents,
    settledAt: p.settledAt?.toISOString() ?? null,
    createdAt: p.createdAt.toISOString(),
    splitOfCount: p.splitOfCount,
    fromPhone: isPaymentFromPhone(p),
    paidByLabel: labels.includePayer
      ? payerLabel(p, labels.guestPayer)
      : null,
  }));

  const invoiceNumber = order.simpleInvoice
    ? invoiceDisplayNumber(
        order.restaurant.invoicePrefix,
        order.simpleInvoice.invoiceNumber,
      )
    : null;

  return {
    orderId: order.id,
    shortCode: order.shortCode,
    currency: order.restaurant.currency,
    grossSubtotalCents: order.subtotalCents,
    discountCents: order.discountCents,
    taxCents: order.taxCents,
    tipCents: order.tipCents,
    totalCents: order.totalCents,
    lines,
    guestGroups,
    payments,
    invoiceNumber,
  };
}