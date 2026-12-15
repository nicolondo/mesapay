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

/** Quién puede ver titular de tarjeta / nombre del staff en el detalle. */
function canSeePayerLabels(role: string): boolean {
  return (
    role === "operator" ||
    role === "platform_admin" ||
    role === "group_admin"
  );
}

/**
 * Detalle de la cuenta pagada de una mesa — al abrir «ver qué pagó» en Mesas
 * o datáfono. Requiere `orderId` (el de la tarjeta), validado contra mesa y
 * restaurante activo.
 */
async function GETHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  const role = session?.user?.role;
  if (!session?.user || !role || !STAFF_ROLES.has(role)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const orderId = new URL(req.url).searchParams.get("orderId")?.trim();
  if (!orderId) {
    return NextResponse.json({ error: "missing_order" }, { status: 400 });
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
      id: orderId,
      tableId,
      restaurantId: activeId,
      status: "paid",
    },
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
          collectedBy: { select: { name: true } },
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
    {
      guestPayer: t("phonePaidDetailGuestPayer"),
      anonGuest: t("phonePaidDetailAnonGuest"),
      includePayer: canSeePayerLabels(role),
    },
  );

  return NextResponse.json(detail);
}

export const GET = secureApi(GETHandler);