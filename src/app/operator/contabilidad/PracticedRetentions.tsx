"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ExportMenu } from "@/components/export/ExportMenu";
import { SortableTh, SortHeaderButton } from "@/components/table/SortableTh";
import type { Locale } from "@/i18n/config";
import { entryHref } from "@/lib/erp/reports/auxRows";
import { makeSourceLabel } from "@/lib/erp/reports/labels";
import { monthRangeUtc, type ReportPeriod } from "@/lib/erp/reports/period";
import { practicedKinds, type PracticedKind, type PracticedRow, type PracticedSection } from "@/lib/erp/reports/practicedRetentions";
import { practicedLabels, practicedView, type PracticedSort } from "@/lib/erp/reports/practicedView";
import { formatDate, formatMoney, formatPercent } from "@/lib/format";
import { cycleTableSort } from "@/lib/tableSort";
import styles from "./PracticedRetentions.module.css";

const endpoint = "/api/operator/reports/taxes-detail";
const url = (period: ReportPeriod, kind: PracticedKind | "todas") =>
  endpoint + "?" + new URLSearchParams({ ...period, retencion: kind }).toString();

/** ImpuestosTab se vuelve a montar al cambiar de mes. */
export function MonthlyRetentions({ month, currency }: { month: string; currency: string }) {
  const t = useTranslations("opImpuestosRep");
  const erp = useTranslations("opErp");
  const [sections, setSections] = useState<PracticedSection[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [kind, setKind] = useState<PracticedKind>("retefuente");
  const period = monthRangeUtc(month)!;
  const href = url(period, "todas");
  useEffect(() => {
    const controller = new AbortController();
    fetch(href, { signal: controller.signal })
      .then((res) => res.ok ? res.json() : Promise.reject())
      .then((data) => { if (!controller.signal.aborted) setSections(data.sections); })
      .catch(() => { if (!controller.signal.aborted) setSections([]); });
    return () => controller.abort();
  }, [href, attempt]);
  const section = sections?.find((s) => s.family === kind);
  return (
    <section className="min-w-0 rounded-2xl border border-op-border bg-op-surface" data-conta-wide data-testid="monthly-retentions">
      <header className="flex flex-wrap items-center justify-between gap-2 rounded-t-2xl border-b border-op-border bg-op-bg px-4 py-2">
        <h2 className="font-display text-lg">{t("statRetPracticed")}</h2>
        <div role="group" aria-label={t("statRetPracticed")} className="flex flex-wrap gap-1 text-xs">
          {practicedKinds.map((k) => (
            <button key={k} type="button" className="min-h-11 rounded-lg border border-transparent px-2 hover:underline aria-pressed:border-op-border aria-pressed:bg-op-surface aria-pressed:font-semibold"
              aria-pressed={kind === k} onClick={() => setKind(k)}>{t("taxKind_" + k)}</button>
          ))}
        </div>
      </header>
      {section ? <PracticedRetentions key={kind} section={section} period={period} currency={currency} /> :
        <div className="p-4 text-sm" role="status">{!sections ? erp("loadingEllipsis") : (
          <button type="button" className="mp-btn mp-btn--secondary" onClick={() => { setSections(null); setAttempt(attempt + 1); }}>
            {t("retRetry")}
          </button>
        )}</div>}
    </section>
  );
}

export function PracticedRetentions({ section, period, currency }: {
  section: PracticedSection; period: ReportPeriod; currency: string;
}) {
  const t = useTranslations("opImpuestosRep");
  const rep = useTranslations("opReportes");
  const erp = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const labels = practicedLabels(t, rep, makeSourceLabel(erp));
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<PracticedSort>(null);
  const view = practicedView(section, { search, sort }, locale, labels.concept);
  const href = url(period, section.family) + "&" + new URLSearchParams({
    search, ...(sort && { sort: sort.column, dir: sort.dir }),
  });
  const money = (v: number | null) => v === null ? "—" : formatMoney(v, { currency, locale, fractionDigits: "auto" });
  const heading = t("tile_" + section.family);
  const sortCols = { 0: "date", 1: "supplier", 4: "concept" } as const;
  const controls = (i: keyof typeof sortCols) => ({
    column: sortCols[i], sort, label: labels.headers[i]!,
    onSort: (column: (typeof sortCols)[keyof typeof sortCols]) =>
      setSort((prev) => cycleTableSort(prev, column)),
  });
  const link = "font-medium underline underline-offset-2 hover:text-op-accent";
  function voucher(r: PracticedRow) {
    const entry = entryHref(r.entryId);
    return entry ? <Link prefetch={false} className={link} href={entry}>{labels.voucher(r)}</Link> : labels.voucher(r);
  }
  function day(r: PracticedRow) {
    const date = formatDate(r.dateIso, { locale, timeZone: "UTC", timeStyle: undefined, dateStyle: undefined,
      year: "numeric", month: "2-digit", day: "2-digit" });
    return <time dateTime={r.dateIso.slice(0, 10)}>{date}</time>;
  }
  function documentLink(r: PracticedRow) {
    if (!r.href) return labels.document(r);
    return <>
      {!r.document && <span className="block text-op-muted">{labels.document(r)}</span>}
      <Link prefetch={false} className={link} href={r.href}>
        {r.document ? labels.document(r) : t(r.source === "purchase" ? "retViewPurchase" : "retViewExpense")}
      </Link>
    </>;
  }
  function row(r: PracticedRow) {
    const rate = r.rate === null ? "—" : (r.calculated ? "≈ " : "") +
      formatPercent(r.rate, { locale, minimumFractionDigits: 2, maximumFractionDigits: 4 });
    const cells = [
      day(r),
      r.party || "—", r.nit || "—",
      <div key="document">
        {documentLink(r)}
        <div className="mt-1 text-xs text-op-muted">
          <span className={r.mismatch || r.headerMismatch || r.voided ? "font-medium text-danger" : ""}>{labels.origin(r)}</span>
          <div>{voucher(r)}</div>
        </div>
      </div>,
      <span key="concept">{labels.concept(r)}<span className="block text-xs tabular text-op-muted">{r.accountCode}</span></span>,
      money(r.baseCents), rate,
      <div key="amount" className="tabular">
        <span className="whitespace-nowrap">{money(r.valorCents)}</span>
        {r.adjusted && <span className="mt-1 block text-xs font-medium text-op-muted">{t("retAdjusted")}</span>}
      </div>,
    ];
    return (
      <tr key={r.key} data-row={r.entryId ? "posted" : "pending"} className="border-t border-op-border/60">
        {cells.map((cell, i) => (
          <td key={i} className={(i >= 5 ? "text-right " : "") + (i === 7 ? "font-semibold " : "")}>
            <span className={styles.mobileLabel + " text-xs text-op-muted"}>{labels.headers[i]}</span>
            <div className={i === 0 || i === 2 || i === 5 || i === 6 ? "whitespace-nowrap tabular" : "min-w-0 [overflow-wrap:anywhere]"}>{cell}</div>
          </td>
        ))}
      </tr>
    );
  }

  function movement(r: PracticedRow) {
    const cells = [day(r), r.party || "—", r.nit || "—", labels.movementOrigin(r), voucher(r), money(r.valorCents)];
    return (
      <tr key={r.key} data-row="movement" className="border-t border-op-border/60">
        {cells.map((cell, i) => (
          <td key={i} className={i === 5 ? "text-right font-semibold" : ""}>
            <span className={styles.mobileLabel + " text-xs text-op-muted"}>{labels.movementHeaders[i]}</span>
            <div className={i === 0 || i === 2 || i === 5 ? "whitespace-nowrap tabular" : "min-w-0 [overflow-wrap:anywhere]"}>{cell}</div>
          </td>
        ))}
      </tr>
    );
  }

  function summary(label: string, value: typeof view.total, total = false) {
    return (
      <tr key={label} className={total ? "border-t border-op-border bg-op-bg font-bold" : "border-t border-op-border/60 font-medium"}>
        <th scope="row" colSpan={5} className="text-left [overflow-wrap:anywhere]">{label}</th>
        <td className="text-right"><span className={styles.mobileLabel}>{t("colBase")}</span><span className="whitespace-nowrap tabular">{money(value.baseCents)}</span></td>
        <td className={styles.spacer} />
        <td className="text-right"><span className={styles.mobileLabel}>{t("retAmount")}</span><span className="whitespace-nowrap tabular">{money(value.valorCents)}</span></td>
      </tr>
    );
  }
  const { empty } = view;
  return (
    <section aria-label={heading} data-testid={"retentions-" + section.family} className={styles.root + " min-w-0 p-3 sm:p-4"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold">{heading}</h3>
        {!empty && <div className="flex min-w-0 flex-wrap items-center gap-2 no-print">
          <input type="search" maxLength={150} className="min-h-11 w-52 min-w-0 max-w-full grow rounded-lg border border-op-border bg-op-bg px-3 text-base sm:text-sm"
            value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t("retSearch")} placeholder={t("retSearch")} />
          <ExportMenu href={href} />
        </div>}
      </div>
      {empty ? <p className="mt-2 text-sm text-op-muted">{t("retEmpty")}</p> : (
        <>
          <dl aria-label={t("retReconcile")} className="my-3 flex flex-wrap gap-x-3 gap-y-3 rounded-xl border border-op-border bg-op-bg/60 px-3 py-3">
            {Object.entries(view.comparison).map(([k, v]) => (
              <div key={k} className={"flex flex-[1_1_8rem] flex-col justify-between " + ((k === "retDocDiff" && v !== 0) || k === "retUnresolved" ? "text-danger" : "")}>
                <dt className="text-xs text-balance">{t(k)}</dt>
                <dd data-amount={k} className="mt-0.5 whitespace-nowrap text-sm font-semibold tabular">{money(v)}</dd>
              </div>
            ))}
          </dl>
          {view.notes.map((key) => <p key={key} className={"my-1 text-xs " + (key === "retDifferenceHint" || key === "retUnresolvedHint" ? "text-danger" : "text-op-muted")}>{t(key)}</p>)}
          <div className={styles.sort + " no-print"} role="group" aria-label={t("retSort")}>
            {([0, 1, 4] as const).map((i) => <SortHeaderButton key={i} {...controls(i)} variant="chip" className="font-sans! normal-case! tracking-normal! text-xs!" />)}
          </div>
          <div aria-live="polite" className="text-sm">
            {view.filtered && <p className="my-2">{view.count ? t("retResults", { count: view.count }) : t("retNoResults")}</p>}
            {view.movements.length > 0 && !view.rows.length && !view.pending.length &&
              <p className="my-2 text-op-muted">{t(view.filtered ? "retNoMatchingHeld" : "retEmpty")}</p>}
          </div>
          {(view.rows.length > 0 || view.pending.length > 0) && (
            <table className={styles.table + " " + styles.retained + " w-full text-left text-[13px]"} aria-label={heading}>
              <thead className="text-[11px] font-semibold uppercase text-op-muted">
                <tr>{labels.headers.slice(0, 8).map((title, i) => i === 0 || i === 1 || i === 4
                  ? <SortableTh key={i} {...controls(i)} />
                  : <th key={i} scope="col" className={i >= 5 ? "text-right" : ""}>{title}</th>)}</tr>
              </thead>
              <tbody>{view.rows.map(row)}</tbody>
              <tbody>
                {view.subtotals.map((sub) => summary(t("retSubtotal") + " · " + sub.label, sub))}
                {summary(t(view.filtered ? "retFiltered" : "retTotal"), view.total, true)}
              </tbody>
              {view.pending.length > 0 && (
                <tbody>
                  <tr><th colSpan={8} scope="rowgroup" className="text-left text-danger">{t("retPending")}</th></tr>
                  {view.pending.map(row)}
                </tbody>
              )}
            </table>
          )}
          {view.movements.length > 0 && (
            <section className="mt-6 border-t-2 border-op-border pt-4" data-testid="other-movements">
              <h4 className="mb-2 text-base font-semibold">{t("retMovements")}</h4>
              <table className={styles.table + " w-full text-left text-[13px]"} aria-label={t("retMovements")}>
                <thead className="text-[11px] font-semibold uppercase text-op-muted">
                  <tr>{labels.movementHeaders.map((title, i) =>
                    <th key={i} scope="col" className={i === 5 ? "text-right" : ""}>{title}</th>)}</tr>
                </thead>
                <tbody>{view.movements.map(movement)}</tbody>
                <tfoot>
                  <tr className="border-t border-op-border bg-op-bg font-bold">
                    <th scope="row" colSpan={5} className="text-left">{t(view.filtered ? "retOtherFiltered" : "retOtherTotal")}</th>
                    <td className="text-right"><span className={styles.mobileLabel}>{t("colValue")}</span><span className="whitespace-nowrap tabular">{money(view.movementTotal)}</span></td>
                  </tr>
                </tfoot>
              </table>
            </section>
          )}
        </>
      )}
    </section>
  );
}
