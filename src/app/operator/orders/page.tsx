import { displayOrderCode } from "@/lib/orderCode";
import { orderPlace, orderPlaceLabel } from "@/lib/orders/orderPlace";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { fmtCOP, formatDate } from "@/lib/format";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { isModuleEnabled } from "@/lib/modules";
import { bogotaBusinessTodayIso } from "@/lib/bogota";
import { periodIncludes } from "@/lib/erp/reports/period";
import { invoiceDisplayNumber } from "@/lib/dian/invoiceList";
import { LiveRefresh } from "../LiveRefresh";
import { OrdersListRows } from "./OrdersListRows";
import { OrdersPeriodNav } from "./OrdersPeriodNav";
import { OrdersSearchForm } from "./OrdersSearchForm";
import { OrdersSourceFilters } from "./OrdersSourceFilters";
import { CreditSaleBadge } from "./CreditSaleBadge";
import { headers } from "next/headers";
import { appOrigin } from "@/lib/http/publicOrigin";
import { loadManualInvoiceSendInfo } from "@/lib/manualInvoiceSendInfo";
import type { ManualInvoiceSendInfo } from "@/components/manualInvoice/types";

import type { Locale } from "@/i18n/config";
import { historyDate } from "@/lib/orders/history";
import { loadOrdersList } from "@/lib/orders/ordersListQuery";
import { hasCreditSale } from "@/lib/orders/creditSale";
import { loadCreditSales } from "@/lib/orders/creditSaleQuery";
import {
  ordersHref,
  ordersPageBounds,
  parseOrdersView,
  type OrdersStatusFilter,
  type OrdersView,
} from "@/lib/orders/ordersView";

export const dynamic = "force-dynamic";

/** Ancla de la lista: la paginación deja la vista al comienzo de la lista. */
const LIST_ID = "ordenes-lista";

const STATUS_OPTS: { id: OrdersStatusFilter; labelKey: string }[] = [
  { id: "all", labelKey: "statusAll" },
  { id: "open", labelKey: "statusOpen" },
  { id: "paid", labelKey: "statusPaid" },
  { id: "cancelled", labelKey: "statusCancelled" },
];

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await getTranslations("opOrders");
  const locale = (await getLocale()) as Locale;
  const restaurantId = await getActiveRestaurantId();
  if (!restaurantId) return <div className="p-6">{t("noRestaurant")}</div>;

  const tenant = await db.restaurant.findUnique({
    where: { id: restaurantId },
    select: { slug: true, serviceMode: true, enabledModules: true, businessDayCutoffHour: true },
  });
  const counterMode = tenant?.serviceMode === "counter";
  const tPlace = await getTranslations("orderPlace");
  /** Rótulo de una cuenta que no vive en una mesa del salón; null si sí. */
  const placeLabel = (o: {
    shortCode: string;
    orderType: string;
    pickupName: string | null;
    customerName: string | null;
    table: { number: number; kind: string };
  }) => {
    const place = orderPlace({
      tableNumber: o.table.number,
      tableKind: o.table.kind,
      orderType: o.orderType,
      customerName: o.customerName,
      pickupName: o.pickupName,
      shortCode: o.shortCode,
    });
    if (place.kind === "table") return null;
    const { key, values } = orderPlaceLabel(place);
    return tPlace(key as Parameters<typeof tPlace>[0], values);
  };
  // Con facturación electrónica, la factura ACEPTADA por la DIAN también
  // se puede reenviar por correo desde acá (misma ruta que en Facturas), y
  // la fila dice en qué va la factura ante la DIAN.
  const einvoicingOn = isModuleEnabled(tenant?.enabledModules, "einvoicing");

  // Días operativos del comercio (corte configurable, p. ej. 05:00): lo que
  // se vende después de medianoche cuenta para la jornada anterior.
  const cutoff = tenant?.businessDayCutoffHour ?? 0;
  const today = bogotaBusinessTodayIso(cutoff);
  const requested = parseOrdersView(await searchParams, today);

  // Sin tope oculto: una página de 50 y los totales de TODO el período (o
  // de toda la historia si se buscó un número de factura).
  const [list, tables] = await Promise.all([
    loadOrdersList(restaurantId, requested, cutoff),
    db.table.findMany({ where: { restaurantId, kind: "standard" }, select: { id: true, number: true, label: true }, orderBy: { number: "asc" } }),
  ]);
  const view: OrdersView = { ...requested, page: list.page };
  // «A crédito» / «Crédito pagado»: sólo se consulta Cartera si alguna
  // cuenta de la página tiene un cobro a crédito.
  const credits = await loadCreditSales(
    restaurantId,
    list.rows.filter((o) => hasCreditSale(o.payments)).map((o) => o.id),
  );
  const allDates = list.scope === "all";
  const singleDay = !allDates && view.period.desde === view.period.hasta;
  const { from: shownFrom, to: shownTo } = ordersPageBounds(list.page, list.summary.count);
  const href = (patch: Partial<OrdersView>) => ordersHref(view, today, patch);
  // Lo de hoy se refresca en vivo (SSE); un día pasado ya no cambia.
  const live = allDates || periodIncludes(view.period, today);

  // En la vista de un día basta la hora; en las demás, el día y la hora.
  const fmtWhen = (date: Date) => {
    const time = formatDate(date, { locale, dateStyle: undefined, timeStyle: "short" });
    if (singleDay) return { day: null, time };
    // Bogotá es UTC−5 todo el año: el año de la fecha local, sin Intl.
    const sameYear = String(new Date(date.getTime() - 5 * 3_600_000).getUTCFullYear()) === today.slice(0, 4);
    const day = formatDate(date, {
      locale,
      dateStyle: undefined,
      timeStyle: undefined,
      day: "numeric",
      month: "short",
      ...(sameYear ? {} : { year: "numeric" as const }),
    });
    return { day, time };
  };

  // Facturas manuales abiertas o emitidas por cobrar: la fila ofrece
  // "Emitir y enviar" / "Reenviar link" y dice si sigue por cobrar. Pocas
  // por página (sólo las manuales), una lectura cada una.
  const sendInfos = new Map<string, ManualInvoiceSendInfo>();
  const manualRows = list.rows.filter(
    (o) =>
      o.table.kind === "manual" &&
      ((o.status !== "paid" && o.status !== "cancelled") || !!o.payLink?.creditPaymentId),
  );
  const origin = manualRows.length > 0 ? appOrigin(await headers()) : "";
  await Promise.all(
    manualRows
      .map(async (o) => {
        const info = await loadManualInvoiceSendInfo({ restaurantId, orderId: o.id, origin });
        if (info) sendInfos.set(o.id, info);
      }),
  );
  const tSend = await getTranslations("manualInvoiceSend");
  const tManual = await getTranslations("manualInvoices");
  // Estado de una FACTURA MANUAL en la lista: Borrador / Enviada (con link,
  // cuenta abierta) · Por cobrar / Vencida (emitida) · Cobrada. Las
  // descartadas siguen con «Cancelada». null = no es manual (va el estado
  // de siempre).
  const manualChip = (o: { id: string; status: string; table: { kind: string } }, info: ManualInvoiceSendInfo | undefined) => {
    if (o.table.kind !== "manual" || o.status === "cancelled") return null;
    const r = info?.receivable;
    if (r && r.totalCents > 0) {
      const paid = r.outstandingCents <= 0;
      return {
        label: paid ? tSend("chipPaidByLink") : r.overdue ? tSend("chipOverdue") : tSend("chipReceivable"),
        tint: paid ? "bg-[#2E6B4C]/15 text-[#1E5339]" : r.overdue ? "bg-terracotta/15 text-terracotta" : "bg-[#C9A227]/15 text-[#7A5E0A]",
      };
    }
    // Cobrada a crédito sin link de cobro: «Pagado» + «A crédito» como
    // cualquier cuenta (decir «Cobrada» contradiría la deuda).
    if (o.status === "paid" && credits.has(o.id)) return null;
    if (o.status === "paid") return { label: tManual("stateCollected"), tint: "bg-[#2E6B4C]/15 text-[#1E5339]" };
    return info?.link
      ? { label: tManual("stateSent"), tint: "bg-[#C9A227]/15 text-[#7A5E0A]" }
      : { label: tManual("stateDraft"), tint: "bg-paper text-op-muted" };
  };

  // Derivados una sola vez: la fila (escritorio) y la tarjeta (celular)
  // leen lo mismo.
  const rows = list.rows.map((o) => {
    const invoice = o.simpleInvoice;
    const receivable = manualChip(o, sendInfos.get(o.id));
    const credit = !receivable && credits.get(o.id);
    const dianState = einvoicingOn ? invoice?.dianDocument?.state ?? null : null;
    return {
      id: o.id,
      // La orden de la factura buscada va arriba y se marca.
      matched: o.matchedDocument === true,
      code: displayOrderCode(o.shortCode),
      shortCode: o.shortCode,
      statusChip: receivable ?? statusMeta(o.status, t),
      when: fmtWhen(historyDate(o)),
      items: o.items.reduce((s, i) => s + i.qty, 0),
      // Pagada: lo cobrado (`totalCents`, con impuestos y propina: lo mismo
      // que suma «Ventas brutas»). Si no: la cuenta hasta ahora, neta del
      // descuento del comensal y con el impuesto de las líneas libres.
      totalCents:
        o.status === "paid"
          ? o.totalCents
          : Math.max(0, o.subtotalCents - o.discountCents) + o.taxCents,
      invoice: invoice
        ? {
            id: invoice.id,
            number: invoiceDisplayNumber(o.invoicePrefix, invoice.invoiceNumber),
            dian: dianState,
            dianDocumentId: dianState === "accepted" ? invoice.dianDocument?.id ?? null : null,
          }
        : null,
      place:
        o.table.kind === "manual"
          ? t("manualInvoice")
          : (placeLabel(o) ??
            (counterMode
              ? t("channelCounter")
              : t("tableNumber", { number: o.table.number }))),
      send: sendInfos.get(o.id) ?? null,
      // Factura manual abierta (borrador o enviada con link): se sigue
      // editando en su ficha, en Facturas manuales (no está en Mesas).
      editHref:
        o.table.kind === "manual" && o.status !== "paid" && o.status !== "cancelled"
          ? `/operator/facturas-manuales?open=${encodeURIComponent(o.tableId)}`
          : null,
      // Una factura manual emitida por cobrar YA es una venta a crédito y su
      // píldora (Por cobrar / Vencida / Cobrada) lo dice: sin segunda etiqueta.
      creditBadge: credit ? <CreditSaleBadge sale={credit} /> : null,
    };
  });

  const filtered = view.status !== "all" || view.q !== "" || view.source !== "all" || view.tableId !== "" || view.credit;
  const tableOptions = tables.map((table) => ({ id: table.id, name: [table.number === 0 && counterMode ? t("channelCounter") : t("tableNumber", { number: table.number }), table.label].filter(Boolean).join(" · ") }));

  return (
    <div className="p-4 lg:p-6 max-w-6xl mx-auto w-full">
      {tenant?.slug && live && <LiveRefresh tenantSlug={tenant.slug} />}

      <header className="mb-4">
        <h1 className="font-display text-2xl lg:text-3xl">{t("title")}</h1>
        {/* Totales de TODO el período filtrado (no de la página). */}
        <dl className="mt-3 grid grid-cols-[1fr_1fr_1.6fr] divide-x divide-op-border rounded-xl border border-op-border bg-op-surface sm:inline-grid sm:grid-cols-[auto_auto_auto]">
          <SummaryStat label={t("statOrders")} value={String(list.summary.count)} />
          <SummaryStat label={t("statPaid")} value={String(list.summary.paidCount)} />
          <SummaryStat
            label={t("statGross")}
            value={fmtCOP(list.summary.paidSum)}
            hint={t("statGrossHint")}
          />
        </dl>
      </header>

      {/* Una sola barra: período, estado y búsqueda. */}
      <section
        aria-label={t("toolbarLabel")}
        className="mb-4 flex flex-col gap-3 rounded-2xl border border-op-border bg-op-surface p-3"
      >
        {allDates ? (
          // Búsqueda por factura (o «todas las fechas»): el período no
          // aplica; se dice y se ofrece volver.
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-op-bg px-3 py-2.5 text-sm">
            <span className="font-medium">
              {view.q ? t("searchScopeAll", { q: view.q }) : t("allDatesTitle")}
            </span>
            <Link
              href={href({ q: "", allDates: false })}
              prefetch={false}
              scroll={false}
              className="text-terracotta hover:underline"
            >
              {view.q ? t("searchClear") : t("allDatesBack")}
            </Link>
          </div>
        ) : (
          <OrdersPeriodNav
            key={`${view.period.desde}:${view.period.hasta}`}
            view={view}
            today={today}
          />
        )}

        <div className="flex flex-col gap-3 lg:flex-row lg:flex-wrap lg:items-center lg:justify-between">
          <div
            className="mp-seg w-full lg:w-auto"
            role="group"
            aria-label={t("filterStatus")}
          >
            {STATUS_OPTS.map((o) => {
              const active = view.status === o.id;
              return (
                <Link
                  key={o.id}
                  href={href({ status: o.id })}
                  prefetch={false}
                  scroll={false}
                  aria-current={active ? "true" : undefined}
                  data-active={active ? "true" : undefined}
                  className="mp-seg__i !h-auto min-h-[44px] min-w-0 flex-1 basis-0 flex-col !gap-0 !px-1.5 !py-1 justify-center lg:!h-9 lg:min-h-0 lg:flex-none lg:basis-auto lg:flex-row lg:!gap-1.5 lg:!px-3.5"
                >
                  <span className="truncate text-xs lg:text-[13px]">{t(o.labelKey)}</span>
                  <span className="font-mono text-[11px] tabular text-op-muted">
                    {list.counts[o.id]}
                  </span>
                </Link>
              );
            })}
          </div>
          <OrdersSearchForm view={view} today={today} />
        </div>

        <OrdersSourceFilters view={view} today={today} tables={tableOptions} />

        {view.q && !allDates && (
          // Búsqueda por código dentro del período: un clic la amplía.
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-op-muted">
            <span>{t("searchScopePeriod", { q: view.q })}</span>
            <Link
              href={href({ allDates: true })}
              prefetch={false}
              scroll={false}
              className="text-terracotta hover:underline"
            >
              {t("searchAllDates")}
            </Link>
            <Link
              href={href({ q: "" })}
              prefetch={false}
              scroll={false}
              className="text-terracotta hover:underline"
            >
              {t("searchClear")}
            </Link>
          </p>
        )}
      </section>

      <section id={LIST_ID} aria-label={t("title")} className="scroll-mt-4">
        {rows.length === 0 ? (
          <EmptyState
            title={
              view.q
                ? t("emptySearch", { q: view.q })
                : filtered
                  ? t("empty")
                  : singleDay && view.period.desde === today
                    ? t("emptyToday")
                    : t("emptyPeriod")
            }
            actions={[
              ...(view.q && !allDates ? [{ href: href({ allDates: true }), label: t("searchAllDates") }] : []),
              ...(view.status !== "all" ? [{ href: href({ status: "all" }), label: t("showAll") }] : []),
              ...(view.source !== "all" || view.tableId ? [{ href: href({ source: "all", tableId: "" }), label: t("sourceClear") }] : []),
              ...(view.credit ? [{ href: href({ credit: false }), label: t("creditFilterClear") }] : []),
              ...(!filtered && !allDates && !periodIncludes(view.period, today)
                ? [{ href: href({ period: { desde: today, hasta: today } }), label: t("backToToday") }]
                : []),
            ]}
          />
        ) : (
          <OrdersListRows rows={rows} counterMode={counterMode} />
        )}
      </section>

      {list.summary.count > 0 && (
        <nav
          aria-label={t("pagination")}
          className="mt-4 flex flex-wrap items-center justify-between gap-3"
        >
          <span className="text-sm text-op-muted tabular">
            {t("pageShowing", { from: shownFrom, to: shownTo, total: list.summary.count })}
          </span>
          {list.pageCount > 1 && (
            <div className="flex items-center gap-2">
              <PageLink href={list.page > 1 ? `${href({ page: list.page - 1 })}#${LIST_ID}` : null}>
                {t("pagePrev")}
              </PageLink>
              <span className="px-1 text-xs text-op-muted tabular">
                {t("pageOf", { page: list.page, pages: list.pageCount })}
              </span>
              <PageLink href={list.page < list.pageCount ? `${href({ page: list.page + 1 })}#${LIST_ID}` : null}>
                {t("pageNext")}
              </PageLink>
            </div>
          )}
        </nav>
      )}
    </div>
  );
}

function SummaryStat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 px-3 py-2.5 sm:px-5">
      <dt className="truncate font-mono text-[9px] uppercase tracking-[0.14em] text-op-muted">
        {label}
      </dt>
      <dd className="mt-0.5 truncate font-mono text-base font-medium tabular sm:text-lg">{value}</dd>
      {hint && <dd className="truncate text-[10px] text-op-muted">{hint}</dd>}
    </div>
  );
}

/** «Anterior» / «Siguiente»; sin destino, apagado (no es un enlace). */
function PageLink({ href, children }: { href: string | null; children: React.ReactNode }) {
  const cls = "mp-btn mp-btn--secondary mp-btn--sm";
  return href ? (
    <Link href={href} prefetch={false} className={cls}>
      {children}
    </Link>
  ) : (
    <span aria-disabled="true" className={`${cls} pointer-events-none opacity-40`}>
      {children}
    </span>
  );
}

function EmptyState({
  title,
  actions,
}: {
  title: string;
  actions: { href: string; label: string }[];
}) {
  return (
    <div className="rounded-2xl border border-dashed border-op-border bg-op-surface px-6 py-12 text-center">
      <svg
        className="mx-auto mb-3 text-op-muted"
        width="28"
        height="28"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M6 3h9l3 3v15H6z" />
        <path d="M9 9h6M9 13h6M9 17h3" />
      </svg>
      <p className="text-sm text-op-muted">{title}</p>
      {actions.length > 0 && (
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {actions.map((a) => (
            <Link
              key={a.href}
              href={a.href}
              prefetch={false}
              scroll={false}
              className="mp-btn mp-btn--secondary mp-btn--sm"
            >
              {a.label}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function statusMeta(s: string, t: (key: string) => string) {
  switch (s) {
    case "open":
      return { label: t("pillOpen"), tint: "bg-paper text-op-muted" };
    case "placed":
      return { label: t("pillPlaced"), tint: "bg-[#C98A2E]/20 text-[#8F6828]" };
    case "in_kitchen":
      return { label: t("pillInKitchen"), tint: "bg-[#C98A2E]/20 text-[#8F6828]" };
    case "ready":
      return { label: t("pillReady"), tint: "bg-[#2E6B4C]/15 text-[#1E5339]" };
    case "served":
      return { label: t("pillServed"), tint: "bg-[#2E6B4C]/15 text-[#1E5339]" };
    case "paying":
      return { label: t("pillPaying"), tint: "bg-ink/10 text-ink" };
    case "paid":
      return { label: t("pillPaid"), tint: "bg-[#2E6B4C]/15 text-[#1E5339]" };
    case "cancelled":
      return { label: t("pillCancelled"), tint: "bg-danger/15 text-danger" };
    default:
      return { label: s, tint: "bg-paper text-op-muted" };
  }
}
