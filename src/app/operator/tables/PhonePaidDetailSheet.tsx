"use client";

import { displayOrderCode } from "@/lib/orderCode";
import { fmtCOPauto, formatDate } from "@/lib/format";
import { isLocale, type Locale } from "@/i18n/config";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";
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

export function PhonePaidDetailSheet({
  tableId,
  orderId,
  onClose,
  tableLabel,
}: {
  tableId: string;
  orderId: string;
  onClose: () => void;
  tableLabel: string;
}) {
  const tTables = useTranslations("opTables");
  const tOrders = useTranslations("opOrders");
  const rawLocale = useLocale();
  const locale: Locale = isLocale(rawLocale) ? rawLocale : "es";
  const titleId = useId();
  const [detail, setDetail] = useState<RecentPaidOrderDetail | null>(null);
  const [error, setError] = useState<SheetError>(null);
  const [loading, setLoading] = useState(true);

  const panelRef = useDialogFocus<HTMLDivElement>(true);

  const fmtWhen = (iso: string) =>
    formatDate(iso, { locale, dateStyle: "short", timeStyle: "short" });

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
  }, [tableId, orderId]);

  const showGuestGroups =
    detail != null && detail.guestGroups.length > 1;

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
        className={
          scrollDialogShell +
          " w-full max-h-[92dvh] rounded-t-3xl border border-op-border bg-op-surface md:max-w-md md:rounded-3xl"
        }
        onClick={(e) => e.stopPropagation()}
        onKeyDown={trapTabWithin}
      >
        <div className={scrollDialogStickyHeaderOp}>
          <div>
            <div className="font-mono text-[10px] uppercase tracking-[0.15em] text-op-muted">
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
            <p className="text-sm text-danger" role="alert">
              {tTables("phonePaidDetailError")}
            </p>
          )}
          {!loading && error === "gone" && (
            <p className="text-sm text-op-muted" role="status">
              {tTables("phonePaidDetailGone")}
            </p>
          )}
          {detail && (
            <div className="space-y-5">
              <section>
                <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-op-muted mb-2">
                  {tTables("phonePaidDetailItems")}
                </div>
                {detail.lines.length === 0 ? (
                  <p className="text-sm text-op-muted">
                    {tTables("phonePaidDetailNoItems")}
                  </p>
                ) : showGuestGroups ? (
                  <ul className="space-y-3">
                    {detail.guestGroups.map((g) => (
                      <li
                        key={g.name}
                        className="rounded-xl border border-op-border bg-op-bg/50 p-3"
                      >
                        <div className="flex justify-between gap-2 text-sm font-medium">
                          <span>{g.name}</span>
                          <span className="font-mono tabular text-op-muted">
                            {fmtCOPauto(g.subtotalCents)}
                          </span>
                        </div>
                        <ul className="mt-2 divide-y divide-op-border">
                          {g.items.map((li) => (
                            <li
                              key={li.id}
                              className="flex justify-between gap-2 py-1.5 text-sm"
                            >
                              <span>
                                {li.qty}
                                {"× "}
                                {li.name}
                              </span>
                              <span className="font-mono tabular text-op-muted shrink-0">
                                {fmtCOPauto(li.priceCents * li.qty)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <ul className="divide-y divide-op-border rounded-xl border border-op-border overflow-hidden">
                    {detail.lines.map((li) => (
                      <li
                        key={li.id}
                        className="flex justify-between gap-2 px-3 py-2 text-sm bg-op-bg/30"
                      >
                        <span>
                          {li.qty}
                          {"× "}
                          {li.name}
                        </span>
                        <span className="font-mono tabular text-op-muted shrink-0">
                          {fmtCOPauto(li.priceCents * li.qty)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="rounded-xl border border-op-border divide-y divide-op-border text-sm">
                {detail.discountCents > 0 && (
                  <div className="flex justify-between px-3 py-2">
                    <span className="text-op-muted">{tTables("phonePaidDetailDiscount")}</span>
                    <span className="font-mono tabular text-[#1E5339]">
                      {"−"}
                      {fmtCOPauto(detail.discountCents)}
                    </span>
                  </div>
                )}
                {detail.taxCents > 0 && (
                  <div className="flex justify-between px-3 py-2">
                    <span className="text-op-muted">{tTables("phonePaidDetailTax")}</span>
                    <span className="font-mono tabular">
                      {fmtCOPauto(detail.taxCents)}
                    </span>
                  </div>
                )}
                {detail.tipCents > 0 && (
                  <div className="flex justify-between px-3 py-2">
                    <span className="text-op-muted">{tTables("phonePaidDetailTip")}</span>
                    <span className="font-mono tabular">
                      {fmtCOPauto(detail.tipCents)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between px-3 py-2 font-medium">
                  <span>{tTables("phonePaidDetailTotal")}</span>
                  <span className="font-mono tabular">
                    {fmtCOPauto(detail.totalCents)}
                  </span>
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
                        <div className="font-medium">
                          {paymentMethodLabel(p.method, tOrders)}
                          {p.splitOfCount != null && p.splitOfCount > 1 ? (
                            <span className="text-op-muted text-xs font-normal">
                              <span aria-hidden>{" · "}</span>
                              {tOrders("splitOf", { count: p.splitOfCount })}
                            </span>
                          ) : null}
                          {p.fromPhone && (
                            <span className="ml-1.5 inline-flex rounded-full bg-ok/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#1E5339]">
                              {tTables("phonePaidDetailFromPhone")}
                            </span>
                          )}
                        </div>
                        <span className="font-mono tabular">
                          {fmtCOPauto(p.amountCents)}
                        </span>
                      </div>
                      <div className="text-[11px] text-op-muted mt-1">
                        {fmtWhen(p.settledAt ?? p.createdAt)}
                        {p.tipCents > 0 && (
                          <>
                            <span aria-hidden>{" · "}</span>
                            {tTables("phonePaidDetailTipInline", {
                              amount: fmtCOPauto(p.tipCents),
                            })}
                          </>
                        )}
                      </div>
                      {p.paidByLabel && (
                        <div className="text-[11px] mt-0.5">
                          {tTables("phonePaidDetailPaidBy", { name: p.paidByLabel })}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function PhonePaidDetailTrigger({
  tableId,
  orderId,
  tableLabel,
  className,
  variant = "op",
}: {
  tableId: string;
  orderId: string;
  tableLabel: string;
  className?: string;
  variant?: "op" | "terminal";
}) {
  const t = useTranslations("opTables");
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hint = t("viewPhonePaidDetail");

  const baseBtn =
    "z-10 inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg border transition-colors " +
    (variant === "terminal"
      ? "border-bone/30 bg-ink/90 text-bone hover:bg-ink hover:border-bone/50"
      : "border-op-border/80 bg-op-surface/95 text-op-text shadow-sm hover:border-op-text/30");

  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={(className ? className + " " : "") + baseBtn}
        aria-label={hint}
        title={hint}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <Icon name="orders" width={18} height={18} />
      </button>
      {open && (
        <PhonePaidDetailSheet
          tableId={tableId}
          orderId={orderId}
          tableLabel={tableLabel}
          onClose={close}
        />
      )}
    </>
  );
}