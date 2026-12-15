import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { getTranslations } from "next-intl/server";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { serializeRecentPaidOrderDetail } from "@/lib/tables/recentPaidOrderDetail";

const STAFF_ROLES = new Set([
  "operator",
  "platform_admin",
  "group_admin",
  "mesero",
  "terminal",
]);

/**
 * Detalle de la última cuenta pagada de una mesa — sólo al abrir el icono
 * «ver pago desde el celular» en Mesas / datáfono. No va en la carga inicial.
 */
async function GETHandler(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  const role = session?.user?.role;
  if (!session?.user || !role || !STAFF_ROLES.has(role)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { id: tableId } = await params;
  const activeId = await getActiveRestaurantId();
  if (!activeId) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const table = await db.table.findUnique({
    where: { id: tableId },
    select: { id: true, restaurantId: true },
  });
  if (!table) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (table.restaurantId !== activeId) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const order = await db.order.findFirst({
    where: {
      tableId,
      restaurantId: activeId,
      status: "paid",
    },
    orderBy: { paidAt: "desc" },
    include: {
      restaurant: { select: { country: true, invoicePrefix: true } },
      simpleInvoice: { select: { invoiceNumber: true } },
      items: {
        where: {
          cancelledAt: null,
          OR: [
            { roundId: null },
            { round: { status: { not: "cancelled" } } },
          ],
        },
        orderBy: { id: "asc" },
      },
      payments: {
        where: { status: "approved" },
        orderBy: { createdAt: "asc" },
        include: {
          collectedBy: { select: { name: true, email: true } },
          kushkiTransactions: {
            select: { cardHolderName: true },
            take: 1,
            orderBy: { createdAt: "desc" },
          },
        },
      },
    },
  });

  if (!order) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const t = await getTranslations("opTables");
  const currency = await getCurrencyForCountry(order.restaurant.country);
  const detail = serializeRecentPaidOrderDetail(
    {
      id: order.id,
      shortCode: order.shortCode,
      subtotalCents: order.subtotalCents,
      discountCents: order.discountCents,
      taxCents: order.taxCents,
      tipCents: order.tipCents,
      totalCents: order.totalCents,
      items: order.items,
      payments: order.payments,
      simpleInvoice: order.simpleInvoice,
      restaurant: { currency, invoicePrefix: order.restaurant.invoicePrefix },
    },
    t("phonePaidDetailGuestPayer"),
    t("phonePaidDetailAnonGuest"),
  );

  return NextResponse.json(detail);
}

export const GET = secureApi(GETHandler);