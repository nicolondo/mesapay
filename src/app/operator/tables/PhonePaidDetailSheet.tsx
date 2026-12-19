"use client";

import { displayOrderCode } from "@/lib/orderCode";
import { formatDate, formatMoney } from "@/lib/format";
import { isLocale, type Locale } from "@/i18n/config";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  scrollDialogBodyScroll,
  scrollDialogScrollPadOp,
  scrollDialogShell,
  scrollDialogStickyHeaderOp,
} from "@/components/ui/scrollDialogStickyHeader";
import type { RecentPaidOrderDetail } from "@/lib/tables/recentPaidOrderDetail";
import { trapTabWithin, useDialogFocus } from "@/components/ui/focusTrap";
import { Icon } from "@/components/ui/Icon";

function paymentMethodLabel(m: string, t: (key: string) => string): string {
  switch (m) {
    case "demo_card":
      return t("mDemoCard");
    case "cash":
    case "demo_cash":
      return t("mCash");
    case "wompi_card":
      return t("mWompiCard");
    case "wompi_pse":
      return t("mWompiPse");
    case "wompi_nequi":
      return t("mWompiNequi");
    case "kushki_apple_pay":
      return t("mApplePay");
    case "kushki_google_pay":
      return t("mGooglePay");
    case "kushki_card":
      return t("mKushkiCard");
    case "kushki_card_terminal":
      return t("mKushkiTerminal");
    case "external_terminal":
      return t("mExternalTerminal");
    case "kushki_pse":
      return t("mKushkiPse");
    case "kushki_bre_b":
      return t("mKushkiBreB");
    case "reservation_deposit":
      return t("mReservationDeposit");
    case "voucher":
      return t("mVoucher");
    case "customer_credit":
      return t("mCustomerCredit");
    default:
      return m;
  }
}

type SheetError = "load" | "gone" | null;

/** Qué hoja está abierta. Vive en la grilla, no en la tarjeta. */
export type PhonePaidDetailTarget = {
  tableId: string;
  orderId: string;
  tableLabel: string;
};

/** Marca de los botones «ver qué pagó», para devolverles el foco. */
const TRIGGER_ATTR = "data-phone-paid-detail";

/**
 * Hoja «Detalle del pago» de una mesa recién pagada desde el celular.
 *
 * Fija sus propios colores de operador (`bg-op-surface text-op-text`): se
 * monta también en la terminal, cuya pantalla es oscura (`text-bone`), y
 * antes heredaba ese texto claro sobre el fondo blanco de la hoja.
 */
export function PhonePaidDetailSheet({
  tableId,
  orderId,
  onClose,
  tableLabel,
}: PhonePaidDetailTarget & { onClose: () => void }) {
  const tTables = useTranslations("opTables");
  const rawLocale = useLocale();
  const locale: Locale = isLocale(rawLocale) ? rawLocale : "es";
  const titleId = useId();
  const [detail, setDetail] = useState<RecentPaidOrderDetail | null>(null);
  const [error, setError] = useState<SheetError>(null);
  const [loading, setLoading] = useState(true);
  // Cada «Reintentar» vuelve a pedir el detalle.
  const [attempt, setAttempt] = useState(0);

  const panelRef = useDialogFocus<HTMLDivElement>(true);


  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      setDetail(null);
      try {
        const qs = new URLSearchParams({ orderId });
        const res = await fetch(
          `/api/operator/tables/${encodeURIComponent(tableId)}/recent-payment?${qs}`,
          { cache: "no-store" },
        );
        if (res.status === 404) {
          if (!cancelled) setError("gone");
          return;
        }
        if (!res.ok) {
          if (!cancelled) setError("load");
          return;
        }
        const data = (await res.json()) as RecentPaidOrderDetail;
        if (!cancelled) setDetail(data);
      } catch {
        if (!cancelled) setError("load");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tableId, orderId, attempt]);


  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-ink/40 p-0 md:items-center md:p-6"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="phone-paid-detail"
        className={
          scrollDialogShell +
          " w-full max-h-[92dvh] rounded-t-3xl border border-op-border bg-op-surface text-op-text md:max-w-md md:rounded-3xl"
        }
        onClick={(e) => e.stopPropagation()}
        onKeyDown={trapTabWithin}
      >
        <div className={scrollDialogStickyHeaderOp}>
          <div className="min-w-0">
            <div className="font-mono text-[10px] uppercase tracking-[0.15em] text-op-muted break-words">
              {tableLabel}
            </div>
            <h2 id={titleId} className="mt-1 font-display text-2xl">
              {tTables("phonePaidDetailTitle")}
            </h2>
            {detail && (
              <div
                className="font-mono text-xs text-op-muted mt-0.5"
                title={detail.shortCode}
              >
                {displayOrderCode(detail.shortCode)}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 -my-3 -mr-3 inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-op-muted"
            aria-label={tTables("close")}
          >
            {"✕"}
          </button>
        </div>

        <div className={scrollDialogBodyScroll + " " + scrollDialogScrollPadOp}>
          {loading && (
            <p className="text-sm text-op-muted" role="status">
              {tTables("phonePaidDetailLoading")}
            </p>
          )}
          {!loading && error === "load" && (
            <div className="space-y-3" role="alert">
              <p className="text-sm text-danger">{tTables("phonePaidDetailError")}</p>
              <button
                type="button"
                onClick={() => setAttempt((n) => n + 1)}
                className="inline-flex min-h-[44px] items-center rounded-full border border-op-border px-4 text-sm font-medium text-op-text hover:bg-op-bg"
              >
                {tTables("phonePaidDetailRetry")}
              </button>
            </div>
          )}
          {!loading && error === "gone" && (
            <p className="text-sm text-op-muted" role="status">
              {tTables("phonePaidDetailGone")}
            </p>
          )}
          {detail && <PhonePaidDetailContent detail={detail} locale={locale} />}
        </div>
      </div>
    </div>
  );
}

/**
 * Cuerpo de la hoja con el detalle ya cargado. Moneda del país del comercio
 * (`detail.currency`), idioma del usuario.
 */
export function PhonePaidDetailContent({
  detail,
  locale,
}: {
  detail: RecentPaidOrderDetail;
  locale: Locale;
}) {
  const tTables = useTranslations("opTables");
  const tOrders = useTranslations("opOrders");
  const money = (cents: number) =>
    formatMoney(cents, { currency: detail.currency, locale, fractionDigits: "auto" });
  const fmtWhen = (iso: string) =>
    formatDate(iso, { locale, dateStyle: "short", timeStyle: "short" });
  const groups = detail.guestGroups;
  const lines = detail.lines;
  return (
    <div className="space-y-5">
      <section>
        <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-op-muted mb-2">
          {tTables("phonePaidDetailItems")}
        </div>
        {groups.length === 0 && lines.length === 0 ? (
          <p className="text-sm text-op-muted">
            {tTables("phonePaidDetailNoItems")}
          </p>
        ) : groups.length > 0 ? (
          <ul className="space-y-3">
            {groups.map((g) => (
              <li
                key={g.name}
                className="rounded-xl border border-op-border bg-op-bg p-3"
              >
                <div className="flex justify-between gap-2 text-sm font-medium">
                  <span className="min-w-0 break-words">{g.name}</span>
                  <span className="font-mono tabular text-op-muted shrink-0">
                    {money(g.subtotalCents)}
                  </span>
                </div>
                <ul className="mt-2 divide-y divide-op-border">
                  {g.items.map((li) => (
                    <li
                      key={li.id}
                      className="flex justify-between gap-2 py-1.5 text-sm"
                    >
                      <span className="min-w-0 break-words">
                        {li.qty}
                        {"× "}
                        {li.name}
                      </span>
                      <span className="font-mono tabular text-op-muted shrink-0">
                        {money(li.priceCents * li.qty)}
                      </span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="divide-y divide-op-border rounded-xl border border-op-border overflow-hidden">
            {lines.map((li) => (
              <li
                key={li.id}
                className="flex justify-between gap-2 px-3 py-2 text-sm bg-op-bg"
              >
                <span className="min-w-0 break-words">
                  {li.qty}
                  {"× "}
                  {li.name}
                </span>
                <span className="font-mono tabular text-op-muted shrink-0">
                  {money(li.priceCents * li.qty)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-xl border border-op-border divide-y divide-op-border text-sm">
        {detail.discountCents > 0 && (
          <>
            <div className="flex justify-between px-3 py-2">
              <span className="text-op-muted">{tTables("phonePaidDetailSubtotal")}</span>
              <span className="font-mono tabular">{money(detail.grossSubtotalCents)}</span>
            </div>
            <div className="flex justify-between px-3 py-2">
              <span className="text-op-muted">{tTables("phonePaidDetailDiscount")}</span>
              <span className="font-mono tabular">
                {"−"}
                {money(detail.discountCents)}
              </span>
            </div>
          </>
        )}
        {detail.taxCents > 0 && (
          <div className="flex justify-between px-3 py-2">
            <span className="text-op-muted">{tTables("phonePaidDetailTax")}</span>
            <span className="font-mono tabular">{money(detail.taxCents)}</span>
          </div>
        )}
        {detail.tipCents > 0 && (
          <div className="flex justify-between px-3 py-2">
            <span className="text-op-muted">{tTables("phonePaidDetailTip")}</span>
            <span className="font-mono tabular">{money(detail.tipCents)}</span>
          </div>
        )}
        <div className="flex justify-between px-3 py-2 font-medium">
          <span>{tTables("phonePaidDetailTotal")}</span>
          <span className="font-mono tabular">{money(detail.totalCents)}</span>
        </div>
        {detail.invoiceNumber && (
          <div className="flex justify-between px-3 py-2 text-op-muted">
            <span>{tTables("phonePaidDetailInvoice")}</span>
            <span className="font-mono">{detail.invoiceNumber}</span>
          </div>
        )}
      </section>

      <section>
        <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-op-muted mb-2">
          {tTables("phonePaidDetailPayments")}
        </div>
        <ul className="space-y-2">
          {detail.payments.map((p) => (
            <li
              key={p.id}
              className="rounded-xl border border-op-border p-3 text-sm"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <div className="font-medium min-w-0">
                  {paymentMethodLabel(p.method, tOrders)}
                  {p.splitOfCount != null && p.splitOfCount > 1 ? (
                    <span className="text-op-muted text-xs font-normal">
                      <span aria-hidden>{" · "}</span>
                      {tOrders("splitOf", { count: p.splitOfCount })}
                    </span>
                  ) : null}
                  {p.fromPhone && (
                    <span className="ml-1.5 inline-flex rounded-full border border-op-border bg-op-bg px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-op-text">
                      {tTables("phonePaidDetailFromPhone")}
                    </span>
                  )}
                </div>
                <span className="font-mono tabular">{money(p.amountCents)}</span>
              </div>
              <div className="text-[11px] text-op-muted mt-1">
                {fmtWhen(p.at)}
                {p.tipCents > 0 && (
                  <>
                    <span aria-hidden>{" · "}</span>
                    {tTables("phonePaidDetailTipInline", { amount: money(p.tipCents) })}
                  </>
                )}
                {p.refundedCents > 0 && (
                  <>
                    <span aria-hidden>{" · "}</span>
                    {tTables("phonePaidDetailRefunded", { amount: money(p.refundedCents) })}
                  </>
                )}
              </div>
              {p.who && (
                <div className="text-[11px] mt-0.5 break-words">
                  {p.who.kind === "collector"
                    ? tTables("phonePaidDetailCollectedBy", { name: p.who.name })
                    : tTables("phonePaidDetailPaidBy", { name: p.who.name })}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/**
 * Botón «ver qué pagó» de la tarjeta. No guarda estado: avisa a la grilla,
 * que monta UNA hoja fuera de las listas (así no se cierra cuando la tarjeta
 * cambia de sección, se reordena o desaparece al vencer el resalte).
 * 44 × 44 px de área táctil.
 */
export function PhonePaidDetailButton({
  tableId,
  className,
  variant = "op",
  onOpen,
}: {
  tableId: string;
  className?: string;
  variant?: "op" | "terminal";
  onOpen: (opener: HTMLElement) => void;
}) {
  const t = useTranslations("opTables");
  const hint = t("viewPhonePaidDetail");
  const tone =
    variant === "terminal"
      ? "border-bone/40 bg-ink text-bone hover:border-bone/70"
      : "border-op-border bg-op-surface text-op-text shadow-sm hover:border-op-text/30";
  return (
    <button
      type="button"
      {...{ [TRIGGER_ATTR]: tableId }}
      className={
        (className ? className + " " : "") +
        "z-10 inline-flex h-11 w-11 items-center justify-center rounded-xl border transition-colors " +
        tone
      }
      aria-label={hint}
      title={hint}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen(e.currentTarget);
      }}
    >
      <Icon name="orders" width={18} height={18} />
    </button>
  );
}

/**
 * Estado de la hoja para una grilla: qué está abierta y a dónde vuelve el
 * foco al cerrar (el botón que la abrió o, si esa tarjeta ya no está, otra
 * aparición visible de la misma mesa).
 */
export function usePhonePaidDetail() {
  const [target, setTarget] = useState<PhonePaidDetailTarget | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const open = useCallback((next: PhonePaidDetailTarget, from: HTMLElement) => {
    opener.current = from;
    setTarget(next);
  }, []);
  const close = useCallback(() => {
    const tableId = target?.tableId;
    setTarget(null);
    requestAnimationFrame(() => {
      const visible = (el: HTMLElement | null) =>
        !!el && el.isConnected && el.getClientRects().length > 0;
      const back = visible(opener.current)
        ? opener.current
        : Array.from(
            document.querySelectorAll<HTMLElement>(`[${TRIGGER_ATTR}="${CSS.escape(tableId ?? "")}"]`),
          ).find(visible);
      back?.focus({ preventScroll: true });
      opener.current = null;
    });
  }, [target]);
  const sheet = target ? <PhonePaidDetailSheet {...target} onClose={close} /> : null;
  return { open, sheet };
}
