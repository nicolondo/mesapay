import Link from "next/link";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { expenseHref } from "@/lib/erp/expenseTax";
import { LEGACY_EXPENSE_MAX_CENTS } from "@/lib/erp/largeAmounts";
import { formatMoney } from "@/lib/format";
import {
  buildStatement,
  NO_SUPPLIER_ID,
  type CarteraDocSource,
  type CarteraKind,
  type StatementEntry,
} from "@/lib/erp/reports/cartera";
import { loadPartnerMovements } from "@/lib/erp/reports/carteraQueries";
import { loadCreditCrossNotes, loadSupplierCreditBalances, type CrossLabel } from "@/lib/erp/reports/supplierCreditCartera";
import { creditNoteListHref } from "@/lib/erp/supplierCreditNoteList";
import { carteraStatementQuery } from "@/lib/erp/reports/params";
import { todayIso } from "@/lib/erp/reports/period";
import { firstParam, reportGate } from "../../../_components/gate";
import { fmtIsoDate } from "../../../_components/fmt";
import { PrintButton } from "../../../_components/PrintButton";
import {
  CardFacts,
  CardTotal,
  cx,
  ReportCards,
  ReportTable,
} from "../../../_components/ReportCards";
import {
  EmptyNote,
  FilterField,
  ReportFilterForm,
  ReportShell,
  StatTile,
} from "../../../_components/ReportShell";

export const dynamic = "force-dynamic";

type Params = Promise<{ kind: string; partnerId: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const KIND_BY_SLUG: Record<string, CarteraKind> = { proveedor: "cxp", cliente: "cxc" };

const TH = "px-3 py-2 font-mono text-[9px] uppercase tracking-wider font-normal";
const NUM = "px-3 py-2 text-right font-mono tabular whitespace-nowrap";

const SOURCE_KEY: Record<CarteraDocSource, "srcPurchaseOrder" | "srcExpense" | "srcVoucherStatement" | "srcCustomerCredit"> = {
  purchase_order: "srcPurchaseOrder",
  expense: "srcExpense",
  voucher_statement: "srcVoucherStatement",
  customer_credit: "srcCustomerCredit",
};

/**
 * A dónde lleva cada documento. Compras y contabilidad no tienen ruta
 * por documento (abren la pantalla del módulo); los cortes de bonos sí
 * se filtran por cliente en su reporte; las ventas a crédito abren
 * Clientes, donde están el estado de cuenta y los abonos.
 */
function docHref(source: CarteraDocSource, partnerId: string, doc?: { id: string; date: string }): { href: string; key: "openInPurchases" | "openInAccounting" | "openInVouchers" | "openInCustomers" } {
  switch (source) {
    case "purchase_order":
      return { href: "/operator/compras", key: "openInPurchases" };
    case "expense":
      // El gasto abierto en su mes (Contabilidad › Gastos).
      return { href: doc ? expenseHref(doc.id, doc.date) : "/operator/contabilidad", key: "openInAccounting" };
    case "voucher_statement":
      return { href: `/operator/bonos/reporte?customer=${encodeURIComponent(partnerId)}`, key: "openInVouchers" };
    case "customer_credit":
      // Los abonos y el estado de cuenta viven en Clientes.
      return { href: "/operator/clientes", key: "openInCustomers" };
  }
}

/**
 * Extracto (estado de cuenta) de un tercero: cargos por documento y
 * abonos por pago en orden cronológico con saldo corrido, más la tabla de
 * edades por antigüedad del documento. Portado de zenith
 * `reportes/cartera/[partnerId]/page.tsx` (sin FIFO ni anticipos).
 *
 * En el celular (< 768px) el extracto sale como una tarjeta por movimiento
 * (fecha, documento, vencimiento, enlace al módulo; cargo o abono y saldo)
 * y las edades como grilla rótulo → valor en vez de una fila de seis
 * columnas. Las tablas se imprimen siempre.
 */
export default async function CarteraExtractoPage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  const { kind: slug, partnerId } = await params;
  const kind = KIND_BY_SLUG[slug];
  if (!kind) notFound();

  const [t, tSettings, locale] = await Promise.all([
    getTranslations("opCartera"),
    getTranslations("opSettings"),
    getLocale(),
  ]);
  const gate = await reportGate();
  if (!gate) return <div className="p-6">{tSettings("noRestaurant")}</div>;

  const sp = await searchParams;
  const parsed = carteraStatementQuery.safeParse(
    Object.fromEntries(Object.entries({ hasta: firstParam(sp.hasta) }).filter(([, v]) => v)),
  );
  const asOf = (parsed.success ? parsed.data.hasta : undefined) ?? todayIso();

  const data = await loadPartnerMovements(gate.restaurantId, kind, partnerId, asOf);
  if (!data) notFound();
  const statement = buildStatement(data.docs, data.payments, asOf);
  // Proveedor: los cruces con notas crédito se rotulan como tales y su saldo
  // a favor (lo no cruzado) se muestra aparte — no es deuda negativa.
  const [crossNotes, credit] =
    kind === "cxp" && partnerId !== NO_SUPPLIER_ID
      ? await Promise.all([
          loadCreditCrossNotes(gate.restaurantId, data.payments.map((p) => p.id)),
          loadSupplierCreditBalances(gate.restaurantId, asOf, partnerId).then((r) => r[0] ?? null),
        ])
      : [new Map<string, CrossLabel>(), null];
  const tCredit = await getTranslations("opSupplierCredit");
  const tPay = await getTranslations("opSupplierPayment");
  const st = {
    ...statement,
    entries: statement.entries.map((e) => {
      const label = e.kind === "abono" ? crossNotes.get(e.key.slice(4)) : undefined;
      if (!label) return e;
      const note =
        label.kind === "note"
          ? tCredit("crossLabel", { number: label.number })
          : label.kind === "advance"
            ? tPay("creditAdvance", { number: label.number })
            : tPay("voucherLabel", { number: label.number });
      return { ...e, note };
    }),
  };

  const loc = locale as Locale;
  const largeExpense = data.docs.some(d => d.source === "expense" && d.totalCents > LEGACY_EXPENSE_MAX_CENTS);
  const money = (c: number) => formatMoney(c, {
    currency: gate.currency, locale: loc, fractionDigits: largeExpense ? "auto" : undefined,
  });
  const dateLabel = fmtIsoDate(asOf, loc);
  const name = partnerId === NO_SUPPLIER_ID ? t("noSupplier") : data.partner.name;
  const backHref = `/operator/reportes/cartera?vista=${kind}&hasta=${asOf}`;

  const ageRows: { label: string; cents: number; tone?: "danger" }[] = [
    { label: t("age0_30"), cents: st.aging.d0a30Cents },
    { label: t("age31_60"), cents: st.aging.d31a60Cents },
    { label: t("age61_90"), cents: st.aging.d61a90Cents },
    { label: t("age90"), cents: st.aging.mas90Cents },
    { label: t("totalPending"), cents: st.aging.pendingCents },
    { label: t("totalOverdue"), cents: st.aging.overdueCents, tone: "danger" },
  ];
  const overdue = (r: (typeof ageRows)[number]) => r.tone === "danger" && r.cents > 0;

  return (
    <ReportShell
      title={t("stTitle", { name })}
      description={t("stSubtitle", { date: dateLabel })}
      print={{
        businessName: gate.business.name,
        taxId: gate.business.taxId,
        title: t("stPrintTitle"),
        subtitle: `${name}${data.partner.taxId ? ` · ${t("colTaxId")} ${data.partner.taxId}` : ""} · ${t("asOf", { date: dateLabel })}`,
      }}
      filters={
        <ReportFilterForm>
          <FilterField label={t("filterAsOf")}>
            <input
              type="date"
              name="hasta"
              defaultValue={asOf}
              className="w-full min-h-[40px] px-3 rounded-lg border border-op-border bg-op-bg text-sm"
            />
          </FilterField>
        </ReportFilterForm>
      }
      actions={
        <>
          {kind === "cxp" && partnerId !== NO_SUPPLIER_ID && (
            <Link href={`/operator/compras/pagos?pagar=${encodeURIComponent(partnerId)}`} className="mp-btn mp-btn--primary mp-btn--sm no-print">
              {tPay("payThisSupplier")}
            </Link>
          )}
          <PrintButton />
        </>
      }
      longAmounts={largeExpense}
      statCols={3}
      stats={
        <>
          <StatTile label={t("totalPending")} value={money(st.aging.pendingCents)} />
          <StatTile
            label={t("totalOverdue")}
            value={money(st.aging.overdueCents)}
            tone={st.aging.overdueCents > 0 ? "danger" : "default"}
          />
          <StatTile label={t("finalBalance")} value={money(st.totals.balanceCents)} />
        </>
      }
      note={t("agingNote")}
    >
      <div className="no-print">
        <Link href={backHref} className="text-sm text-op-muted hover:text-op-text">
          ← {t("backToCartera")}
        </Link>
      </div>

      <div className="min-w-0 rounded-2xl border border-op-border bg-op-surface px-4 py-3">
        <div className="text-[10px] uppercase tracking-wider text-op-muted">
          {kind === "cxp" ? t("kindSupplier") : t("kindCustomer")}
        </div>
        <div className="mt-1 break-words text-lg font-semibold">{name}</div>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-op-muted">
          {data.partner.taxId && (
            <span>
              {t("colTaxId")} <span className="font-mono">{data.partner.taxId}</span>
            </span>
          )}
          {data.partner.phone && <span>{t("phone", { phone: data.partner.phone })}</span>}
          {data.partner.email && <span className="break-all">{t("email", { email: data.partner.email })}</span>}
        </div>
      </div>

      {credit && (
        <div className="min-w-0 rounded-2xl border border-op-border bg-op-surface px-4 py-3 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider text-op-muted">{tCredit("balanceLabel")}</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums">
              {formatMoney(credit.availableCents, { currency: gate.currency, locale: loc, fractionDigits: "auto" })}
            </div>
            <div className="text-xs text-op-muted">{tCredit("balanceHintCartera", { n: credit.notes })}</div>
          </div>
          <Link
            href={creditNoteListHref({ supplier: partnerId, status: "with_balance" })}
            className="mp-btn mp-btn--secondary mp-btn--sm no-print"
          >
            {tCredit("seeNotes")}
          </Link>
        </div>
      )}

      {st.entries.length === 0 ? (
        <EmptyNote>{t("stEmpty")}</EmptyNote>
      ) : (
        <div className="min-w-0 overflow-hidden rounded-2xl border border-op-border bg-op-surface">
          <ReportTable>
            <table className="w-full text-sm min-w-[640px]">
              <thead>
                <tr className="border-b border-op-border text-op-muted">
                  <th className={`${TH} text-left`}>{t("colDate")}</th>
                  <th className={`${TH} text-left`}>{t("colDocument")}</th>
                  <th className={`${TH} text-right`}>{t("colCharge")}</th>
                  <th className={`${TH} text-right`}>{t("colPayment")}</th>
                  <th className={`${TH} text-right`}>{t("colRunning")}</th>
                </tr>
              </thead>
              <tbody>
                {st.entries.map((e) => (
                  <EntryRow key={e.key} entry={e} partnerId={partnerId} money={money} locale={loc} />
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-op-border font-semibold bg-op-bg">
                  <td className="px-3 py-2" colSpan={2}>
                    {t("finalBalance")}
                  </td>
                  <td className={NUM}>{money(st.totals.cargosCents)}</td>
                  <td className={NUM}>{money(st.totals.abonosCents)}</td>
                  <td className={NUM}>{money(st.totals.balanceCents)}</td>
                </tr>
              </tfoot>
            </table>
          </ReportTable>
          <ReportCards>
            {st.entries.map((e) => (
              <EntryCard key={e.key} entry={e} partnerId={partnerId} money={money} locale={loc} />
            ))}
            <CardTotal
              label={t("finalBalance")}
              items={[
                { label: t("colCharge"), value: money(st.totals.cargosCents) },
                { label: t("colPayment"), value: money(st.totals.abonosCents) },
                { label: t("colRunning"), value: money(st.totals.balanceCents) },
              ]}
            />
          </ReportCards>
        </div>
      )}

      <section className="min-w-0 space-y-2">
        <h2 className="text-[11px] uppercase tracking-wider text-op-muted">{t("agingTitle")}</h2>
        <div className="min-w-0 overflow-hidden rounded-2xl border border-op-border bg-op-surface">
          <ReportTable>
            <table className="w-full text-sm min-w-[640px]">
              <thead>
                <tr className="border-b border-op-border text-op-muted">
                  {ageRows.map((r) => (
                    <th key={r.label} className={`${TH} text-right`}>
                      {r.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  {ageRows.map((r) => (
                    <td key={r.label} className={cx(NUM, overdue(r) && "font-semibold text-danger")}>
                      {money(r.cents)}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </ReportTable>
          <ReportCards>
            <div className="px-3 py-2.5">
              <CardFacts
                items={ageRows.map((r) => ({
                  label: r.label,
                  value: money(r.cents),
                  strong: overdue(r),
                  tone: overdue(r) ? "danger" : undefined,
                }))}
              />
            </div>
          </ReportCards>
        </div>
      </section>
    </ReportShell>
  );
}

/** Una fila del extracto: cargo (con enlace al módulo) o abono. */
async function EntryRow({
  entry: e,
  partnerId,
  money,
  locale,
}: {
  entry: StatementEntry;
  partnerId: string;
  money: (c: number) => string;
  locale: Locale;
}) {
  const t = await getTranslations("opCartera");
  const link = e.kind === "cargo" ? docHref(e.source, partnerId, { id: e.docId, date: e.date }) : null;
  return (
    <tr className="border-b border-op-border/60 last:border-b-0">
      <td className="px-3 py-2 whitespace-nowrap">{fmtIsoDate(e.date, locale)}</td>
      <td className="px-3 py-2 min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className={e.kind === "abono" ? "text-op-muted" : "font-medium"}>
            {e.kind === "abono" ? t("srcPayment") : t(SOURCE_KEY[e.source])}
          </span>
          <span className="font-mono text-xs">{e.number}</span>
          {e.dueDate && (
            <span className="text-xs text-op-muted">{t("dueOn", { date: fmtIsoDate(e.dueDate, locale) })}</span>
          )}
          {e.viaPayLink ? (
            <span className="text-xs text-op-muted">{t("abonoViaPayLink")}</span>
          ) : (
            e.note && <span className="text-xs text-op-muted">{e.note}</span>
          )}
          {link && (
            <Link href={link.href} className="no-print text-xs text-op-accent hover:underline">
              {t(link.key)}
            </Link>
          )}
        </div>
      </td>
      <td className={NUM}>{e.cargoCents > 0 ? money(e.cargoCents) : ""}</td>
      <td className={NUM}>{e.abonoCents > 0 ? money(e.abonoCents) : ""}</td>
      <td className={`${NUM} font-semibold`}>{money(e.balanceCents)}</td>
    </tr>
  );
}

/** El mismo movimiento como tarjeta para el celular. */
async function EntryCard({
  entry: e,
  partnerId,
  money,
  locale,
}: {
  entry: StatementEntry;
  partnerId: string;
  money: (c: number) => string;
  locale: Locale;
}) {
  const t = await getTranslations("opCartera");
  const link = e.kind === "cargo" ? docHref(e.source, partnerId, { id: e.docId, date: e.date }) : null;
  return (
    <div className="px-3 py-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-xs text-op-muted whitespace-nowrap">{fmtIsoDate(e.date, locale)}</span>
        <span className={e.kind === "abono" ? "text-op-muted" : "font-medium"}>
          {e.kind === "abono" ? t("srcPayment") : t(SOURCE_KEY[e.source])}
        </span>
        <span className="font-mono text-xs">{e.number}</span>
      </div>
      {(e.dueDate || e.note || e.viaPayLink || link) && (
        <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-op-muted">
          {e.dueDate && <span>{t("dueOn", { date: fmtIsoDate(e.dueDate, locale) })}</span>}
          {e.viaPayLink ? (
            <span className="break-words">{t("abonoViaPayLink")}</span>
          ) : (
            e.note && <span className="break-words">{e.note}</span>
          )}
          {link && (
            <Link href={link.href} className="text-op-accent hover:underline">
              {t(link.key)}
            </Link>
          )}
        </div>
      )}
      <CardFacts
        className="mt-1.5"
        items={[
          e.kind === "abono"
            ? { label: t("colPayment"), value: money(e.abonoCents) }
            : { label: t("colCharge"), value: money(e.cargoCents) },
          { label: t("colRunning"), value: money(e.balanceCents), strong: true },
        ]}
      />
    </div>
  );
}
