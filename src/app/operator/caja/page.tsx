import { notFound } from "next/navigation";
import { getLocale } from "next-intl/server";
import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { staffForRestaurant } from "@/lib/staffAccess";
import { CHECKOUT_STAFF_ROLES } from "@/lib/payments/staffCheckout";
import { isChargeBlocked } from "@/lib/chargeGuard";
import { normalizeModifiers } from "@/lib/modifiers";
import { ensureDefaultMenu } from "@/lib/menus";
import { asSalesTaxKind } from "@/lib/checkoutTax";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { OPEN_POS_ORDER_FILTER } from "@/lib/pos/posTicket";
import { topSellingMenuItemIds } from "@/lib/pos/posBestSellers";
import type { Locale } from "@/i18n/config";
import { PosScreen } from "./PosScreen";

export const dynamic = "force-dynamic";

/**
 * CAJA — el POS de mostrador.
 *
 * El acceso cuelga de la COLUMNA `Restaurant.posEnabled`, no de la
 * constante `POS_SCREEN_SHIPPED`. La constante frena la ESCRITURA que
 * enciende esa columna, así que mientras no se publique la pantalla
 * nadie puede encenderla en producción y esta página es inalcanzable;
 * en las pruebas la columna se siembra directamente sobre una base
 * aislada. Así no existe ninguna palanca de configuración que alguien
 * pueda dejar puesta en el servidor. Ver src/lib/pos/posTableKind.ts.
 */
export default async function CajaPage() {
  const restaurantId = await getActiveRestaurantId();
  if (!restaurantId) notFound();

  // Los mismos que pueden cobrar: un tiquete de caja nace para cobrarse.
  const session = await staffForRestaurant(restaurantId, [...CHECKOUT_STAFF_ROLES]);
  if (!session?.user) notFound();
  if (await isChargeBlocked(session.user.role, restaurantId)) notFound();

  const tenant = await db.restaurant.findUnique({
    where: { id: restaurantId },
    select: {
      slug: true,
      posEnabled: true,
      posTipSuggested: true,
      serviceMode: true,
      salesTaxKind: true,
      salesTaxPct: true,
      country: true,
    },
  });
  // Apagado ⇒ la pantalla no existe para este comercio.
  if (!tenant?.posEnabled) notFound();

  await ensureDefaultMenu(restaurantId);
  const locale = (await getLocale()) as Locale;

  const [categories, items, openTickets, bestSellers, currency] = await Promise.all([
    db.category.findMany({
      where: { restaurantId },
      orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
      select: { id: true, label: true, parentId: true },
    }),
    db.menuItem.findMany({
      where: { restaurantId },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: {
        id: true,
        categoryId: true,
        name: true,
        priceCents: true,
        available: true,
        modifiers: true,
      },
    }),
    // Los tiquetes que ya están abiertos: la fila de gente del mostrador.
    db.order.findMany({
      where: {
        restaurantId,
        table: { kind: "pos" },
        ...OPEN_POS_ORDER_FILTER,
      },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        tableId: true,
        shortCode: true,
        customerName: true,
        subtotalCents: true,
        taxCents: true,
        discountCents: true,
        items: {
          where: { cancelledAt: null },
          orderBy: { id: "asc" },
          select: {
            id: true,
            qty: true,
            nameSnapshot: true,
            priceCentsSnapshot: true,
            notes: true,
            modifierSelections: true,
            menuItem: { select: { modifiers: true } },
          },
        },
      },
    }),
    topSellingMenuItemIds(db, restaurantId),
    getCurrencyForCountry(tenant.country),
  ]);

  return (
    <PosScreen
      tenantSlug={tenant.slug}
      locale={locale}
      currency={currency}
      salesTax={{ kind: asSalesTaxKind(tenant.salesTaxKind), pct: tenant.salesTaxPct }}
      categories={categories.map((c) => ({
        id: c.id,
        label: c.label,
        parentId: c.parentId ?? null,
      }))}
      items={items.map((m) => ({
        id: m.id,
        categoryId: m.categoryId,
        name: m.name,
        priceCents: m.priceCents,
        available: m.available,
        modifiers: normalizeModifiers(m.modifiers),
      }))}
      bestSellerIds={bestSellers}
      initialTickets={openTickets.map((o) => ({
        id: o.id,
        tableId: o.tableId,
        shortCode: o.shortCode,
        customerName: o.customerName,
        subtotalCents: o.subtotalCents,
        taxCents: o.taxCents,
        discountCents: o.discountCents,
        lines: o.items.map((i) => ({
          id: i.id,
          name: i.nameSnapshot,
          qty: i.qty,
          unitCents: i.priceCentsSnapshot,
          notes: i.notes,
          modifiers: i.modifierSelections,
          menuItemModifiers: i.menuItem?.modifiers ?? null,
        })),
      }))}
    />
  );
}
