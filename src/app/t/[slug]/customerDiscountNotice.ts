import type { Order } from "@prisma/client";
import { getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { orderDiscountPct } from "@/lib/discountMath";
import { getDiner } from "@/lib/dinerSession";
import { verifiedCustomers } from "@/lib/verifiedDinerCustomer";

// La mesa puede ser compartida. Solo el titular ve la frase personal y
// siempre con el porcentaje de esta cuenta, incluso si luego cambió la ficha.
export async function customerDiscountNotice(order: Order, restaurant: string) {
  if (!order.dinerId || !order.discountBillingCustomerId || !order.discountCents ||
    order.orderType === "pickup" || ["cancelled", "paid"].includes(order.status)) return null;
  const diner = await getDiner(order.restaurantId);
  if (diner?.id !== order.dinerId) return null;
  const [customer] = await verifiedCustomers(db, order.restaurantId, { dinerId: diner.id, sessionId: diner.sessionId });
  if (customer?.id !== order.discountBillingCustomerId) return null;
  const t = await getTranslations("me");
  return t("customerDiscountOrder", { pct: orderDiscountPct(order) ?? 0, restaurant });
}
