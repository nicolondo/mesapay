import type { Prisma } from "@prisma/client";
import { LIVE_ITEMS_FILTER } from "@/lib/orderTotals";

export const emptyTableCounts = {
  items: { where: LIVE_ITEMS_FILTER },
  payments: { where: { status: { in: ["approved", "pending"] } } },
} satisfies Prisma.OrderCountOutputTypeSelect;

export function canReleaseEmptyTable(order: {
  status: string;
  table: { kind: string };
  orderType: string;
  compedAt: Date | null;
  subtotalCents: number;
  totalCents: number;
  taxCents: number;
  tipCents: number;
  simpleInvoice: { id: string } | null;
}, liveLines: number, paymentClaims: number) {
  return order.table.kind === "standard" && order.orderType === "dineIn" &&
    order.status !== "paid" && order.status !== "cancelled" &&
    !order.compedAt && !order.simpleInvoice &&
    order.subtotalCents === 0 && order.totalCents === 0 && order.taxCents === 0 && order.tipCents === 0 &&
    liveLines === 0 && paymentClaims === 0;
}
