import { orderDiscountPct } from "@/lib/discountMath";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getLocale } from "next-intl/server";
import { db } from "@/lib/db";
import { posAccess, posDenied } from "@/lib/pos/posPolicy";
import { normalizeModifiers } from "@/lib/modifiers";
import { ensureDefaultMenu } from "@/lib/menus";
import { asSalesTaxKind, outstandingSubtotalCents, paidFoodCents } from "@/lib/checkoutTax";
import { LIVE_ITEMS_FILTER, readLiveOrderTotals } from "@/lib/orderTotals";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { OPEN_POS_ORDER_FILTER } from "@/lib/pos/posTicket";
import { topSellingMenuItemIds } from "@/lib/pos/posBestSellers";
import { isTerminalMethod, POS_RETURN_PARAM } from "@/lib/pos/posAwaiting";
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
export default async function CajaPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // LA MISMA política que las rutas que escriben tiquetes, en un solo
  // sitio (src/lib/pos/posPolicy.ts): rol, «solo el administrador cobra»
  // y el interruptor del comercio. Cualquier negativa es un 404 — la
  // pantalla no existe para quien no la tiene.
  const access = await posAccess();
  if (posDenied(access)) notFound();
  const { restaurantId } = access;

  const tenant = await db.restaurant.findUnique({
    where: { id: restaurantId },
    select: {
      slug: true,
      posTipSuggested: true,
      serviceMode: true,
      salesTaxKind: true,
      salesTaxPct: true,
      country: true,
    },
  });
  if (!tenant) notFound();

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
        discountBps: true,
        discountPct: true,
        // Lo ya cobrado, para restarlo igual que el checkout — y lo
        // PENDIENTE, para que la ficha diga que hay un cobro en curso en
        // vez de dejar al cajero marcar platos que el servidor va a
        // rebotar. Es la misma consulta, con dos columnas más.
        payments: { select: { status: true, method: true, amountCents: true, tipCents: true } },
        // Los tokens de las rondas YA confirmadas: con ellos la pantalla
        // sabe si el lote que estaba esperando llegó a guardarse, y no
        // lo suma dos veces. Ver src/app/operator/caja/posTickets.ts.
        rounds: { where: { clientToken: { not: null } }, select: { clientToken: true } },
        items: {
          // Sólo las líneas VIVAS: una ronda cancelada seguía saliendo
          // en el detalle con su precio y «Cobrar $0».
          where: LIVE_ITEMS_FILTER,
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

  // Los importes vivos de cada tiquete abierto, los mismos que
  // reconcilia el checkout. Son pocas cuentas (la fila del mostrador).
  const liveByOrder = new Map(
    await Promise.all(
      openTickets.map(async (o) => [o.id, await readLiveOrderTotals(o.id)] as const),
    ),
  );

  const from = (await searchParams)[POS_RETURN_PARAM];
  const openOrder = openTickets.find((ticket) => ticket.id === from);
  let returnOrderId: string | null = null;
  if (openOrder) {
    // Un enlace escrito en la barra tampoco elige una ficha de este comercio.
    // El checkout, su confirmación y la espera del datáfono comparten esta ruta.
    const request = await headers();
    const referer = request.get("referer");
    const checkoutPath = `/t/${tenant.slug}/pay/${openOrder.id}`;
    if (referer && URL.canParse(referer)) {
      const source = new URL(referer);
      const sameOrigin = request.get("sec-fetch-site") === "same-origin"
        || (!request.has("sec-fetch-site") && source.host === request.get("host"));
      if (sameOrigin && (source.pathname === checkoutPath || source.pathname.startsWith(`${checkoutPath}/`))) {
        returnOrderId = openOrder.id;
      }
    }
  }

  return (
    <PosScreen
      returnOrderId={returnOrderId}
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
      posTipSuggested={tenant.posTipSuggested}
      initialTickets={openTickets.map((o) => {
        // Sólo lo APROBADO baja el pendiente, igual que el checkout.
        const approved = o.payments.filter((p) => p.status === "approved");
        const paid = approved.reduce((s, p) => s + p.amountCents, 0);
        const tips = approved.reduce((s, p) => s + p.tipCents, 0);
        // Las solicitudes en curso (datáfono pedido, efectivo pedido) se
        // resuelven EN EL COBRO, que es donde se cancelan o se retoman.
        // Pueden ser varias si el cobro era combinado.
        const awaiting = o.payments.filter((p) => p.status === "pending");
        const live = liveByOrder.get(o.id);
        return {
          id: o.id,
          tableId: o.tableId,
          shortCode: o.shortCode,
          customerName: o.customerName,
          // En BRUTO y con las reglas aparte: la pantalla proyecta las
          // líneas nuevas igual que el servidor. Los importes salen de las
          // líneas VIVAS, no del agregado guardado, que puede estar
          // desfasado y el checkout reconcilia al abrirse.
          grossSubtotalCents: live?.subtotalCents ?? 0,
          taxOnTopCents: live?.taxCents ?? 0,
          discountPct: orderDiscountPct(o),
          paidFoodCents: paidFoodCents(paid, tips),
          // Cuenta congelada (pagada, cobrándose, cancelada o facturada):
          // el servidor no recalcula, así que la caja tampoco proyecta.
          frozenTotals: live?.frozen ?? false,
          outstandingCents: outstandingSubtotalCents(
            Math.max(
              0,
              (live?.subtotalCents ?? 0) + (live?.taxCents ?? 0) - (live?.discountCents ?? 0),
            ),
            paid,
            tips,
          ),
          // La solicitud del datáfono ya incluye la propina en amountCents.
          awaitingPaymentCents: awaiting.reduce((s, p) => s + p.amountCents, 0),
          awaitingTerminal: awaiting.some((p) => isTerminalMethod(p.method)),
          roundTokens: o.rounds
            .map((r) => r.clientToken)
            .filter((x): x is string => typeof x === "string"),
          lines: o.items.map((i) => ({
            id: i.id,
            name: i.nameSnapshot,
            qty: i.qty,
            unitCents: i.priceCentsSnapshot,
            notes: i.notes,
            modifiers: i.modifierSelections,
            menuItemModifiers: i.menuItem?.modifiers ?? null,
          })),
        };
      })}
    />
  );
}
