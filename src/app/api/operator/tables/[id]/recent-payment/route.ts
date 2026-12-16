import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { getTranslations } from "next-intl/server";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { formatInvoiceNumber, type InvoiceSnapshot } from "@/lib/invoice";
import {
  isPhonePaidDetailAvailable,
  resolvePhonePaidHighlightMinutes,
  wasPaidFromPhone,
} from "@/lib/tables/phonePaid";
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

/** Todas las respuestas, también los errores: nunca en caché. */
function reply(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * Detalle de la cuenta que muestra la tarjeta «Pagó desde el celular» en
 * Mesas o en la terminal (icono «ver qué pagó»).
 *
 * Sólo se entrega con la MISMA regla que hace visible el icono
 * (`isPhonePaidDetailAvailable`): la cuenta es la última de la mesa, está
 * pagada, la cerró el comensal desde su celular y sigue dentro de la
 * ventana de «recién pagada». Cualquier otra cuenta (antigua, cobrada por
 * el equipo, de otra mesa o de otro comercio) → 404/403, también para quien
 * conozca su id.
 */
async function GETHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  const role = session?.user?.role;
  if (!session?.user || !role || !STAFF_ROLES.has(role)) {
    return reply({ error: "unauthorized" }, 401);
  }

  const orderId = new URL(req.url).searchParams.get("orderId")?.trim();
  if (!orderId) return reply({ error: "missing_order" }, 400);

  const { id: tableId } = await params;
  const activeId = await getActiveRestaurantId();
  if (!activeId) return reply({ error: "forbidden" }, 403);

  const table = await db.table.findUnique({
    where: { id: tableId },
    select: { id: true, restaurantId: true },
  });
  if (!table) return reply({ error: "not_found" }, 404);
  if (table.restaurantId !== activeId) return reply({ error: "forbidden" }, 403);

  // La tarjeta dibuja la ÚLTIMA cuenta de la mesa: si después se abrió
  // otra, la mesa ya no está «recién pagada».
  const latest = await db.order.findFirst({
    where: { tableId, restaurantId: activeId, status: { not: "cancelled" } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (latest?.id !== orderId) return reply({ error: "not_found" }, 404);

  const order = await db.order.findFirst({
    where: {
      id: orderId,
      tableId,
      restaurantId: activeId,
      status: "paid",
      paidAt: { not: null },
    },
    include: {
      restaurant: { select: { country: true, phonePaidHighlightMinutes: true } },
      simpleInvoice: { select: { invoiceNumber: true, snapshot: true } },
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
          // El titular sale del CARGO; una devolución posterior (sin
          // titular) no lo tapa.
          kushkiTransactions: {
            where: { kind: "charge", cardHolderName: { not: null } },
            select: { cardHolderName: true },
            orderBy: { createdAt: "asc" },
            take: 1,
          },
        },
      },
    },
  });
  if (!order?.paidAt) return reply({ error: "not_found" }, 404);

  const available = isPhonePaidDetailAvailable(order.paidAt, Date.now(), {
    paidFromPhone: wasPaidFromPhone(order.payments),
    phonePaidHighlightMinutes: resolvePhonePaidHighlightMinutes(
      order.restaurant.phonePaidHighlightMinutes,
    ),
  });
  if (!available) return reply({ error: "not_found" }, 404);

  const t = await getTranslations("opTables");
  const currency = await getCurrencyForCountry(order.restaurant.country);
  const detail = serializeRecentPaidOrderDetail(
    {
      shortCode: order.shortCode,
      subtotalCents: order.subtotalCents,
      discountCents: order.discountCents,
      taxCents: order.taxCents,
      tipCents: order.tipCents,
      totalCents: order.totalCents,
      items: order.items,
      payments: order.payments,
      currency,
      // Prefijo congelado al emitir, como en el detalle de la orden.
      invoiceNumber: order.simpleInvoice
        ? formatInvoiceNumber(
            order.simpleInvoice.snapshot as unknown as InvoiceSnapshot,
            order.simpleInvoice.invoiceNumber,
          )
        : null,
    },
    {
      guestPayer: t("phonePaidDetailGuestPayer"),
      anonGuest: t("phonePaidDetailAnonGuest"),
      includePayer: canSeePayerLabels(role),
    },
  );

  return reply(detail);
}

export const GET = secureApi(GETHandler);
