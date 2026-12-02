"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { fmtCOP } from "@/lib/format";
import { ManualInvoiceSendButton } from "@/components/manualInvoice/ManualInvoiceSend";
import type { ManualInvoiceSendInfo } from "@/components/manualInvoice/types";
import { OrderInvoiceMenu } from "./OrderInvoiceMenu";

type OrderRow = {
  id: string;
  matched: boolean;
  code: string;
  shortCode: string;
  when: { day: string | null; time: string };
  place: string;
  items: number;
  totalCents: number;
  statusChip: { label: string; tint: string };
  creditBadge: ReactNode;
  invoice: { id: string; number: string; dian: string | null; dianDocumentId: string | null } | null;
  send: ManualInvoiceSendInfo | null;
  editHref: string | null;
};

/**
 * Columnas de la fila de escritorio (lg+): fecha · mesa · código · ítems ·
 * estado · total · factura · ⋯. Entre 1024 y 1279 px (con el menú lateral
 * abierto quedan ~730 px) la columna de ítems se esconde.
 */
const ROW_GRID =
  "lg:grid lg:items-center lg:gap-x-2 xl:gap-x-3 " +
  "lg:grid-cols-[8.75rem_minmax(4rem,1fr)_5rem_5.75rem_6.25rem_minmax(5.5rem,1fr)_2rem] " +
  "xl:grid-cols-[9.5rem_minmax(6rem,1fr)_6rem_3rem_6.5rem_7.5rem_minmax(10rem,1.4fr)_2rem]";

// Send the row values once. Desktop and mobile share the same data on navigation.
export function OrdersListRows({ rows, counterMode }: { rows: OrderRow[]; counterMode: boolean }) {
  const t = useTranslations("opOrders");
  const tManual = useTranslations("manualInvoices");
  return (
    <ul className="flex flex-col gap-2 lg:gap-0 lg:rounded-2xl lg:border lg:border-op-border lg:bg-op-surface">
      {/* Encabezado de columnas (sólo escritorio). */}
      <li
        aria-hidden
        className={
          "hidden px-4 py-2.5 font-mono text-[10px] uppercase tracking-[0.14em] text-op-muted lg:rounded-t-2xl lg:bg-op-bg " +
          ROW_GRID
        }
      >
        <span>{t("colDate")}</span>
        <span>{counterMode ? t("colChannel") : t("colTable")}</span>
        <span>{t("colCode")}</span>
        <span className="hidden text-right xl:block">{t("colItems")}</span>
        <span>{t("colStatus")}</span>
        <span className="text-right">{t("colTotal")}</span>
        <span>{t("colInvoice")}</span>
        <span />
      </li>
      {rows.map((r) => {
        // El enlace cubre toda la fila/tarjeta: tocarla abre la orden.
        // El menú de la factura queda por encima (z-10).
        const open = (
          <Link
            href={`/operator/orders/${r.id}`}
            prefetch={false}
            title={r.shortCode}
            aria-label={t("openOrder", { code: r.code })}
            className="font-mono after:absolute after:inset-0 after:rounded-2xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-terracotta lg:after:rounded-none"
          >
            {r.code}
          </Link>
        );
        const menu = r.invoice && (
          <OrderInvoiceMenu
            orderId={r.id}
            invoiceId={r.invoice.id}
            dianDocumentId={r.invoice.dianDocumentId}
            number={r.invoice.number}
          />
        );
        const when = (
          <>
            {r.when.day && <span>{r.when.day}{" · "}</span>}
            <span className="tabular">{r.when.time}</span>
          </>
        );
        return (
          <li
            key={r.id}
            className={
              "relative rounded-2xl border bg-op-surface transition-colors hover:bg-op-bg/60 lg:rounded-none lg:border-0 lg:border-t lg:border-op-border lg:last:rounded-b-2xl " +
              (r.matched ? "border-terracotta/40 lg:bg-terracotta/5" : "border-op-border lg:bg-transparent")
            }
          >
            {/* Escritorio: una línea, en columnas. */}
            <div className={"hidden min-h-12 px-4 py-1.5 text-sm " + ROW_GRID}>
              <span className="truncate text-[13px] text-op-muted">{when}</span>
              <span className="truncate">{r.place}</span>
              <span>{open}</span>
              <span className="hidden text-right tabular xl:block">{r.items}</span>
              <span className="flex min-w-0 flex-col items-start gap-0.5">
                <StatusPill {...r.statusChip} />
                {r.creditBadge}
              </span>
              <span className="text-right font-mono tabular">{fmtCOP(r.totalCents)}</span>
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                {r.invoice ? (
                  <InvoiceChip number={r.invoice.number} dian={r.invoice.dian} t={t} />
                ) : (
                  <span className="text-op-muted">{"—"}</span>
                )}
                {r.editHref && (
                  // Carga completa (no navegación del cliente): la ficha
                  // abre al cargar con `?open=` (ver ManualInvoicesBoard).
                  <a
                    href={r.editHref}
                    className="relative z-10 inline-flex h-8 items-center rounded-full border border-op-border px-3 text-xs font-medium hover:bg-op-bg"
                  >
                    {tManual("rowEdit")}
                  </a>
                )}
                {r.send && <ManualInvoiceSendButton info={r.send} />}
              </span>
              <span className="flex justify-end">{menu}</span>
            </div>

            {/* Celular: tarjeta de 2 líneas (3 con factura). */}
            <div className="px-4 py-3 lg:hidden">
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate text-sm font-medium">{r.place}</span>
                <span className="shrink-0 font-mono text-sm font-medium tabular">
                  {fmtCOP(r.totalCents)}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-3">
                <span className="min-w-0 truncate text-[12px] text-op-muted">
                  <span className="text-sm text-op-text">{open}</span>
                  {" · "}
                  {when}
                  {" · "}
                  {t("itemsCount", { count: r.items })}
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {r.creditBadge}
                  <StatusPill {...r.statusChip} />
                </span>
              </div>
              {r.invoice && (
                <div className="mt-2 flex items-center justify-between gap-3">
                  <InvoiceChip number={r.invoice.number} dian={r.invoice.dian} t={t} />
                  {menu}
                </div>
              )}
              {(r.send || r.editHref) && (
                <div className="mt-2 flex flex-wrap justify-end gap-2">
                  {r.editHref && (
                    <a
                      href={r.editHref}
                      className="relative z-10 inline-flex h-8 items-center rounded-full border border-op-border px-3 text-xs font-medium hover:bg-op-bg"
                    >
                      {tManual("rowEdit")}
                    </a>
                  )}
                  {r.send && <ManualInvoiceSendButton info={r.send} />}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Número de la factura de la cuenta y, con facturación electrónica, en qué
 * va ante la DIAN (punto de color + texto: el color solo no basta).
 */
function InvoiceChip({ number, dian, t }: { number: string; dian: string | null; t: (key: string) => string }) {
  const state =
    dian === "accepted"
      ? { label: t("dianAccepted"), dot: "bg-[#2E6B4C]" }
      : dian === "rejected"
        ? { label: t("dianRejected"), dot: "bg-danger" }
        : dian
          ? { label: t("dianPending"), dot: "bg-[#C98A2E]" }
          : null;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 truncate rounded-md border border-op-border bg-op-bg px-2 py-0.5 text-[11px]">
      <span className="font-mono">{number}</span>
      {state && (
        <>
          <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${state.dot}`} />
          <span className="truncate text-op-muted">{state.label}</span>
        </>
      )}
    </span>
  );
}

function StatusPill({ label, tint }: { label: string; tint: string }) {
  return (
    <span className={"px-2 h-5 inline-flex items-center rounded-full text-[10px] font-medium whitespace-nowrap " + tint}>
      {label}
    </span>
  );
}
